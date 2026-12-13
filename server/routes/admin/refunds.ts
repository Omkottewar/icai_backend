import { Router } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../../../db/client.js";
import { paymentRefunds, payments, users } from "../../../schema/index.js";
import type { AuthedRequest } from "../../middleware/requireUser.js";
import { ApiError, handleApiError, need, trim } from "../../lib/apiError.js";
import { buildCsv, sendCsv } from "../../lib/csv.js";

export const refundsAdminRouter = Router();

const STATUSES = ["requested", "approved", "rejected", "processed"] as const;
type Status = typeof STATUSES[number];

// ─── GET /api/admin/refunds ───────────────────────────────────────────────
// Treasurer's refund queue. Default filter: status='requested' (newest first).
refundsAdminRouter.get("/", async (req, res, next) => {
  try {
    const status = trim(req.query.status);
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(5, Number(req.query.pageSize) || 20));
    const offset = (page - 1) * pageSize;

    const conds = [] as any[];
    if (status && STATUSES.includes(status as Status)) {
      conds.push(eq(paymentRefunds.status, status));
    }

    const rows = await db
      .select({
        id:            paymentRefunds.id,
        payment_id:    paymentRefunds.payment_id,
        amount_paise:  paymentRefunds.amount_paise,
        reason:        paymentRefunds.reason,
        status:        paymentRefunds.status,
        requested_at:  paymentRefunds.requested_at,
        approved_at:   paymentRefunds.approved_at,
        processed_at:  paymentRefunds.processed_at,
        notes:         paymentRefunds.notes,
        gateway_refund_id: paymentRefunds.razorpay_refund_id,
        payment_amount_paise: payments.amount_paise,
        payment_purpose:      payments.purpose,
        payer_name:           users.name,
        payer_email:          users.email,
      })
      .from(paymentRefunds)
      .leftJoin(payments, eq(payments.id, paymentRefunds.payment_id))
      .leftJoin(users, eq(users.id, payments.payer_user_id))
      .where(conds.length ? and(...conds) : sql`true`)
      .orderBy(desc(paymentRefunds.requested_at))
      .limit(pageSize)
      .offset(offset);

    const [{ total }] = await db
      .select({ total: sql<number>`count(*)::int`.as("total") })
      .from(paymentRefunds)
      .where(conds.length ? and(...conds) : sql`true`);

    res.json({ rows, total, page, pageSize });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /api/admin/refunds/owed ──────────────────────────────────────────
// Payments the system has flagged as owing money back (a paid registration
// whose cancellation was approved, a booking that arrived after the event
// filled up, a job posting deleted/closed after paying) that don't yet
// have refunds covering the amount. This is the treasurer's to-do list —
// "Start refund" turns a row into a refund request.
const OWED_REASON: Record<string, string> = {
  cancellation_approved: "Cancellation approved",
  event_full_after_payment: "Event was full when payment arrived",
  posting_deleted_after_payment: "Job posting deleted after payment",
  duplicate_posting_payment: "Job posting paid twice",
};
refundsAdminRouter.get("/owed", async (_req, res, next) => {
  try {
    const rows = (await db.execute(sql`
      SELECT p.id AS payment_id, p.created_at, p.amount_paise, p.purpose,
             p.metadata->>'needs_refund' AS flag,
             COALESCE((p.metadata->>'needs_refund_paise')::int, p.amount_paise) AS owed_total_paise,
             COALESCE(p.sabpaisa_txn_id, p.razorpay_payment_id, p.upi_utr) AS gateway_ref,
             COALESCE(p.metadata->>'event_title', '') AS item,
             u.name AS payer_name, u.email AS payer_email, u.phone AS payer_phone,
             COALESCE((SELECT SUM(r.amount_paise) FROM payment_refunds r
                        WHERE r.payment_id = p.id AND r.status <> 'rejected'), 0)::int AS in_pipeline_paise
      FROM payments p
      LEFT JOIN users u ON u.id = p.payer_user_id
      WHERE p.deleted_at IS NULL AND p.status = 'success' AND p.metadata->>'needs_refund' IS NOT NULL
      ORDER BY p.updated_at DESC
      LIMIT 500`)) as unknown as Array<Record<string, any>>;
    const items = rows
      .map((r) => ({
        ...r,
        reason: OWED_REASON[r.flag] ?? String(r.flag).replace(/_/g, " "),
        owed_paise: Math.max(0, Math.min(Number(r.owed_total_paise), Number(r.amount_paise)) - Number(r.in_pipeline_paise)),
      }))
      .filter((r) => r.owed_paise > 0);
    res.json({ items, total_owed_paise: items.reduce((s, r) => s + r.owed_paise, 0) });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /api/admin/refunds/export.csv ────────────────────────────────────
refundsAdminRouter.get("/export.csv", async (req, res, next) => {
  try {
    const status = trim(req.query.status);
    const conds = [] as any[];
    if (status && STATUSES.includes(status as Status)) conds.push(eq(paymentRefunds.status, status));

    const rows = await db.select({
      requested_at:  paymentRefunds.requested_at,
      status:        paymentRefunds.status,
      payer_name:    users.name,
      payer_email:   users.email,
      amount_paise:  paymentRefunds.amount_paise,
      reason:        paymentRefunds.reason,
      approved_at:   paymentRefunds.approved_at,
      processed_at:  paymentRefunds.processed_at,
      gateway_refund_id: paymentRefunds.razorpay_refund_id,
      notes:         paymentRefunds.notes,
      payment_purpose: payments.purpose,
      payment_amount_paise: payments.amount_paise,
    })
      .from(paymentRefunds)
      .leftJoin(payments, eq(payments.id, paymentRefunds.payment_id))
      .leftJoin(users, eq(users.id, payments.payer_user_id))
      .where(conds.length ? and(...conds) : sql`true`)
      .orderBy(desc(paymentRefunds.requested_at))
      .limit(20_000);

    const csv = buildCsv(
      ["Requested at", "Status", "Payer", "Payer email", "Amount (₹)", "Reason",
       "Approved at", "Processed at", "Gateway refund ID", "Notes",
       "Payment purpose", "Payment amount (₹)"],
      rows,
      (r) => [
        r.requested_at, r.status, r.payer_name, r.payer_email,
        r.amount_paise != null ? (Number(r.amount_paise) / 100).toFixed(2) : "",
        r.reason, r.approved_at, r.processed_at, r.gateway_refund_id, r.notes,
        r.payment_purpose,
        r.payment_amount_paise != null ? (Number(r.payment_amount_paise) / 100).toFixed(2) : "",
      ],
    );
    sendCsv(res, `refunds-${status || "all"}`, csv);
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/refunds ──────────────────────────────────────────────
// Initiate a refund against a successful payment. Caller is typically the
// treasurer or admin; the chairman can also override.
refundsAdminRouter.post("/", async (req: AuthedRequest, res, next) => {
  try {
    const payment_id = need(trim(req.body?.payment_id), "Payment ID");
    if (!/^[0-9a-f-]{36}$/i.test(payment_id)) throw new ApiError(404, "Payment not found");
    const reason = need(trim(req.body?.reason), "Reason");
    const amount_paise = Math.trunc(Number(req.body?.amount_paise));
    if (!Number.isFinite(amount_paise) || amount_paise <= 0) {
      throw new ApiError(400, "amount_paise must be a positive integer");
    }

    const [payment] = await db.select().from(payments).where(eq(payments.id, payment_id)).limit(1);
    if (!payment) throw new ApiError(404, "Payment not found");
    if (payment.status !== "success") throw new ApiError(400, "Only successful payments can be refunded");
    // Count refunds already in the pipeline, not just this one — two partial
    // refunds must not add up to more than was paid.
    const [{ already }] = await db
      .select({ already: sql<number>`COALESCE(SUM(${paymentRefunds.amount_paise}), 0)::int` })
      .from(paymentRefunds)
      .where(and(eq(paymentRefunds.payment_id, payment_id), sql`${paymentRefunds.status} <> 'rejected'`));
    const left = payment.amount_paise - Number(already);
    if (amount_paise > left) {
      throw new ApiError(400, left <= 0
        ? "This payment has already been fully refunded (or a refund for the full amount is pending)"
        : `Only ₹${(left / 100).toLocaleString("en-IN")} of this payment is left to refund`);
    }

    const [row] = await db.insert(paymentRefunds).values({
      payment_id,
      amount_paise,
      reason,
      status: "requested",
      requested_by: req.user?.id ?? null,
    }).returning();

    res.status(201).json({ item: row });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/refunds/:id/approve ──────────────────────────────────
refundsAdminRouter.post("/:id/approve", async (req: AuthedRequest, res, next) => {
  try {
    const id = need(trim(req.params.id), "Refund ID");
    const notes = trim(req.body?.notes) || null;

    const [row] = await db.update(paymentRefunds)
      .set({
        status: "approved",
        approved_by: req.user?.id ?? null,
        approved_at: new Date(),
        notes,
        updated_at: new Date(),
      })
      .where(and(eq(paymentRefunds.id, id), eq(paymentRefunds.status, "requested")))
      .returning();
    if (!row) throw new ApiError(404, "Refund not found or no longer pending");
    res.json({ item: row });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/refunds/:id/reject ───────────────────────────────────
refundsAdminRouter.post("/:id/reject", async (req: AuthedRequest, res, next) => {
  try {
    const id = need(trim(req.params.id), "Refund ID");
    const notes = need(trim(req.body?.notes), "Rejection note");

    const [row] = await db.update(paymentRefunds)
      .set({
        status: "rejected",
        approved_by: req.user?.id ?? null,
        approved_at: new Date(),
        notes,
        updated_at: new Date(),
      })
      .where(and(eq(paymentRefunds.id, id), eq(paymentRefunds.status, "requested")))
      .returning();
    if (!row) throw new ApiError(404, "Refund not found or no longer pending");
    res.json({ item: row });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/refunds/:id/processed ────────────────────────────────
// Marks the refund as processed at the gateway (SabPaisa refund id / bank
// UTR recorded by the treasurer).
refundsAdminRouter.post("/:id/processed", async (req, res, next) => {
  try {
    const id = need(trim(req.params.id), "Refund ID");
    const gateway_refund_id = need(trim(req.body?.gateway_refund_id), "Refund reference (gateway refund ID or bank UTR)");

    const [row] = await db.update(paymentRefunds)
      .set({
        status: "processed",
        razorpay_refund_id: gateway_refund_id,
        processed_at: new Date(),
        updated_at: new Date(),
      })
      .where(and(eq(paymentRefunds.id, id), eq(paymentRefunds.status, "approved")))
      .returning();
    if (!row) throw new ApiError(404, "Refund not found or not in approved state");
    res.json({ item: row });
  } catch (err) { handleApiError(err, res, next); }
});
