// Payment endpoints shared by every paid surface (SabPaisa is the only gateway).
//
//   POST /api/payments/initiate   (authed)
//     Re-opens SabPaisa checkout for an existing created/pending payment row
//     with a fresh clientTxnId. Returns { provider, action, clientCode,
//     encData } for the browser to POST to SabPaisa.
//
//   GET  /api/payments/:id/status (authed) — status poller for /payments/result
//   POST /api/payments/cancelled  (authed) — user backed out before paying
//   POST /api/payments/:id/abandon (owner or ?t=) — user came back from the
//     SabPaisa page without paying (browser Back)
//   GET  /api/payments/venue-dues  (authed) — my unpaid "pay at venue" bookings
//   POST /api/payments/:id/pay-online (authed) — pay one of them online now
//
// The SabPaisa callback lives in routes/payments-sabpaisa.ts.

import { Router } from "express";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../../db/client.js";
import { payments, events, jobPostings, users } from "../../schema/index.js";
import { ApiError, handleApiError, need, trim } from "../lib/apiError.js";
import { requireUser, optionalUser, type AuthedRequest } from "../middleware/requireUser.js";
import { signPaymentViewToken, verifyPaymentViewToken } from "../lib/memberGuest.js";
import { bookPayAtVenue, getPayAtVenue, listVenueDues, createVenueOnlinePayment } from "../lib/payAtVenue.js";
import { verifyVenuePayToken, venueLinkDetails } from "../lib/venuePayLink.js";
import { enquireTransaction, amountMatches } from "../lib/sabpaisa/client.js";
import { bookingWriteLimiter } from "../middleware/rateLimit.js";
import { confirmPaymentAndFulfil, markPaymentFailed } from "../lib/payments/confirm.js";
import { buildInitRedirect as buildSabpaisaInit, paiseToRupees as spPaiseToRupees } from "../lib/sabpaisa/client.js";

export const paymentsRouter = Router();

