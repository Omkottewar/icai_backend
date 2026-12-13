// Reconciliation cron for stuck SabPaisa payment rows.
//
// If the SabPaisa callback never reaches us (user closed the tab, network
// drop), a row can stay `pending` although the money went through. Every
// 30 min this picks SabPaisa rows pending for over an hour, checks them
// with SabPaisa's Transaction Enquiry API (one at a time, as the docs
// require) and confirms or fails them. confirm/fail are idempotent, so a
// late callback after reconciliation is harmless.

import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { payments } from "../../schema/index.js";
import { enquireTransaction, amountMatches, SabPaisaBlockedError } from "./sabpaisa/client.js";
import { describeSabPaisa } from "./sabpaisa/types.js";
import { confirmPaymentAndFulfil, markPaymentFailed } from "./payments/confirm.js";

const TICK_MS = 30 * 60 * 1000;              // every 30 minutes
const STALE_AFTER_MINUTES = 60;              // only touch rows older than 1 hour
// Hard cap per tick — if we somehow accumulate thousands of stuck rows,
// we don't want one tick blocking the event loop forever. Fresh rows get
// picked up on the next tick.
const MAX_PER_TICK = 200;

let intervalHandle: ReturnType<typeof setInterval> | null = null;

// Last run on this machine — shown on the admin Payments page so a silent
// failure (e.g. SabPaisa's firewall refusing our server) is visible.
export type ReconcileSummary = {
  checked: number; confirmed: number; failed: number; stillPending: number; errored: number;
  expired: number; blocked: string | null; ran_at: string;
};
let lastRun: ReconcileSummary | null = null;
export function lastReconcileRun(): ReconcileSummary | null { return lastRun; }

/**
 * Online checkouts that can never complete: Razorpay/legacy rows (those
 * gateways are no longer used) and SabPaisa rows that never got a
 * transaction id, all older than a day. Pay-at-venue and manual UPI rows
 * are left alone — they wait for a person.
 */
async function expireAbandoned(): Promise<number> {
  const rows = (await db.execute(sql`
    UPDATE payments
    SET status = 'failed',
        rejected_reason = COALESCE(rejected_reason, 'Checkout abandoned — no payment received'),
        updated_at = now()
    WHERE deleted_at IS NULL
      AND status IN ('created', 'pending')
      AND created_at < now() - interval '24 hours'
      AND (provider IN ('razorpay', 'legacy')
           OR (provider = 'sabpaisa' AND client_txn_id IS NULL))
    RETURNING id`)) as unknown as Array<{ id: string }>;
  return rows.length;
}

