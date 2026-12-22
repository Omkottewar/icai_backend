// Shared "payment confirmed → fulfil the thing it paid for" logic.
//
// Called from:
//   • /api/payments/sabpaisa/return  — SabPaisa callback (encResponse)
//   • /api/payments/sabpaisa/webhook — optional server-to-server push
//   • paymentReconciliationCron      — Transaction Enquiry on stuck rows
//   • admin re-verify
//
// Any path can arrive first; whichever does gets the work done, the others
// are idempotent via the `payment.status = 'success'` short-circuit.
//
// Today this function covers event_registration and job_posting purposes.
// Add new `case` branches as other paid surfaces come online.

import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "../../../db/client.js";
import { payments, events, eventRegistrations, jobPostings, userRoleAssignments, roles, users, readingRoomDeposits } from "../../../schema/index.js";
import { emailDepositPaid } from "../readingRoom.js";
import { sendEmail } from "../email.js";
import { notifyAsync } from "../notify.js";
import { dispatchJobAlerts } from "../jobAlerts.js";
import { settleVenueBookingPaidOnline, settleVenueDueInTx } from "../payAtVenue.js";
import { checkSeatPools } from "../seatPools.js";
import { issueAndEmailInvoice } from "../invoices.js";

function paiseToRupees(p: number): string {
  return (p / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function activeTreasurerIds(branchId: string | null): Promise<string[]> {
  // Branch-scoped treasurers for the event's branch, plus any global
  // treasurers (scope_branch_id IS NULL). Active = effective_to is NULL or
  // still in the future.
  const rows = await db
    .select({ user_id: userRoleAssignments.user_id })
    .from(userRoleAssignments)
    .innerJoin(roles, eq(roles.id, userRoleAssignments.role_id))
    .innerJoin(users, eq(users.id, userRoleAssignments.user_id))
    .where(and(
      eq(roles.code, "branch_treasurer"),
      isNull(users.deleted_at),
      or(
        isNull(userRoleAssignments.effective_to),
        sql`${userRoleAssignments.effective_to} >= CURRENT_DATE`,
      )!,
      branchId
        ? or(
            isNull(userRoleAssignments.scope_branch_id),
            eq(userRoleAssignments.scope_branch_id, branchId),
          )!
        : isNull(userRoleAssignments.scope_branch_id),
    ));
  // Dedup — a treasurer might be assigned twice (overlapping terms) and we
  // don't want to spam them.
  return Array.from(new Set(rows.map((r) => r.user_id)));
}

async function fireSoldOutNotifications(opts: {
  payment_id: string;
  payer_user_id: string;
  payer_name: string;
  payer_email: string;
  amount_paise: number;
  gateway_txn_id: string | null;
  event_title: string;
  event_date: string;
  branch_id: string | null;
}): Promise<void> {
  const amount_rupees = paiseToRupees(opts.amount_paise);
  const refundQueueLink = `${process.env.APP_URL ?? ""}/admin/refunds`;

  // Refund ETA shown to payer: today + 7 business days, rendered as a date.
  // 7 business days ≈ 10 calendar days with a weekend; close enough for a
  // "chase us if you don't see it by X" copy line.
  const etaDate = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
  const refund_eta_date = etaDate.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium" });

  const treasurerIds = await activeTreasurerIds(opts.branch_id);
  for (const user_id of treasurerIds) {
    notifyAsync({
      user_id,
      template_key: "payment_sold_out_treasurer",
      vars: {
        payer_name:       opts.payer_name,
        payer_email:      opts.payer_email,
        amount_rupees,
        payment_id:       opts.payment_id,
        gateway_txn_id:   opts.gateway_txn_id ?? "—",
        event_title:      opts.event_title,
        event_date:       opts.event_date,
        refund_queue_link: refundQueueLink,
      },
      link_url: "/admin/refunds",
    });
  }

  notifyAsync({
    user_id: opts.payer_user_id,
    template_key: "payment_sold_out_payer",
    vars: {
      event_title:  opts.event_title,
      amount_rupees,
      payment_id:   opts.payment_id,
      refund_eta_date,
    },
    link_url: "/dashboard",
  });
}

export interface ConfirmResult {
  ok: true;
  alreadyConfirmed: boolean;
  createdCount: number;
  waitlistedCount: number;
  // For job_posting purpose: the posting_id that was published, if any.
  // Lets the return handler surface it in the result page redirect so
  // the employer lands back on their posting after the gateway callback.
  activatedPostingId?: string | null;
}

// Caller already decided the gateway outcome is "success" — this fn
// trusts that decision and only fulfils the purpose. Verification with
// the gateway must happen *before* calling this.
export async function confirmPaymentAndFulfil(paymentId: string): Promise<ConfirmResult> {
  const result = await db.transaction(async (tx) => {
    const [payment] = await tx.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
    if (!payment) throw new Error(`Payment ${paymentId} not found`);

    // Idempotent short-circuit — webhook/verify race safety.
    if (payment.status === "success") {
      return { alreadyConfirmed: true, event: null, createdRows: [] as Array<{ id: string; user_id: string; status: string }>, waitlistedCount: 0, payerSummary: null };
    }

    if (payment.purpose === "job_posting") {
      // Publish the job posting the payment paid for. The posting was
      // created in 'pending_payment' state by POST /api/employer/postings;
      // we flip it to 'active' only now that money actually landed.
      // Idempotent — if the posting is already active we just no-op.
      if (!payment.ref_id) {
        throw new Error(`Payment ${paymentId}: job_posting purpose but no ref_id`);
      }
      const [posting] = await tx.select().from(jobPostings)
        .where(and(eq(jobPostings.id, payment.ref_id), isNull(jobPostings.deleted_at)))
        .limit(1);
      if (!posting) {
        // Posting got deleted between pending-payment and confirmation —
        // flip the payment to success anyway (money landed) and tag the
        // row for the treasurer's refund attention.
        await tx.update(payments).set({
          status: "success",
          metadata: { ...(payment.metadata as object || {}), needs_refund: "posting_deleted_after_payment" },
          updated_at: new Date(),
        }).where(eq(payments.id, payment.id));
        return {
          alreadyConfirmed: false,
          event: null,
          createdRows: [] as Array<{ id: string; user_id: string; status: string }>,
          waitlistedCount: 0,
          activatedPostingId: null as string | null,
          payerSummary: null,
        };
      }

      // Publish only a posting still waiting for its fee. A second payment
      // for an already-live posting (an old checkout tab completing late)
      // or one for a posting the employer closed meanwhile is kept as
      // received but flagged for the treasurer to refund.
      let needsRefund: string | null = null;
      if (posting.status === "pending_payment") {
        await tx.update(jobPostings).set({
          status:     "active",
          payment_id: payment.id,
          updated_at: new Date(),
        }).where(eq(jobPostings.id, posting.id));
      } else if (posting.payment_id !== payment.id) {
        needsRefund = posting.status === "active" ? "duplicate_posting_payment" : `posting_${posting.status}_before_payment`;
      }

      await tx.update(payments).set({
        status: "success",
        ...(needsRefund ? { metadata: { ...(payment.metadata as object || {}), needs_refund: needsRefund } } : {}),
        updated_at: new Date(),
      }).where(eq(payments.id, payment.id));

      return {
        alreadyConfirmed: false,
        event: null,
        createdRows: [] as Array<{ id: string; user_id: string; status: string }>,
        waitlistedCount: 0,
        // Alerts go out only when this payment actually published it.
        activatedPostingId: posting.status === "pending_payment" ? posting.id : null,
        payerSummary: null,
      };
    }

    if (payment.purpose === "room_booking" && payment.ref_type === "reading_room_deposit" && payment.ref_id) {
      // Reading room deposit paid online → the deposit is verified; no
      // admin check needed. Gateway txn id is kept as the reference.
      await tx.update(readingRoomDeposits).set({
        status:      "verified",
        verified_at: new Date(),
        verified_by: null,
        utr:         payment.sabpaisa_txn_id ?? payment.client_txn_id ?? null,
        payment_id:  payment.id,
        amount_paise: payment.amount_paise,
        rejection_reason: null,
        updated_at:  new Date(),
      }).where(eq(readingRoomDeposits.id, payment.ref_id));
      await tx.update(payments).set({ status: "success", updated_at: new Date() }).where(eq(payments.id, payment.id));
      return {
        alreadyConfirmed: false, event: null, createdRows: [], waitlistedCount: 0, payerSummary: null,
        readingRoomDepositFor: payment.payer_user_id, depositAmount: payment.amount_paise,
      };
    }

    if (payment.purpose === "cabf_donation" && payment.ref_type === "cabf_contribution" && payment.ref_id) {
      // CABF contribution paid online → mark it paid; it shows on the
      // public contributors list if the contributor agreed.
      await tx.execute(sql`UPDATE cabf_contributions SET status = 'paid', paid_at = now() WHERE id = ${payment.ref_id}::uuid`);
      await tx.update(payments).set({ status: "success", updated_at: new Date() }).where(eq(payments.id, payment.id));
      const meta = (payment.metadata ?? {}) as { payer_name?: string; payer_email?: string };
      return {
        alreadyConfirmed: false, event: null, createdRows: [], waitlistedCount: 0, payerSummary: null,
        cabfThanks: meta.payer_email ? { name: meta.payer_name ?? "", email: meta.payer_email, amount: payment.amount_paise, ref: payment.sabpaisa_txn_id ?? payment.client_txn_id ?? payment.id } : null,
      };
    }

    if (payment.purpose !== "event_registration") {
      // Not an event — just flip to success and let whichever subsystem
      // owns that purpose handle its own fulfilment.
      await tx.update(payments).set({
        status: "success",
        updated_at: new Date(),
      }).where(eq(payments.id, payment.id));
      return { alreadyConfirmed: false, event: null, createdRows: [], waitlistedCount: 0, payerSummary: null };
    }

    const [event] = await tx.select().from(events).where(eq(events.id, payment.ref_id!)).limit(1);
    if (!event) throw new Error(`Payment ${paymentId}: linked event not found`);

    // Paying online for seats already booked as "pay at venue": no new
    // registrations — the existing seats move onto this payment.
    if ((payment.metadata as Record<string, unknown> | null)?.settles_venue_payment_id) {
      await settleVenueDueInTx(tx, payment);
      return {
        alreadyConfirmed: false, event, createdRows: [] as Array<{ id: string; user_id: string; status: string }>,
        waitlistedCount: 0, activatedPostingId: null as string | null, payerSummary: null,
      };
    }

    const metadata = (payment.metadata ?? {}) as { attendee_user_ids?: string[]; seat_count?: number; booker_attends?: boolean };
    const attendeeIds = Array.isArray(metadata.attendee_user_ids) ? metadata.attendee_user_ids : [];
    const bookerId = payment.payer_user_id!;
    // booker_attends=false → the payer booked only for other people.
    const seatHolders: Array<{ user_id: string; booked_by: string | null }> = [
      ...(metadata.booker_attends === false ? [] : [{ user_id: bookerId, booked_by: null }]),
      ...attendeeIds.map((uid) => ({ user_id: uid, booked_by: bookerId })),
    ];

    // Skip seat holders who already have an active registration — handles
    // webhook-after-verify race and the (rare) manual self-register
    // between pay-click and payment confirmation.
    const existingRows = await tx
      .select({ user_id: eventRegistrations.user_id })
      .from(eventRegistrations)
      .where(and(
        eq(eventRegistrations.event_id, event.id),
        inArray(eventRegistrations.user_id, seatHolders.map((h) => h.user_id)),
        isNull(eventRegistrations.deleted_at),
      ));
    const alreadyRegistered = new Set(existingRows.map((r) => r.user_id));
    const toCreate = seatHolders.filter((h) => !alreadyRegistered.has(h.user_id));

    // Capacity check inside the txn — if event filled up between pay-click
    // and payment-confirm, batch-waitlist the whole group. Treasurer later
    // decides whether to refund via the refunds admin.
    const [fresh] = await tx.select({
      capacity: events.capacity,
      registered_count: events.registered_count,
    }).from(events).where(eq(events.id, event.id)).limit(1);
    const seatsLeft = fresh.capacity !== null ? fresh.capacity - fresh.registered_count : Infinity;
    // Also over the member / non-member limit (when the event has one) → waitlist.
    // No waitlist any more: someone who has PAID always gets their seat,
    // even if the event filled up while they were paying (a seat or two
    // over the limit is better than taking money without a seat).
    const overLimit = (fresh.capacity !== null && seatsLeft < toCreate.length)
      || (toCreate.length > 0 && !(await checkSeatPools(event.id, toCreate.map((h) => h.user_id), tx)).ok);
    if (overLimit) console.warn(`[payments] ${payment.id}: event ${event.id} over its seat limit after payment — seats confirmed anyway`); // eslint-disable-line no-console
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

    await tx.update(payments).set({
      status: "success",
      metadata: willBeFull
        ? { ...(payment.metadata as object || {}), needs_refund: "event_full_after_payment" }
        : payment.metadata,
      updated_at: new Date(),
    }).where(eq(payments.id, payment.id));

    // Payer summary — only needed when we're about to fire the sold-out
    // notifications, but cheap enough to always collect so the caller
    // doesn't need a second round-trip. Null name/email are tolerated by
    // the template's render step (unknown vars become empty string).
    const metadataForPayer = (payment.metadata ?? {}) as { payer_name?: string; payer_email?: string };
    // gateway_txn_id for the treasurer's sold-out notification — surface
    // whichever provider's id the row carries. The template uses the
    // provider-neutral `{{gateway_txn_id}}` var (see migration 0103 step 5)
    // so adding a new gateway later just means another branch here.
    const gatewayTxnId = payment.sabpaisa_txn_id ?? payment.client_txn_id ?? null;
    const payerSummary = willBeFull ? {
      payment_id:      payment.id,
      payer_user_id:   bookerId,
      payer_name:      metadataForPayer.payer_name ?? "",
      payer_email:     metadataForPayer.payer_email ?? "",
      amount_paise:    payment.amount_paise,
      gateway_txn_id:  gatewayTxnId,
    } : null;

    return {
      alreadyConfirmed: false,
      event,
      createdRows,
      waitlistedCount: regStatus === "waitlisted" ? createdRows.length : 0,
      activatedPostingId: null as string | null,
      payerSummary,
    };
  });

  // Fire job-alert dispatch outside the txn — a posting that just went
  // live from pending_payment should fan out to its category subscribers
  // just like a free posting would have on creation. dispatchJobAlerts
  // never throws (it logs internally) so it's safe to await here.
  if (!result.alreadyConfirmed && result.activatedPostingId) {
    await dispatchJobAlerts(result.activatedPostingId).catch(() => { /* swallow */ });
  }

  // Fire S.1 confirmations outside the txn. notifyAsync never throws so
  // these are fire-and-forget.
  if (!result.alreadyConfirmed && result.event && result.createdRows.length > 0) {
    const startsAt = result.event.starts_at instanceof Date
      ? result.event.starts_at
      : new Date(result.event.starts_at);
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

  // Sold-out alert: event filled up between pay-click and payment-confirm.
  // Treasurer gets the refund request; payer gets a "sorry, you're on the
  // waitlist, refund incoming" note. Fires outside the txn + after the
  // registration notifications so a notify failure never prevents the
  // confirmation from completing.
  if (!result.alreadyConfirmed && result.waitlistedCount > 0 && result.event && result.payerSummary) {
    const startsAt = result.event.starts_at instanceof Date
      ? result.event.starts_at
      : new Date(result.event.starts_at);
    await fireSoldOutNotifications({
      payment_id:      result.payerSummary.payment_id,
      payer_user_id:   result.payerSummary.payer_user_id,
      payer_name:      result.payerSummary.payer_name,
      payer_email:     result.payerSummary.payer_email,
      amount_paise:    result.payerSummary.amount_paise,
      gateway_txn_id:  result.payerSummary.gateway_txn_id,
      event_title:     result.event.title,
      event_date:      startsAt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium" }),
      branch_id:       result.event.branch_id ?? null,
    }).catch((err) => {
      // Don't let a notify failure propagate — the payment and
      // registration-as-waitlisted work has already landed.
      // eslint-disable-next-line no-console
      console.error("[confirm] sold-out notification dispatch failed:", err);
    });
  }

  // CABF thank-you email.
  const cabf = (result as { cabfThanks?: { name: string; email: string; amount: number; ref: string } | null }).cabfThanks;
  if (!result.alreadyConfirmed && cabf) {
    const amt = `₹${paiseToRupees(cabf.amount)}`;
    void sendEmail({
      to: cabf.email,
      subject: "Thank you for your contribution to the CA Benevolent Fund",
      body: `Dear ${cabf.name || "Member"},\n\nThank you for contributing ${amt} to the CA Benevolent Fund through ICAI Nagpur Branch.\nPayment reference: ${cabf.ref}\n\nICAI Nagpur Branch`,
      html: `<p>Dear ${(cabf.name || "Member").replace(/[<>&]/g, "")},</p><p>Thank you for contributing <strong>${amt}</strong> to the CA Benevolent Fund through ICAI Nagpur Branch.</p><p>Payment reference: ${cabf.ref}</p><p>ICAI Nagpur Branch</p>`,
    }).catch(() => { /* never block the payment */ });
  }

  // Reading room deposit confirmation email.
  const rr = result as { readingRoomDepositFor?: string | null; depositAmount?: number };
  if (!result.alreadyConfirmed && rr.readingRoomDepositFor) {
    const [u] = await db.select({ name: users.name, email: users.email }).from(users)
      .where(eq(users.id, rr.readingRoomDepositFor)).limit(1);
    if (u) void emailDepositPaid(u, rr.depositAmount ?? 0);
  }

  // A "failed" online payment that later succeeds settles any seats the
  // member had meanwhile booked as pay-at-venue.
  if (!result.alreadyConfirmed) {
    await settleVenueBookingPaidOnline(paymentId).catch((err) => {
      // eslint-disable-next-line no-console
      console.error("[confirm] settling pay-at-venue booking failed:", err);
    });
    // GST invoice for an event booking (emailed to the payer). Skips
    // anything that isn't an event booking; never blocks the payment.
    void issueAndEmailInvoice(paymentId);
  }

  return {
    ok: true,
    alreadyConfirmed: result.alreadyConfirmed,
    createdCount: result.createdRows.length,
    waitlistedCount: result.waitlistedCount,
    activatedPostingId: result.activatedPostingId,
  };
}

// Flip a payment to failed when the gateway confirms the outcome is terminal.
// Called from both /verify and /webhook when the outcome is "failed" or
// "aborted". Idempotent — if the row is already in a terminal state, no-op.
export async function markPaymentFailed(paymentId: string, reason: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [p] = await tx.select({ status: payments.status }).from(payments).where(eq(payments.id, paymentId)).limit(1);
    if (!p) return;
    if (p.status === "success" || p.status === "refunded" || p.status === "partially_refunded") {
      // Don't downgrade a successful payment just because a stale webhook
      // arrived last. Rare but possible under network reordering.
      return;
    }
    await tx.update(payments).set({
      status: "failed",
      rejected_reason: reason.slice(0, 500),
      updated_at: new Date(),
    }).where(eq(payments.id, paymentId));
  });
}
