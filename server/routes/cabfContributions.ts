// CA Benevolent Fund — online contributions and the public contributors list.
//
// Public (mounted at /api/cabf-contributions):
//   POST /start   { name, email, phone?, mrn?, amount_rupees, show_publicly }
//                 → creates a pending contribution + SabPaisa payment, returns
//                   the checkout payload. Signed-in or not.
//   GET  /list    paid contributions the contributor agreed to show
//                 (name + amount + date), newest first, with totals.
//
// Admin (mounted at /api/admin/cabf-contributions, treasurer + branch leaders):
//   GET   /           every contribution (any status), filters
//   POST  /           record a contribution received offline (cheque, cash…)
//   PATCH /:id        hide / show on the public list, fix name
//
// Payment success is handled in lib/payments/confirm.ts (purpose
// 'cabf_donation', ref_type 'cabf_contribution').

import { Router } from "express";
import { eq, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { payments } from "../../schema/index.js";
import { optionalUser, type AuthedRequest } from "../middleware/requireUser.js";
import { bookingWriteLimiter } from "../middleware/rateLimit.js";
import { ApiError, handleApiError, need, trim } from "../lib/apiError.js";
import { buildInitRedirect, paiseToRupees } from "../lib/sabpaisa/client.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_RUPEES = 100;
const MAX_RUPEES = 1000000;

let ready: Promise<void> | null = null;
export function ensureCabfContributions(): Promise<void> {
  ready ??= db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS "cabf_contributions" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
      "payment_id" uuid REFERENCES "payments"("id") ON DELETE SET NULL,
      "name" text NOT NULL,
      "email" text,
      "phone" text,
      "mrn" text,
      "amount_paise" integer NOT NULL CHECK ("amount_paise" > 0),
      "show_publicly" boolean NOT NULL DEFAULT true,
      "hidden" boolean NOT NULL DEFAULT false,
      "status" text NOT NULL DEFAULT 'pending',
      "source" text NOT NULL DEFAULT 'online',
      "note" text,
      "paid_at" timestamptz,
      "created_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
      "created_at" timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS "cabf_contributions_public_idx"
      ON "cabf_contributions" ("status", "paid_at" DESC);
  `)).then(() => undefined).catch((e) => { ready = null; throw e; });
  return ready;
}

function readContributor(body: any) {
  const name = need(trim(body?.name), "Name").slice(0, 120);
  const email = trim(body?.email).toLowerCase() || null;
  if (email && !EMAIL_RE.test(email)) throw new ApiError(400, "Email is not valid");
  const phone = trim(body?.phone).replace(/[^\d+ ]/g, "").slice(0, 20) || null;
  const mrn = trim(body?.mrn).replace(/\D/g, "").slice(0, 8) || null;
  const rupees = Number(body?.amount_rupees);
  if (!Number.isFinite(rupees) || rupees < MIN_RUPEES || rupees > MAX_RUPEES) {
    throw new ApiError(400, `Amount must be between ₹${MIN_RUPEES} and ₹${MAX_RUPEES.toLocaleString("en-IN")}`);
  }
  return { name, email, phone, mrn, amount_paise: Math.round(rupees * 100), show_publicly: body?.show_publicly !== false };
}

// ─── Public ────────────────────────────────────────────────────────────────
export const cabfContributionsRouter = Router();
cabfContributionsRouter.use(async (_req, _res, next) => {
  try { await ensureCabfContributions(); next(); } catch (e) { next(e); }
});

cabfContributionsRouter.post("/start", bookingWriteLimiter, optionalUser, async (req: AuthedRequest, res, next) => {
  try {
    const c = readContributor(req.body);
    if (!c.email) throw new ApiError(400, "Email is required for the receipt");

    const [row] = (await db.execute(sql`
      INSERT INTO cabf_contributions (user_id, name, email, phone, mrn, amount_paise, show_publicly)
      VALUES (${req.user?.id ?? null}, ${c.name}, ${c.email}, ${c.phone}, ${c.mrn}, ${c.amount_paise}, ${c.show_publicly})
      RETURNING id`)) as unknown as Array<{ id: string }>;

    const [payment] = await db.insert(payments).values({
      payer_user_id: req.user?.id ?? null,
      amount_paise:  c.amount_paise,
      status:        "created",
      purpose:       "cabf_donation",
      ref_type:      "cabf_contribution",
      ref_id:        row.id,
      provider:      "sabpaisa",
      metadata:      { payer_name: c.name, payer_email: c.email, payer_phone: c.phone ?? "", mrn: c.mrn ?? "" },
    }).returning();

    let built;
    try {
      built = buildInitRedirect({
        payment_id:   payment.id,
        amountRupees: paiseToRupees(c.amount_paise),
        payerName:    c.name,
        payerEmail:   c.email,
        payerPhone:   c.phone ?? "",
        notes: { purpose: "cabf_donation", ref_id: row.id },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new ApiError(503, `Online payments are not available right now (${msg}). Please contact the branch office.`);
    }

    await db.update(payments).set({ client_txn_id: built.clientTxnId, status: "pending", updated_at: new Date() })
      .where(eq(payments.id, payment.id));
    await db.execute(sql`UPDATE cabf_contributions SET payment_id = ${payment.id} WHERE id = ${row.id}`);

    res.json({
      payment_id: payment.id,
      provider: "sabpaisa",
      sabpaisa: {
        action: built.redirect.action, clientCode: built.redirect.clientCode, encData: built.redirect.encData,
        amount_paise: c.amount_paise, currency: "INR",
      },
    });
  } catch (err) { handleApiError(err, res, next); }
});

cabfContributionsRouter.get("/list", async (req, res, next) => {
  try {
    const year = Number(req.query.year);
    const yearCond = Number.isInteger(year) && year > 2000
      ? sql`AND EXTRACT(YEAR FROM paid_at AT TIME ZONE 'Asia/Kolkata') = ${year}`
      : sql``;
    const rows = (await db.execute(sql`
      SELECT id, name, amount_paise,
        to_char(paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS paid_at
      FROM cabf_contributions
      WHERE status = 'paid' AND show_publicly AND NOT hidden ${yearCond}
      ORDER BY paid_at DESC
      LIMIT 500`)) as unknown as Array<{ id: string; name: string; amount_paise: number; paid_at: string }>;
    const [tot] = (await db.execute(sql`
      SELECT count(*)::int AS count, COALESCE(sum(amount_paise), 0)::bigint AS total_paise
      FROM cabf_contributions WHERE status = 'paid' ${yearCond}`)) as unknown as Array<{ count: number; total_paise: string }>;
    const years = (await db.execute(sql`
      SELECT DISTINCT EXTRACT(YEAR FROM paid_at AT TIME ZONE 'Asia/Kolkata')::int AS y
      FROM cabf_contributions WHERE status = 'paid' AND paid_at IS NOT NULL ORDER BY 1 DESC`)) as unknown as Array<{ y: number }>;
    res.json({
      rows,
      // Totals include contributors who chose not to be listed.
      total_count: tot?.count ?? 0,
      total_paise: Number(tot?.total_paise ?? 0),
      years: years.map((r) => r.y),
    });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── Admin ─────────────────────────────────────────────────────────────────
export const cabfContributionsAdminRouter = Router();
cabfContributionsAdminRouter.use(async (_req, _res, next) => {
  try { await ensureCabfContributions(); next(); } catch (e) { next(e); }
});

cabfContributionsAdminRouter.get("/", async (req, res, next) => {
  try {
    const status = trim(req.query.status);
    const statusCond = status ? sql`WHERE c.status = ${status}` : sql``;
    const rows = await db.execute(sql`
      SELECT c.*, p.sabpaisa_txn_id, p.client_txn_id
      FROM cabf_contributions c
      LEFT JOIN payments p ON p.id = c.payment_id
      ${statusCond}
      ORDER BY COALESCE(c.paid_at, c.created_at) DESC
      LIMIT 1000`);
    const [tot] = (await db.execute(sql`
      SELECT count(*)::int AS count, COALESCE(sum(amount_paise), 0)::bigint AS total_paise
      FROM cabf_contributions WHERE status = 'paid'`)) as unknown as Array<{ count: number; total_paise: string }>;
    res.json({ rows, paid_count: tot?.count ?? 0, paid_total_paise: Number(tot?.total_paise ?? 0) });
  } catch (err) { handleApiError(err, res, next); }
});

// Record a contribution that came in outside the website.
cabfContributionsAdminRouter.post("/", async (req: AuthedRequest, res, next) => {
  try {
    const c = readContributor(req.body);
    const note = trim(req.body?.note).slice(0, 300) || null;
    const paidOn = trim(req.body?.paid_on);
    const paidAt = paidOn && /^\d{4}-\d{2}-\d{2}$/.test(paidOn) ? new Date(`${paidOn}T12:00:00+05:30`) : new Date();
    const [row] = await db.execute(sql`
      INSERT INTO cabf_contributions (name, email, phone, mrn, amount_paise, show_publicly, status, source, note, paid_at, created_by)
      VALUES (${c.name}, ${c.email}, ${c.phone}, ${c.mrn}, ${c.amount_paise}, ${c.show_publicly}, 'paid', 'manual', ${note}, ${paidAt.toISOString()}::timestamptz, ${req.user!.id})
      RETURNING *`) as unknown as Array<Record<string, unknown>>;
    res.status(201).json({ row });
  } catch (err) { handleApiError(err, res, next); }
});

cabfContributionsAdminRouter.patch("/:id", async (req, res, next) => {
  try {
    const id = trim(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, "Not found");
    const hidden = req.body?.hidden;
    const name = trim(req.body?.name);
    const [row] = (await db.execute(sql`
      UPDATE cabf_contributions SET
        hidden = COALESCE(${typeof hidden === "boolean" ? hidden : null}::boolean, hidden),
        name   = COALESCE(${name || null}, name)
      WHERE id = ${id}::uuid
      RETURNING *`)) as unknown as Array<Record<string, unknown>>;
    if (!row) throw new ApiError(404, "Not found");
    res.json({ row });
  } catch (err) { handleApiError(err, res, next); }
});