export async function reconcileStuckPayments(): Promise<ReconcileSummary> {
  let expired = 0;
  try { expired = await expireAbandoned(); } catch (e) {
    // eslint-disable-next-line no-console
    console.error("[paymentReconciliationCron] expire abandoned failed", e);
  }
  const stuck = await db
    .select({
      id: payments.id,
      provider: payments.provider,
      client_txn_id:     payments.client_txn_id,
      amount_paise:      payments.amount_paise,
      created_at:        payments.created_at,
    })
    .from(payments)
    .where(and(
      isNull(payments.deleted_at),
      sql`(
        (${payments.status} = 'pending'
          AND ${payments.created_at} < now() - interval '${sql.raw(String(STALE_AFTER_MINUTES))} minutes')
        OR
        -- Member left the SabPaisa page via Back: re-check for 48 h in case
        -- the payment went through after all.
        (${payments.status} = 'failed'
          AND ${payments.metadata}->>'abandoned_at' IS NOT NULL
          AND ${payments.created_at} > now() - interval '48 hours')
      )`,
      eq(payments.provider, "sabpaisa"),
      sql`${payments.client_txn_id} IS NOT NULL`,
    ))
    .limit(MAX_PER_TICK);

  let confirmed = 0;
  let failed = 0;
  let stillPending = 0;
  let errored = 0;

  // SabPaisa rows are checked with the documented Transaction Enquiry API
  // (one request at a time — the loop below is sequential, as the docs
  // require). Set RECONCILE_SABPAISA=0 to skip them.
  const sabpaisaReconcileEnabled = (process.env.RECONCILE_SABPAISA ?? "").trim() !== "0";

  let sabpaisaSkippedThisTick = 0;
  let sabpaisaBlocked: SabPaisaBlockedError | null = null;
  for (const row of stuck) {
    try {
      if (row.provider === "sabpaisa") {
        if (!sabpaisaReconcileEnabled || sabpaisaBlocked) {
          sabpaisaSkippedThisTick++;
          stillPending++;
          continue;
        }
        if (!row.client_txn_id) {
          // Row labelled sabpaisa but with no client_txn_id — can't be
          // looked up. Rare: usually means init crashed between row
          // creation and client_txn_id persistence. Skip.
          stillPending++;
          continue;
        }
        const { outcome, response } = await enquireTransaction(row.client_txn_id);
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
          }).where(eq(payments.id, row.id));
        }
        const ageHours = (Date.now() - new Date(row.created_at).getTime()) / 3_600_000;
        if (outcome === "success" && response) {
          if (!amountMatches(response, row.amount_paise)) {
            // eslint-disable-next-line no-console
            console.error(`[paymentReconciliationCron] SabPaisa amount mismatch on ${row.id}: amount=${response.amount}`);
            stillPending++;
          } else {
            await confirmPaymentAndFulfil(row.id);
            confirmed++;
          }
        } else if (outcome === "failed" || outcome === "aborted") {
          await markPaymentFailed(row.id, describeSabPaisa(response) || `Reconciliation: SabPaisa reported ${outcome}`);
          failed++;
        } else if (outcome === "not_found" && ageHours > 24) {
          // Never reached SabPaisa's checkout (404 from enquiry) for a day.
          await markPaymentFailed(row.id, "Reconciliation: transaction not found at SabPaisa");
          failed++;
        } else {
          stillPending++;
        }
      }
    } catch (err) {
      errored++;
      // Firewall block applies to every row — stop asking this tick and
      // log one line instead of a stack trace per payment.
      if (err instanceof SabPaisaBlockedError) { sabpaisaBlocked = err; continue; }
      // eslint-disable-next-line no-console
      console.error(`[paymentReconciliationCron] row ${row.id} (${row.provider}) failed:`, err);
    }
  }

  if (sabpaisaBlocked) {
    // eslint-disable-next-line no-console
    console.warn(`[paymentReconciliationCron] ${sabpaisaBlocked.message}. Skipped the other ${sabpaisaSkippedThisTick} SabPaisa row(s) this run.`);
    sabpaisaSkippedThisTick = 0;
  }
  if (sabpaisaSkippedThisTick > 0) {
    // One log line per tick, not per row. Visible to ops but doesn't
    // storm the log pipeline the way the 403 stack traces did.
    // eslint-disable-next-line no-console
    console.log(`[paymentReconciliationCron] skipped ${sabpaisaSkippedThisTick} SabPaisa row(s) — RECONCILE_SABPAISA=0`);
  }

  lastRun = {
    checked: stuck.length, confirmed, failed, stillPending, errored, expired,
    blocked: sabpaisaBlocked ? sabpaisaBlocked.message : null,
    ran_at: new Date().toISOString(),
  };
  return lastRun;
}

export function startPaymentReconciliationCron(): void {
  if (intervalHandle) return;
  // First pass a few minutes after boot, so frequent deploys/restarts don't
  // keep pushing the first check past the 30-minute mark.
  setTimeout(() => {
    reconcileStuckPayments()
      .then((s) => { if (s.checked > 0 || s.expired > 0) console.log(`[paymentReconciliationCron] boot run`, s); })
      .catch((err) => console.error("[paymentReconciliationCron] boot run failed", err));
  }, 3 * 60 * 1000).unref?.();
  intervalHandle = setInterval(() => {
    reconcileStuckPayments()
      .then((summary) => {
        if (summary.checked > 0 || summary.expired > 0) {
          // eslint-disable-next-line no-console
          console.log(`[paymentReconciliationCron]`, summary);
        }
      })
      .catch((err) => {
        // eslint-disable-next-line no-console
        console.error("[paymentReconciliationCron] tick failed", err);
      });
  }, TICK_MS);
}

export function stopPaymentReconciliationCron(): void {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}