// ─── POST /api/payments/initiate ──────────────────────────────────────────
// Body: { payment_id } — retry checkout for an existing row.
paymentsRouter.post("/initiate", bookingWriteLimiter, requireUser, async (req: AuthedRequest, res, next) => {
  try {
    const payment_id = need(trim(req.body?.payment_id), "Payment ID");

    const [payment] = await db.select().from(payments).where(eq(payments.id, payment_id)).limit(1);
    if (!payment) throw new ApiError(404, "Payment not found");
    if (payment.payer_user_id !== req.user!.id) throw new ApiError(403, "Payment does not belong to this user");
    if (payment.status !== "created" && payment.status !== "pending") {
      throw new ApiError(400, `Payment is already in status '${payment.status}' — cannot re-initiate.`);
    }

    const metadata = (payment.metadata ?? {}) as Record<string, unknown>;
    const payerName  = String(metadata.payer_name  ?? req.user!.name  ?? "");
    const payerEmail = String(metadata.payer_email ?? req.user!.email ?? "");
    const payerPhone = String(metadata.payer_phone ?? "");

    {
      let built;
      try {
        built = buildSabpaisaInit({
          payment_id:   payment.id,
          amountRupees: spPaiseToRupees(payment.amount_paise),
          payerName,
          payerEmail,
          payerPhone,
          notes: {
            purpose: payment.purpose,
            ref_id:  payment.ref_id ?? "",
          },
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        throw new ApiError(503, `Online payments are not configured yet (${msg}). Please contact the branch office.`);
      }

      await db.update(payments).set({
        client_txn_id: built.clientTxnId,
        status:        "pending",
        provider:      "sabpaisa",
        updated_at:    new Date(),
      }).where(eq(payments.id, payment.id));

      return res.json({
        payment_id:   payment.id,
        provider:     "sabpaisa",
        amount_paise: payment.amount_paise,
        sabpaisa: {
          action:       built.redirect.action,
          clientCode:   built.redirect.clientCode,
          encData:      built.redirect.encData,
          amount_paise: payment.amount_paise,
          currency:     "INR",
        },
      });
    }

  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /api/payments/:id/status ─────────────────────────────────────────
// Lightweight status poller. SPA uses this on /payments/result so the
// success page can confirm the row flipped before showing the confirmation
// banner.
paymentsRouter.get("/:id/status", optionalUser, async (req: AuthedRequest, res, next) => {
  try {
    const id = need(trim(req.params.id), "Payment ID");
    // Members who paid without logging in carry a view token (?t=) from the
    // SabPaisa return redirect; everyone else must own the payment.
    const viaToken = verifyPaymentViewToken(String(req.query.t ?? ""), id);
    if (!viaToken && !req.user) throw new ApiError(401, "unauthenticated");
    // Scope to current user — otherwise any logged-in caller who learns a
    // payment id (easy: it's in the /payments/result URL after modal close)
    // could read someone else's transaction, including whether it
    // succeeded. Mirrors the ownership check in /initiate above. Returning
    // 404 (not 403) avoids confirming the id exists for a non-owner.
    const [p] = await db.select({
      id: payments.id,
      status: payments.status,
      amount_paise: payments.amount_paise,
      purpose: payments.purpose,
      ref_id: payments.ref_id,
      provider: payments.provider,
      client_txn_id:       payments.client_txn_id,
      sabpaisa_txn_id:     payments.sabpaisa_txn_id,
      sabpaisa_payment_mode: payments.sabpaisa_payment_mode,
      rejected_reason: payments.rejected_reason,
      metadata: payments.metadata,
      updated_at: payments.updated_at,
    }).from(payments).where(viaToken
      ? eq(payments.id, id)
      : and(eq(payments.id, id), eq(payments.payer_user_id, req.user!.id)),
    ).limit(1);
    if (!p) throw new ApiError(404, "Payment not found");
    if (p.id !== id) throw new ApiError(404, "Payment not found");

    // For event payments, surface the event slug so the SPA can link back
    // ("Back to <event name>") without a second request.
    let event: { slug: string; title: string } | null = null;
    let posting: { id: string; title: string; status: string; type: string } | null = null;
    if (p.purpose === "event_registration" && p.ref_id) {
      const [e] = await db.select({ slug: events.slug, title: events.title })
        .from(events).where(and(eq(events.id, p.ref_id), isNull(events.deleted_at))).limit(1);
      if (e) event = e;
    } else if (p.purpose === "job_posting" && p.ref_id) {
      const [row] = await db.select({
        id: jobPostings.id, title: jobPostings.title,
        status: jobPostings.status, type: jobPostings.type,
      })
        .from(jobPostings)
        .where(and(eq(jobPostings.id, p.ref_id), isNull(jobPostings.deleted_at))).limit(1);
      if (row) posting = row;
    }

    // Offer "pay at venue" after a failed/cancelled online payment when the
    // event allows it and the member hasn't booked another way since.
    let pay_at_venue_allowed = false;
    const settlesVenue = Boolean((p.metadata as Record<string, unknown> | null)?.settles_venue_payment_id);
    if (p.purpose === "event_registration" && p.status === "failed" && p.ref_id && !settlesVenue) {
      try { pay_at_venue_allowed = await getPayAtVenue(p.ref_id); } catch { /* table not ready */ }
    }

    res.json({ payment: p, event, posting, pay_at_venue_allowed, settles_venue_booking: settlesVenue });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/payments/cancelled ─────────────────────────────────────────
// The user backed out before paying. Flips a created/pending row to failed
// so it can be retried; markPaymentFailed never downgrades a success.
paymentsRouter.post("/cancelled", requireUser, async (req: AuthedRequest, res, next) => {
  try {
    const payment_id = need(trim(req.body?.payment_id), "Payment ID");
    const [payment] = await db.select({ id: payments.id, payer_user_id: payments.payer_user_id, status: payments.status })
      .from(payments).where(eq(payments.id, payment_id)).limit(1);
    if (!payment) throw new ApiError(404, "Payment not found");
    if (payment.payer_user_id !== req.user!.id) throw new ApiError(404, "Payment not found");

    // Only cancel rows the user could plausibly cancel. Terminal states
    // are left alone — a stale cancel after a successful payment must not
    // downgrade the row.
    if (payment.status === "created" || payment.status === "pending") {
      await markPaymentFailed(payment.id, "User cancelled the payment");
    }
    return res.json({ ok: true });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/payments/:id/pay-at-venue ──────────────────────────────────
// After a failed or cancelled online payment for an event: confirm the
// seat(s) now and pay at the venue. Owner session or the ?t= view token
// from the SabPaisa return redirect (members who didn't log in).
paymentsRouter.post("/:id/pay-at-venue", bookingWriteLimiter, optionalUser, async (req: AuthedRequest, res, next) => {
  try {
    const id = need(trim(req.params.id), "Payment ID");
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, "Payment not found");
    const viaToken = verifyPaymentViewToken(String(req.query.t ?? req.body?.t ?? ""), id);
    if (!viaToken) {
      if (!req.user) throw new ApiError(401, "unauthenticated");
      const [own] = await db.select({ id: payments.id }).from(payments)
        .where(and(eq(payments.id, id), eq(payments.payer_user_id, req.user.id))).limit(1);
      if (!own) throw new ApiError(404, "Payment not found");
    }
    const booked = await bookPayAtVenue(id);
    res.json({ ok: true, ...booked });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /api/payments/venue-dues ─────────────────────────────────────────
// The member's "pay at venue" bookings that are still due — the dashboard
// offers to pay them online.
paymentsRouter.get("/venue-dues", requireUser, async (req: AuthedRequest, res, next) => {
  try {
    res.json({ rows: await listVenueDues(req.user!.id) });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── Pay-now links for pay-at-venue bookings (no login) ──────────────────
// The emailed link /pay/venue?t=<token> names one pay-at-venue payment.
//   GET  /api/payments/venue-link/:token       booking details + state
//   POST /api/payments/venue-link/:token/pay   SabPaisa checkout for it
paymentsRouter.get("/venue-link/:token", async (req, res, next) => {
  try {
    const id = verifyVenuePayToken(String(req.params.token ?? ""));
    if (!id) throw new ApiError(404, "This payment link is invalid or has expired.");
    const d = await venueLinkDetails(id);
    if (!d) throw new ApiError(404, "This payment link is invalid or has expired.");
    const { payer_user_id: _p, ...rest } = d;
    res.json(rest);
  } catch (err) { handleApiError(err, res, next); }
});

paymentsRouter.post("/venue-link/:token/pay", bookingWriteLimiter, async (req, res, next) => {
  try {
    const id = verifyVenuePayToken(String(req.params.token ?? ""));
    if (!id) throw new ApiError(404, "This payment link is invalid or has expired.");
    const d = await venueLinkDetails(id);
    if (!d || !d.payer_user_id) throw new ApiError(404, "This payment link is invalid or has expired.");
    if (d.state === "paid_online" || d.state === "collected") throw new ApiError(400, "This booking is already paid.");
    if (d.state !== "due") throw new ApiError(400, "Online payment is closed for this booking — please pay at the venue.");
    const [u] = await db.select({ name: users.name, email: users.email, phone: users.phone }).from(users)
      .where(eq(users.id, d.payer_user_id)).limit(1);
    const payer = { name: u?.name ?? "", email: u?.email ?? "", phone: u?.phone ?? "" };
    const { payment, event, seats } = await createVenueOnlinePayment(id, d.payer_user_id, payer);
    let built;
    try {
      built = buildSabpaisaInit({
        payment_id:   payment.id,
        amountRupees: spPaiseToRupees(payment.amount_paise),
        payerName:    payer.name,
        payerEmail:   payer.email,
        payerPhone:   payer.phone,
        notes: { purpose: "event_registration", ref_id: event.id, event_slug: event.slug },
      });
    } catch {
      await db.update(payments).set({ status: "failed", updated_at: new Date() }).where(eq(payments.id, payment.id)).catch(() => {});
      throw new ApiError(503, "Online payment isn't available right now. You can still pay at the venue.");
    }
    await db.update(payments).set({ client_txn_id: built.clientTxnId, updated_at: new Date() }).where(eq(payments.id, payment.id));
    res.json({
      payment_id:   payment.id,
      view_token:   signPaymentViewToken(payment.id),
      amount_paise: payment.amount_paise,
      seats,
      sabpaisa: {
        action:       built.redirect.action,
        clientCode:   built.redirect.clientCode,
        encData:      built.redirect.encData,
        amount_paise: payment.amount_paise,
        currency:     "INR",
      },
    });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/payments/:id/pay-online ────────────────────────────────────
// Pay online now for a "pay at venue" booking (:id = the venue payment).
// Returns the SabPaisa checkout payload. The seats are already booked; if
// the member doesn't finish paying, they can still pay at the venue.
paymentsRouter.post("/:id/pay-online", bookingWriteLimiter, requireUser, async (req: AuthedRequest, res, next) => {
  try {
    const id = need(trim(req.params.id), "Payment ID");
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, "Booking not found");
    const [u] = await db.select({ name: users.name, email: users.email, phone: users.phone }).from(users)
      .where(eq(users.id, req.user!.id)).limit(1);
    const payer = { name: u?.name ?? "", email: u?.email ?? "", phone: u?.phone ?? "" };
    const { payment, event, seats } = await createVenueOnlinePayment(id, req.user!.id, payer);
    let built;
    try {
      built = buildSabpaisaInit({
        payment_id:   payment.id,
        amountRupees: spPaiseToRupees(payment.amount_paise),
        payerName:    payer.name,
        payerEmail:   payer.email,
        payerPhone:   payer.phone,
        notes: { purpose: "event_registration", ref_id: event.id, event_slug: event.slug },
      });
    } catch (e) {
      await db.update(payments).set({ status: "failed", updated_at: new Date() }).where(eq(payments.id, payment.id)).catch(() => {});
      throw new ApiError(503, "Online payment isn't available right now. You can still pay at the venue.");
    }
    await db.update(payments).set({ client_txn_id: built.clientTxnId, updated_at: new Date() }).where(eq(payments.id, payment.id));
    res.json({
      payment_id:   payment.id,
      view_token:   signPaymentViewToken(payment.id),
      amount_paise: payment.amount_paise,
      seats,
      sabpaisa: {
        action:       built.redirect.action,
        clientCode:   built.redirect.clientCode,
        encData:      built.redirect.encData,
        amount_paise: payment.amount_paise,
        currency:     "INR",
      },
    });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/payments/:id/abandon ───────────────────────────────────────
// The member pressed Back on SabPaisa's page and landed on the result page
// without a callback. Ask SabPaisa first (they may have paid just before
// leaving); otherwise mark the attempt cancelled so they can retry or pick
// pay-at-venue. The reconciliation job re-checks abandoned rows for 48 h in
// case a payment completes after all.
paymentsRouter.post("/:id/abandon", optionalUser, async (req: AuthedRequest, res, next) => {
  try {
    const id = need(trim(req.params.id), "Payment ID");
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, "Payment not found");
    const viaToken = verifyPaymentViewToken(String(req.query.t ?? req.body?.t ?? ""), id);
    const [payment] = await db.select().from(payments).where(eq(payments.id, id)).limit(1);
    if (!payment) throw new ApiError(404, "Payment not found");
    if (!viaToken && payment.payer_user_id !== req.user?.id) throw new ApiError(404, "Payment not found");

    if (payment.status !== "created" && payment.status !== "pending") {
      return res.json({ status: payment.status });
    }

    if (payment.provider === "sabpaisa" && payment.client_txn_id) {
      try {
        const enq = await Promise.race([
          enquireTransaction(payment.client_txn_id),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 8000)),
        ]);
        if (enq.outcome === "success" && enq.response && amountMatches(enq.response, payment.amount_paise)) {
          await confirmPaymentAndFulfil(payment.id);
          return res.json({ status: "success" });
        }
      } catch { /* SabPaisa unreachable — treat as not paid; the cron re-checks */ }
    }

    await db.update(payments).set({
      metadata: { ...((payment.metadata ?? {}) as Record<string, unknown>), abandoned_at: new Date().toISOString() },
      updated_at: new Date(),
    }).where(eq(payments.id, payment.id));
    await markPaymentFailed(payment.id, "Payment not completed — the payment page was closed");
    res.json({ status: "failed" });
  } catch (err) { handleApiError(err, res, next); }
});
