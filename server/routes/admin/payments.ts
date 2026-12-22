// Admin payments API — read-only listing plus a handful of admin actions
// (approve/reject the legacy UPI queue, re-verify stuck SabPaisa rows,
// smoke-test launcher). Refunds live in routes/admin/refunds.ts (already
// mounted); this router surfaces the underlying payment rows so admin can
// audit what's happened at the gateway. Aggregated totals at /summary
// back the dashboard tiles.
//
// Mounted at /api/admin/payments.

import { Router } from "express";
import { and, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { db } from "../../../db/client.js";
import { payments, paymentRefunds, users, events, eventRegistrations, files } from "../../../schema/index.js";
import { ApiError, handleApiError, need, trim } from "../../lib/apiError.js";
import type { AuthedRequest } from "../../middleware/requireUser.js";
import { notifyAsync } from "../../lib/notify.js";
import { collectVenuePayment } from "../../lib/payAtVenue.js";
import { sendEmail } from "../../lib/email.js";
import { storage } from "../../lib/storage.js";
import { buildInitRedirect, enquireTransaction, amountMatches, paiseToRupees } from "../../lib/sabpaisa/client.js";
import { describeSabPaisa } from "../../lib/sabpaisa/types.js";
import { confirmPaymentAndFulfil, markPaymentFailed } from "../../lib/payments/confirm.js";
import { checkSeatPools } from "../../lib/seatPools.js";
import { ensureReceiptNumbers, financialYear, ledgerFor, receivedPaymentIds } from "../../lib/paymentLedger.js";
import { sendReport } from "../../lib/reportsXlsx.js";
import { realPayer, REAL_PAYER_P } from "../../lib/testAccounts.js";
import { lastReconcileRun, reconcileStuckPayments } from "../../lib/paymentReconciliationCron.js";
import { issueAndEmailInvoice } from "../../lib/invoices.js";

// Compact helper: null for empty paths so the admin UI can skip the
// "View screenshot" link when no attachment was submitted.
const fileUrl = (path: string | null | undefined) => (path ? storage().url(path) : null);

export const paymentsAdminRouter = Router();

const STATUSES = ["created", "pending", "pending_verification", "success", "failed", "refunded", "partially_refunded"] as const;
const PURPOSES = [
  "event_registration", "cop_renewal", "firm_registration", "job_posting",
  "assignment_posting", "cabf_donation", "consultation", "room_booking", "other",
] as const;

// ─── GET /api/admin/payments ──────────────────────────────────────────────
// List with filters:
//   ?status=  ?purpose=  ?from=<iso>  ?to=<iso>  ?q=<order/payment id substring>
//   ?page=  ?pageSize=
paymentsAdminRouter.get("/", async (req, res, next) => {
  try {
    const status = trim(req.query.status);
    const purpose = trim(req.query.purpose);
    const from = trim(req.query.from);
    const to = trim(req.query.to);
    const q = trim(req.query.q);
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(200, Math.max(5, Number(req.query.pageSize) || 50));
    const offset = (page - 1) * pageSize;

    // Test accounts' payments are hidden unless ?include_test=1.
    const conds: any[] = String(req.query.include_test ?? "") === "1" ? [] : [realPayer()];
    if (status && (STATUSES as readonly string[]).includes(status))   conds.push(eq(payments.status, status as any));
    if (purpose && (PURPOSES as readonly string[]).includes(purpose)) conds.push(eq(payments.purpose, purpose as any));
    if (from) conds.push(gte(payments.created_at, new Date(from)));
    if (to)   conds.push(lt(payments.created_at, new Date(to)));
    if (q)    conds.push(sql`(
      ${payments.client_txn_id}       ILIKE ${`%${q}%`}
      OR ${payments.sabpaisa_txn_id}     ILIKE ${`%${q}%`}
      OR ${payments.sabpaisa_bank_txn_id} ILIKE ${`%${q}%`}
      OR ${payments.razorpay_payment_id} ILIKE ${`%${q}%`}
      OR ${payments.upi_utr}             ILIKE ${`%${q}%`}
    )`);
    const where = conds.length ? and(...conds) : undefined;

    // Receipt numbers for any newly received payments (cheap when none).
    await ensureReceiptNumbers().catch((e) => console.error("[payments] receipt numbers:", e instanceof Error ? e.message : e));

    const rows = await db
      .select({
        id: payments.id,
        payer_user_id: payments.payer_user_id,
        payer_name: users.name,
        payer_email: users.email,
        amount_paise: payments.amount_paise,
        currency: payments.currency,
        status: payments.status,
        provider: payments.provider,
        purpose: payments.purpose,
        ref_type: payments.ref_type,
        ref_id: payments.ref_id,
        gateway_ref:   sql<string | null>`coalesce(${payments.sabpaisa_txn_id}, ${payments.razorpay_payment_id}, ${payments.upi_utr})`,
        client_txn_id: payments.client_txn_id,
        payment_mode:  payments.sabpaisa_payment_mode,
        bank_name:     payments.sabpaisa_bank_name,
        upi_utr: payments.upi_utr,
        upi_screenshot_file_id: payments.upi_screenshot_file_id,
        rejected_reason: payments.rejected_reason,
        metadata: payments.metadata,
        created_at: payments.created_at,
        updated_at: payments.updated_at,
        // Sum of approved/processed refunds for this payment.
        refunded_paise: sql<number>`coalesce((
          SELECT sum(amount_paise) FROM ${paymentRefunds}
          WHERE ${paymentRefunds.payment_id} = ${payments.id}
            AND status IN ('approved', 'processed')
        ), 0)::int`.as("refunded_paise"),
      })
      .from(payments)
      .leftJoin(users, eq(users.id, payments.payer_user_id))
      .where(where)
      .orderBy(desc(payments.created_at))
      .limit(pageSize)
      .offset(offset);

    const [{ total }] = await db
      .select({ total: sql<number>`count(*)::int`.as("total") })
      .from(payments)
      .where(where);

    // Accounting details for the accountant (Tally): receipt no., GST split,
    // event, seats, payer MRN / GSTIN, mode and references, narration.
    const ledger = await ledgerFor(rows.map((r) => r.id)).catch(() => new Map());
    res.json({ rows: rows.map((r) => ({ ...r, ledger: ledger.get(r.id) ?? null })), total, page, pageSize });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /api/admin/payments/summary ──────────────────────────────────────
// Aggregate cards for the dashboard. ?days=N (default 30, max 365).
paymentsAdminRouter.get("/summary", async (req, res, next) => {
  try {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    const sinceSql = sql.raw(`now() - interval '${days} days'`);

    const [byStatus] = (await db.execute(sql`
      SELECT
        coalesce(sum(CASE WHEN status = 'success'              THEN amount_paise ELSE 0 END), 0)::bigint AS success_paise,
        -- Money actually sent back: processed refunds on these payments.
        coalesce((SELECT sum(r.amount_paise) FROM payment_refunds r
                   WHERE r.status = 'processed' AND r.payment_id IN (
                     SELECT p2.id FROM payments p2 WHERE p2.created_at >= ${sinceSql})), 0)::bigint AS refunded_paise,
        coalesce(sum(CASE WHEN status = 'failed'               THEN amount_paise ELSE 0 END), 0)::bigint AS failed_paise,
        count(*)::int                                                                                AS total_count,
        count(*) FILTER (WHERE status = 'success')::int                                              AS success_count,
        count(*) FILTER (WHERE status = 'failed')::int                                               AS failed_count
      FROM payments p
      WHERE created_at >= ${sinceSql} AND ${REAL_PAYER_P}
    `)) as unknown as Array<{
      success_paise: string; refunded_paise: string; failed_paise: string;
      total_count: number; success_count: number; failed_count: number;
    }>;

    const byPurpose = (await db.execute(sql`
      SELECT purpose, count(*)::int AS count,
             coalesce(sum(amount_paise) FILTER (WHERE status = 'success'), 0)::bigint AS success_paise
      FROM payments p
      WHERE created_at >= ${sinceSql} AND ${REAL_PAYER_P}
      GROUP BY purpose
      ORDER BY success_paise DESC
    `)) as unknown as Array<{ purpose: string; count: number; success_paise: string }>;

    res.json({
      window_days: days,
      total_count: Number(byStatus?.total_count ?? 0),
      success_count: Number(byStatus?.success_count ?? 0),
      failed_count: Number(byStatus?.failed_count ?? 0),
      success_paise: Number(byStatus?.success_paise ?? 0),
      refunded_paise: Number(byStatus?.refunded_paise ?? 0),
      failed_paise: Number(byStatus?.failed_paise ?? 0),
      by_purpose: byPurpose.map((p) => ({
        purpose: p.purpose,
        count: Number(p.count),
        success_paise: Number(p.success_paise),
      })),
    });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /api/admin/payments/pending-verification ────────────────────────
// Focused queue for the manual UPI approval workflow. Every row here is a
// user waiting for the branch to confirm their UTR against the bank
// statement. Enriched with event context + screenshot file url so the
// admin panel can eyeball everything without opening a detail modal.
paymentsAdminRouter.get("/pending-verification", async (_req, res, next) => {
  try {
    const rows = await db
      .select({
        payment_id:     payments.id,
        payer_user_id:  payments.payer_user_id,
        payer_name:     users.name,
        payer_email:    users.email,
        amount_paise:   payments.amount_paise,
        upi_utr:        payments.upi_utr,
        screenshot_storage_path: files.storage_path,
        purpose:        payments.purpose,
        event_id:       events.id,
        event_title:    events.title,
        event_slug:     events.slug,
        event_starts_at: events.starts_at,
        submitted_at:   payments.updated_at,
        created_at:     payments.created_at,
        metadata:       payments.metadata,
      })
      .from(payments)
      .leftJoin(users, eq(users.id, payments.payer_user_id))
      .leftJoin(events, and(eq(events.id, payments.ref_id), eq(payments.ref_type, "event")))
      .leftJoin(files, eq(files.id, payments.upi_screenshot_file_id))
      .where(and(eq(payments.status, "pending_verification"), realPayer()))
      .orderBy(desc(payments.updated_at));
    res.json({ rows: rows.map((r) => ({
      ...r,
      screenshot_url: fileUrl(r.screenshot_storage_path),
    })) });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/payments/:id/approve ────────────────────────────────
// Admin has eyeballed the UTR against the bank statement and confirmed the
// money landed. This endpoint flips the payment to 'success', creates the
// event registration (or waitlists it if the event filled up while the
// admin was verifying), bumps registered_count, and fires the standard
// event_registered notification.
//
// Idempotent — if the payment is already 'success' and a registration
// already exists, returns 200 without side effects. This matters because
// the admin might double-click the button or reload after a network hiccup.
paymentsAdminRouter.post("/:id/approve", async (req: AuthedRequest, res, next) => {
  try {
    const id = trim(req.params.id);
    const result = await db.transaction(async (tx) => {
      const [payment] = await tx.select().from(payments).where(eq(payments.id, id)).limit(1);
      if (!payment) throw new ApiError(404, "Payment not found");

      // Idempotent short-circuit — admin double-click / reload safety.
      if (payment.status === "success") {
        return { alreadyApproved: true, payment, createdCount: 0, waitlistedCount: 0 };
      }
      if (payment.status !== "pending_verification") {
        throw new ApiError(400, `Payment is in status '${payment.status}' — can only approve pending_verification.`);
      }
      if (payment.purpose !== "event_registration") {
        throw new ApiError(400, "Only event registrations can be approved through this endpoint (other purposes are not wired yet).");
      }

      const [event] = await tx.select().from(events).where(eq(events.id, payment.ref_id!)).limit(1);
      if (!event) throw new ApiError(404, "Linked event not found");

      // Recover the group booking from payment.metadata. Booker is always
      // seat 1; additional attendees are the ids stashed at /register time.
      const metadata = (payment.metadata ?? {}) as { attendee_user_ids?: string[]; seat_count?: number; booker_attends?: boolean };
      const attendeeIds = Array.isArray(metadata.attendee_user_ids) ? metadata.attendee_user_ids : [];
      const bookerId = payment.payer_user_id!;
      // Seat holders: booker first (booked_by = null) unless they booked
      // only for others, then each attendee (booked_by = booker).
      const seatHolders: Array<{ user_id: string; booked_by: string | null }> = [
        ...(metadata.booker_attends === false ? [] : [{ user_id: bookerId, booked_by: null }]),
        ...attendeeIds.map((uid) => ({ user_id: uid, booked_by: bookerId })),
      ];

      // Skip any seat holder that already has an active registration for
      // this event — happens if admin re-approves after a partial failure,
      // or if the guest self-registered between UTR submission and approval.
      const existingRows = await tx
        .select({ user_id: eventRegistrations.user_id, status: eventRegistrations.status })
        .from(eventRegistrations)
        .where(and(
          eq(eventRegistrations.event_id, event.id),
          inArray(eventRegistrations.user_id, seatHolders.map((h) => h.user_id)),
          isNull(eventRegistrations.deleted_at),
        ));
      const alreadyRegistered = new Set(existingRows.map((r) => r.user_id));
      const toCreate = seatHolders.filter((h) => !alreadyRegistered.has(h.user_id));

      // Capacity — freshly read inside the txn so we don't over-allocate
      // if two payments approved at the same moment. If we don't have room
      // for every remaining seat, waitlist the whole batch; refund is a
      // manual off-platform action the admin decides on.
      const [fresh] = await tx.select({
        capacity: events.capacity,
        registered_count: events.registered_count,
      }).from(events).where(eq(events.id, event.id)).limit(1);
      const seatsLeft = fresh.capacity !== null ? fresh.capacity - fresh.registered_count : Infinity;
      // No waitlist: a verified payment always confirms the seats.
      void seatsLeft; void checkSeatPools;
      const willBeFull = false;
      const regStatus: "registered" | "waitlisted" = willBeFull ? "waitlisted" : "registered";

      let createdRows: Array<{ id: string; user_id: string; status: string }> = [];
      if (toCreate.length > 0) {
        createdRows = await tx.insert(eventRegistrations).values(
          toCreate.map((h) => ({
            event_id:          event.id,
            user_id:           h.user_id,
            status:            regStatus,
            payment_id:        payment.id,
            booked_by_user_id: h.booked_by,
          })),
        ).returning({ id: eventRegistrations.id, user_id: eventRegistrations.user_id, status: eventRegistrations.status });

        if (regStatus === "registered") {
          await tx.update(events).set({
            registered_count: sql`${events.registered_count} + ${toCreate.length}`,
            updated_at: new Date(),
          }).where(eq(events.id, event.id));
        }
      }

      const [updatedPayment] = await tx.update(payments).set({
        status: "success",
        verified_by: req.user!.id,
        verified_at: new Date(),
        metadata: willBeFull
          ? { ...(payment.metadata as object || {}), needs_refund: "event_full_after_payment" }
          : payment.metadata,
        updated_at: new Date(),
      }).where(eq(payments.id, payment.id)).returning();

      return {
        alreadyApproved: false,
        payment: updatedPayment,
        event,
        createdRows,
        createdCount: createdRows.length,
        waitlistedCount: regStatus === "waitlisted" ? createdRows.length : 0,
        bookerId,
      };
    });

    // Fire one confirmation email per newly-created registration. Attendees
    // (booked_by non-null) get a variant subject line so they know it's
    // someone else's booking. notifyAsync never throws — batch them off
    // the response critical path.
    if (!result.alreadyApproved && result.event && result.createdRows) {
      const startsAt = result.event.starts_at instanceof Date ? result.event.starts_at : new Date(result.event.starts_at);
      const commonVars = {
        event_title: result.event.title,
        event_slug:  result.event.slug,
        event_date:  startsAt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium" }),
        event_time:  startsAt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", timeStyle: "short" }),
        event_venue: result.event.venue || (result.event.mode === "online" ? "Online" : "TBC"),
        cpe_hours:   result.event.cpe_hours ?? "",
        calendar_link: `${process.env.APP_URL ?? ""}/events`,
        joining_link_or_directions: result.event.online_url || result.event.venue || "Details will be shared closer to the date.",
      };
      for (const row of result.createdRows) {
        notifyAsync({
          user_id: row.user_id,
          template_key: "event_registered",
          vars: commonVars,
          link_url: "/dashboard",
        });
      }
    }

    // GST invoice for the verified payment (emailed to the payer).
    if (!result.alreadyApproved) void issueAndEmailInvoice(id);

    res.json({
      ok: true,
      already_approved: result.alreadyApproved,
      created_count: result.createdCount,
      waitlisted: result.waitlistedCount > 0,
    });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/payments/:id/reject ─────────────────────────────────
// The UTR the user submitted didn't match anything in the bank statement,
// or looked fraudulent. Flip payment to 'failed', record the reason so the
// admin queue shows why, and email the user so they know to retry.
// Body: { reason: "..." }
paymentsAdminRouter.post("/:id/reject", async (req: AuthedRequest, res, next) => {
  try {
    const id = trim(req.params.id);
    const reason = need(trim(req.body?.reason), "Rejection reason");

    const [payment] = await db.select().from(payments).where(eq(payments.id, id)).limit(1);
    if (!payment) throw new ApiError(404, "Payment not found");
    if (payment.status !== "pending_verification") {
      throw new ApiError(400, `Payment is in status '${payment.status}' — can only reject pending_verification.`);
    }

    const [updated] = await db.update(payments).set({
      status: "failed",
      rejected_reason: reason,
      verified_by: req.user!.id,
      verified_at: new Date(),
      updated_at: new Date(),
    }).where(eq(payments.id, payment.id)).returning();

    // Best-effort email to the user. No template for this yet — write the
    // copy inline. sendEmail returns a structured result on failure so we
    // never block admin's action on a mail hiccup.
    if (payment.payer_user_id) {
      const [payer] = await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, payment.payer_user_id)).limit(1);
      if (payer?.email) {
        const md = (payment.metadata as { event_title?: string }) ?? {};
        const eventTitle = md.event_title ?? "your event registration";
        sendEmail({
          to: payer.email,
          subject: `Payment could not be verified — ${eventTitle}`,
          body: `Hi ${payer.name},\n\nWe couldn't confirm your payment for "${eventTitle}".\n\nReason: ${reason}\n\nPlease register again and submit a fresh UTR after paying. If you believe the money did leave your account, contact the branch office with a copy of the transaction receipt.\n\n— ICAI Nagpur Branch`,
        }).catch(() => { /* swallow */ });
      }
    }

    res.json({ ok: true, payment: updated });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── Stuck-payment auto-check ────────────────────────────────────────────
// GET  /reconcile → when the 30-minute check last ran on this server and
//                   what it found (incl. "SabPaisa is blocking us").
// POST /reconcile → run it now.
paymentsAdminRouter.get("/reconcile", async (_req, res, next) => {
  try {
    const [{ stuck }] = (await db.execute(sql`
      SELECT count(*)::int AS stuck FROM payments
      WHERE deleted_at IS NULL AND provider = 'sabpaisa' AND status = 'pending'
        AND client_txn_id IS NOT NULL AND created_at < now() - interval '1 hour'`)) as unknown as Array<{ stuck: number }>;
    res.json({ last_run: lastReconcileRun(), stuck_sabpaisa: Number(stuck) });
  } catch (err) { handleApiError(err, res, next); }
});
paymentsAdminRouter.post("/reconcile", async (_req, res, next) => {
  try {
    res.json({ last_run: await reconcileStuckPayments() });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /api/admin/payments/:id ──────────────────────────────────────────
// Detail view with refund history.
// ─── GET /api/admin/payments/tally.xlsx?from=YYYY-MM-DD&to=YYYY-MM-DD ─────
// Received payments in receipt order, one row per receipt, with the columns
// the accountant needs for Tally receipt vouchers. Default: this financial year.
paymentsAdminRouter.get("/tally.xlsx", async (req, res, next) => {
  try {
    const now = new Date();
    const fy = financialYear(now);
    const fyStart = new Date(`${fy.slice(0, 4)}-04-01T00:00:00+05:30`);
    const fromQ = trim(req.query.from);
    const toQ = trim(req.query.to);
    const from = fromQ ? new Date(`${fromQ}T00:00:00+05:30`) : fyStart;
    const to = toQ ? new Date(new Date(`${toQ}T00:00:00+05:30`).getTime() + 86_400_000) : new Date(now.getTime() + 86_400_000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new ApiError(400, "Dates must be YYYY-MM-DD");

    const ids = await receivedPaymentIds(from, to);
    const info = await ledgerFor(ids);
    const [statuses] = [await db.select({ id: payments.id, status: payments.status }).from(payments)
      .where(ids.length ? inArray(payments.id, ids) : sql`false`)];
    const statusOf = new Map(statuses.map((s) => [s.id, s.status]));
    const STATUS_LABEL: Record<string, string> = { success: "Received", refunded: "Refunded", partially_refunded: "Part refunded" };

    const rows = ids.map((id) => {
      const l = info.get(id)!;
      return {
        receipt_no: l.receipt_no, paid_at: l.paid_at, voucher: "Receipt",
        party: l.payer_name, mrn: l.mrn, gstin: l.gstin, firm: l.firm_name, pos: l.place_of_supply,
        particulars: l.purpose_label, event: l.event_title, event_date: l.event_date, committee: l.committee,
        seats: l.seats, attendees: l.attendees.join(", "),
        taxable: l.taxable_paise, gst_rate: l.gst_rate ? l.gst_rate / 100 : null,
        cgst: l.cgst_paise, sgst: l.sgst_paise, igst: l.igst_paise, total: l.total_paise,
        refunded: l.refunded_paise, net: l.total_paise - l.refunded_paise,
        received_in: l.received_in, mode: l.mode, bank: l.bank_name,
        gateway_txn: l.gateway_txn_id, bank_ref: l.bank_ref, our_txn: l.our_txn_id,
        email: l.payer_email, phone: l.payer_phone,
        status: STATUS_LABEL[String(statusOf.get(id))] ?? String(statusOf.get(id) ?? ""),
        narration: l.narration, payment_id: id,
      };
    });

    const label = (d: Date) => new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric" }).format(d);
    await sendReport(res, {
      filename: `tally-receipts-${fromQ || fy.slice(0, 4) + "-04-01"}-to-${toQ || now.toISOString().slice(0, 10)}`,
      title: "Receipts for Tally — ICAI Nagpur Branch",
      subtitle: `${label(from)} to ${label(new Date(to.getTime() - 1))} · received payments only · amounts in ₹ · CGST/SGST for Maharashtra, IGST when the payer's GSTIN is from another state`,
      sheetName: "Receipts",
      showTotals: true,
      columns: [
        { header: "Receipt no.",         key: "receipt_no",  kind: "text", width: 22 },
        { header: "Date",                key: "paid_at",     kind: "date" },
        { header: "Voucher type",        key: "voucher",     kind: "text", width: 10 },
        { header: "Party name",          key: "party",       kind: "text", width: 28 },
        { header: "MRN",                 key: "mrn",         kind: "text", width: 10 },
        { header: "GSTIN",               key: "gstin",       kind: "text", width: 17 },
        { header: "Firm",                key: "firm",        kind: "text", width: 22 },
        { header: "Place of supply",     key: "pos",         kind: "text", width: 18 },
        { header: "Particulars",         key: "particulars", kind: "text", width: 18 },
        { header: "Event / item",        key: "event",       kind: "text", width: 36 },
        { header: "Event date",          key: "event_date",  kind: "text", width: 12 },
        { header: "Committee",           key: "committee",   kind: "text", width: 26 },
        { header: "Seats",               key: "seats",       kind: "number", width: 7 },
        { header: "Attendees",           key: "attendees",   kind: "text", width: 30 },
        { header: "Taxable value",       key: "taxable",     kind: "currency" },
        { header: "GST rate",            key: "gst_rate",    kind: "percent", width: 9, skipTotal: true },
        { header: "CGST",                key: "cgst",        kind: "currency" },
        { header: "SGST",                key: "sgst",        kind: "currency" },
        { header: "IGST",                key: "igst",        kind: "currency" },
        { header: "Total received",      key: "total",       kind: "currency" },
        { header: "Refunded",            key: "refunded",    kind: "currency" },
        { header: "Net",                 key: "net",         kind: "currency" },
        { header: "Received in",         key: "received_in", kind: "text", width: 20 },
        { header: "Mode",                key: "mode",        kind: "text", width: 14 },
        { header: "Bank",                key: "bank",        kind: "text", width: 14 },
        { header: "Gateway txn ID",      key: "gateway_txn", kind: "text", width: 22 },
        { header: "Bank ref / UTR",      key: "bank_ref",    kind: "text", width: 20 },
        { header: "Our txn ID",          key: "our_txn",     kind: "text", width: 24 },
        { header: "Email",               key: "email",       kind: "text", width: 26 },
        { header: "Phone",               key: "phone",       kind: "text", width: 14 },
        { header: "Status",              key: "status",      kind: "text", width: 12 },
        { header: "Narration",           key: "narration",   kind: "text", width: 90 },
        { header: "Payment ID",          key: "payment_id",  kind: "text", width: 38 },
      ],
      rows,
    });
  } catch (err) { handleApiError(err, res, next); }
});

paymentsAdminRouter.get("/:id", async (req, res, next) => {
  try {
    const id = trim(req.params.id);
    const [p] = await db
      .select({
        id: payments.id,
        payer_user_id: payments.payer_user_id,
        payer_name: users.name,
        payer_email: users.email,
        amount_paise: payments.amount_paise,
        currency: payments.currency,
        status: payments.status,
        provider: payments.provider,
        purpose: payments.purpose,
        ref_type: payments.ref_type,
        ref_id: payments.ref_id,
        gateway_ref:   sql<string | null>`coalesce(${payments.sabpaisa_txn_id}, ${payments.razorpay_payment_id}, ${payments.upi_utr})`,
        client_txn_id: payments.client_txn_id,
        payment_mode:  payments.sabpaisa_payment_mode,
        bank_name:     payments.sabpaisa_bank_name,
        bank_txn_id:   payments.sabpaisa_bank_txn_id,
        status_code:   payments.sabpaisa_status_code,
        upi_utr: payments.upi_utr,
        upi_screenshot_file_id: payments.upi_screenshot_file_id,
        verified_by: payments.verified_by,
        verified_at: payments.verified_at,
        rejected_reason: payments.rejected_reason,
        metadata: payments.metadata,
        created_at: payments.created_at,
        updated_at: payments.updated_at,
      })
      .from(payments)
      .leftJoin(users, eq(users.id, payments.payer_user_id))
      .where(eq(payments.id, id))
      .limit(1);
    if (!p) throw new ApiError(404, "Payment not found");

    const refunds = await db
      .select()
      .from(paymentRefunds)
      .where(eq(paymentRefunds.payment_id, id))
      .orderBy(desc(paymentRefunds.requested_at));

    await ensureReceiptNumbers().catch(() => undefined);
    const ledger = (await ledgerFor([id]).catch(() => new Map())).get(id) ?? null;
    res.json({ payment: p, refunds, ledger });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/payments/test ────────────────────────────────────────
// Admin-only SabPaisa smoke test. Creates a throwaway payment row (payer =
// the admin, metadata.is_test = true so reports skip it) and returns the
// SabPaisa checkout payload for the admin UI to POST.
// Body: { amount_paise?: number (default 100 = ₹1), description?: string }
paymentsAdminRouter.post("/test", async (req: AuthedRequest, res, next) => {
  try {
    const amount = Math.max(100, Math.min(10_000_00, Number(req.body?.amount_paise ?? 100)));
    const description = String(req.body?.description ?? "SabPaisa integration test").slice(0, 200);

    const admin = req.user;
    if (!admin) throw new ApiError(401, "Unauthenticated");

    const [payment] = await db.insert(payments).values({
      payer_user_id: admin.id,
      amount_paise: amount,
      currency: "INR",
      status: "pending",
      provider: "sabpaisa",
      purpose: "other",
      ref_type: "admin_test",
      ref_id: null,
      metadata: {
        is_test:      true,
        description,
        created_from: "admin_test_panel",
        payer_name:   admin.name,
        payer_email:  admin.email,
        payer_phone:  admin.phone ?? "",
      },
    }).returning();

    let built;
    try {
      built = buildInitRedirect({
        payment_id:   payment.id,
        amountRupees: paiseToRupees(amount),
        payerName:    admin.name ?? "",
        payerEmail:   admin.email ?? "",
        payerPhone:   admin.phone ?? "",
        notes:        { purpose: "admin_test" },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new ApiError(503, `SabPaisa is not configured (${msg}). Set the SABPAISA_* env vars first.`);
    }

    await db.update(payments).set({
      client_txn_id: built.clientTxnId,
      updated_at:    new Date(),
    }).where(eq(payments.id, payment.id));

    res.json({
      payment_id:   payment.id,
      amount_paise: amount,
      provider:     "sabpaisa",
      sabpaisa: {
        action:       built.redirect.action,
        clientCode:   built.redirect.clientCode,
        encData:      built.redirect.encData,
        amount_paise: amount,
        currency:     "INR",
      },
    });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/payments/:id/reverify ────────────────────────────────
// Asks SabPaisa's Transaction Enquiry API for a pending/created row's
// status and confirms or fails it — for when the callback never arrived.
paymentsAdminRouter.post("/:id/reverify", async (req, res, next) => {
  try {
    const id = trim(req.params.id);
    const [payment] = await db.select().from(payments).where(eq(payments.id, id)).limit(1);
    if (!payment) throw new ApiError(404, "Payment not found");
    if (payment.status === "success" || payment.status === "refunded" || payment.status === "partially_refunded") {
      return res.json({ ok: true, note: "Payment already in terminal success state", payment });
    }
    if (payment.provider !== "sabpaisa" || !payment.client_txn_id) {
      throw new ApiError(400, "This payment never reached SabPaisa, so it can't be re-verified");
    }

    let result;
    try {
      result = await enquireTransaction(payment.client_txn_id);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[sabpaisa] reverify failed:", msg);
      throw new ApiError(502, `SabPaisa enquiry failed: ${msg}`);
    }
    const { outcome, response } = result;

    if (response) {
      await db.update(payments).set({
        sabpaisa_txn_id:       response.sabpaisaTxnId || undefined,
        sabpaisa_status_code:  response.statusCode    || undefined,
        sabpaisa_payment_mode: response.paymentMode   || undefined,
        sabpaisa_bank_name:    response.bankName      || undefined,
        sabpaisa_bank_txn_id:  response.bankTxnId     || undefined,
        sabpaisa_response:     response as any,
        last_verified_at:      new Date(),
        updated_at:            new Date(),
      }).where(eq(payments.id, payment.id));
    }

    if (outcome === "success" && response) {
      if (!amountMatches(response, payment.amount_paise)) {
        return res.json({ ok: true, outcome: "pending", note: `SabPaisa shows a different amount (${response.amount}). Check before confirming.` });
      }
      await confirmPaymentAndFulfil(payment.id);
      return res.json({ ok: true, outcome: "success", gateway_ref: response.sabpaisaTxnId ?? null });
    }
    if (outcome === "failed" || outcome === "aborted") {
      const reason = describeSabPaisa(response) || `SabPaisa reported ${outcome}`;
      await markPaymentFailed(payment.id, reason);
      return res.json({ ok: true, outcome, reason });
    }
    return res.json({ ok: true, outcome: "pending", note: "SabPaisa has not resolved this payment yet. Try again in a minute." });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/payments/:id/collect ─────────────────────────────────
// Treasurer records a "pay at venue" amount as received at the event.
// Body: { mode: 'cash' | 'upi' | 'card' | 'cheque', reference?: string }
paymentsAdminRouter.post("/:id/collect", async (req: AuthedRequest, res, next) => {
  try {
    const id = trim(req.params.id);
    const mode = trim(req.body?.mode).toLowerCase();
    const reference = trim(req.body?.reference).slice(0, 120) || null;
    const row = await collectVenuePayment(id, mode, reference, req.user!.id);
    res.json({ ok: true, payment: row });
  } catch (err) { handleApiError(err, res, next); }
});
