// CA Benevolent Fund — online contributions and the public contributors list.
//
// Public (mounted at /api/cabf-contributions):
//   POST /start   { name, email, phone?, mrn?, amount_rupees, visibility }
//                 visibility: 'full' (name + amount) | 'name' (name only) | 'none'
//                 → creates a pending contribution + SabPaisa payment, returns
//                   the checkout payload. Signed-in or not.
//   GET  /list    paid contributions the contributor agreed to show
//                 (name + amount + date), newest first, with totals.
//
// Admin (mounted at /api/admin/cabf-contributions, treasurer + branch leaders):
//   GET   /           every contribution (any status), filters
//   POST  /           record a contribution received offline (cheque, cash…)
//   PATCH /:id        edit details, consent, hide / show on the public list
//   DELETE /:id       remove an offline entry or an unpaid online one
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
import { applyNameParts, readNameParts } from "../lib/nameParts.js";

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
    -- Consent detail: name only vs name + amount, and how/when it was given.
    ALTER TABLE "cabf_contributions" ADD COLUMN IF NOT EXISTS "show_amount" boolean NOT NULL DEFAULT true;
    ALTER TABLE "cabf_contributions" ADD COLUMN IF NOT EXISTS "consent_method" text;
    ALTER TABLE "cabf_contributions" ADD COLUMN IF NOT EXISTS "consent_at" timestamptz;
  `)).then(() => undefined).catch((e) => { ready = null; throw e; });
  return ready;
}

type Visibility = "full" | "name" | "none";
const CONSENT_METHODS = ["online", "written", "email", "verbal"] as const;

/** 'full' | 'name' | 'none' from the body; falls back to the old show_publicly flag. */
function readVisibility(body: any, required: boolean): Visibility | null {
  const v = trim(body?.visibility);
  if (v === "full" || v === "name" || v === "none") return v;
  if (typeof body?.show_publicly === "boolean") return body.show_publicly ? "full" : "none";
  if (required) throw new ApiError(400, "Choose whether your name can be shown on the contributors list");
  return null;
}
function visibilityCols(v: Visibility) {
  return { show_publicly: v !== "none", show_amount: v === "full" };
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
  return { name, email, phone, mrn, amount_paise: Math.round(rupees * 100) };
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
    const v = visibilityCols(readVisibility(req.body, true)!);

    const [row] = (await db.execute(sql`
      INSERT INTO cabf_contributions (user_id, name, email, phone, mrn, amount_paise, show_publicly, show_amount, consent_method, consent_at)
      VALUES (${req.user?.id ?? null}, ${c.name}, ${c.email}, ${c.phone}, ${c.mrn}, ${c.amount_paise},
              ${v.show_publicly}, ${v.show_amount}, 'online', now())
      RETURNING id`)) as unknown as Array<{ id: string }>;
    await applyNameParts("cabf_contributions", row.id, readNameParts(req.body?.name_parts));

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
      await db.update(payments).set({ status: "failed", updated_at: new Date() })
        .where(eq(payments.id, payment.id)).catch(() => {});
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
      SELECT id, name, CASE WHEN show_amount THEN amount_paise END AS amount_paise,
        to_char(paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS paid_at
      FROM cabf_contributions
      WHERE status = 'paid' AND show_publicly AND NOT hidden ${yearCond}
      ORDER BY paid_at DESC
      LIMIT 500`)) as unknown as Array<{ id: string; name: string; amount_paise: number | null; paid_at: string }>;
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
    const paidAt = readDate(req.body?.paid_on) ?? new Date();
    const v = visibilityCols(readVisibility(req.body, false) ?? "none");
    const consent = readConsent(req.body, v.show_publicly);
    const [row] = await db.execute(sql`
      INSERT INTO cabf_contributions (name, email, phone, mrn, amount_paise, show_publicly, show_amount,
        consent_method, consent_at, status, source, note, paid_at, created_by)
      VALUES (${c.name}, ${c.email}, ${c.phone}, ${c.mrn}, ${c.amount_paise}, ${v.show_publicly}, ${v.show_amount},
        ${consent.method}, ${consent.at?.toISOString() ?? null}::timestamptz,
        'paid', 'manual', ${note}, ${paidAt.toISOString()}::timestamptz, ${req.user!.id})
      RETURNING *`) as unknown as Array<Record<string, unknown>>;
    res.status(201).json({ row });
  } catch (err) { handleApiError(err, res, next); }
});

cabfContributionsAdminRouter.patch("/:id", async (req, res, next) => {
  try {
    const id = idParam(req.params.id);
    const [cur] = (await db.execute(sql`SELECT * FROM cabf_contributions WHERE id = ${id}::uuid`)) as unknown as Array<any>;
    if (!cur) throw new ApiError(404, "Not found");
    const b = req.body ?? {};
    const has = (k: string) => Object.prototype.hasOwnProperty.call(b, k);

    // Amount and date of an online payment come from the payment gateway —
    // only offline entries can change them.
    const offline = cur.source === "manual";
    let amountPaise: number | null = null;
    if (has("amount_rupees")) {
      if (!offline) throw new ApiError(400, "The amount of an online payment can't be changed");
      const rupees = Number(b.amount_rupees);
      if (!Number.isFinite(rupees) || rupees < MIN_RUPEES || rupees > MAX_RUPEES) {
        throw new ApiError(400, `Amount must be between ₹${MIN_RUPEES} and ₹${MAX_RUPEES.toLocaleString("en-IN")}`);
      }
      amountPaise = Math.round(rupees * 100);
    }
    let paidAt: Date | null = null;
    if (has("paid_on")) {
      if (!offline) throw new ApiError(400, "The date of an online payment can't be changed");
      paidAt = readDate(b.paid_on);
      if (!paidAt) throw new ApiError(400, "Date is not valid");
    }
    const email = has("email") ? (trim(b.email).toLowerCase() || "") : null;
    if (email && !EMAIL_RE.test(email)) throw new ApiError(400, "Email is not valid");
    const phone = has("phone") ? (trim(b.phone).replace(/[^\d+ ]/g, "").slice(0, 20) || "") : null;
    const mrn = has("mrn") ? (trim(b.mrn).replace(/\D/g, "").slice(0, 8) || "") : null;
    const note = has("note") ? (trim(b.note).slice(0, 300) || "") : null;
    const name = has("name") ? trim(b.name).slice(0, 120) : null;
    if (name === "") throw new ApiError(400, "Name is required");

    const vis = readVisibility(b, false);
    const v = vis ? visibilityCols(vis) : null;
    const consentGiven = has("consent_method") || has("consent_on");
    const consent = consentGiven ? readConsent(b, true) : null;
    const hidden = typeof b.hidden === "boolean" ? b.hidden : null;

    const [row] = (await db.execute(sql`
      UPDATE cabf_contributions SET
        name           = COALESCE(${name}, name),
        email          = CASE WHEN ${email}::text IS NULL THEN email ELSE NULLIF(${email}::text, '') END,
        phone          = CASE WHEN ${phone}::text IS NULL THEN phone ELSE NULLIF(${phone}::text, '') END,
        mrn            = CASE WHEN ${mrn}::text IS NULL THEN mrn ELSE NULLIF(${mrn}::text, '') END,
        note           = CASE WHEN ${note}::text IS NULL THEN note ELSE NULLIF(${note}::text, '') END,
        amount_paise   = COALESCE(${amountPaise}::int, amount_paise),
        paid_at        = COALESCE(${paidAt?.toISOString() ?? null}::timestamptz, paid_at),
        show_publicly  = COALESCE(${v?.show_publicly ?? null}::boolean, show_publicly),
        show_amount    = COALESCE(${v?.show_amount ?? null}::boolean, show_amount),
        consent_method = CASE WHEN ${consentGiven}::boolean THEN ${consent?.method ?? null}::text ELSE consent_method END,
        consent_at     = CASE WHEN ${consentGiven}::boolean THEN ${consent?.at?.toISOString() ?? null}::timestamptz ELSE consent_at END,
        hidden         = COALESCE(${hidden}::boolean, hidden)
      WHERE id = ${id}::uuid
      RETURNING *`)) as unknown as Array<Record<string, unknown>>;
    res.json({ row });
  } catch (err) { handleApiError(err, res, next); }
});

// Delete — offline entries, or online ones that were never paid. A paid
// online contribution is money on record: hide it instead.
cabfContributionsAdminRouter.delete("/:id", async (req, res, next) => {
  try {
    const id = idParam(req.params.id);
    const [cur] = (await db.execute(sql`SELECT source, status FROM cabf_contributions WHERE id = ${id}::uuid`)) as unknown as Array<any>;
    if (!cur) throw new ApiError(404, "Not found");
    if (cur.source !== "manual" && cur.status === "paid") {
      throw new ApiError(400, "This was paid online, so it stays on record. Use Hide to take it off the public list.");
    }
    await db.execute(sql`DELETE FROM cabf_contributions WHERE id = ${id}::uuid`);
    res.json({ ok: true });
  } catch (err) { handleApiError(err, res, next); }
});

function idParam(raw: unknown): string {
  const id = trim(raw);
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, "Not found");
  return id;
}

function readDate(raw: unknown): Date | null {
  const d = trim(raw);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(`${d}T12:00:00+05:30`) : null;
}

/** How and when the contributor agreed to be listed (admin-entered rows). */
function readConsent(body: any, listed: boolean): { method: string | null; at: Date | null } {
  if (!listed) return { method: null, at: null };
  const m = trim(body?.consent_method);
  if (!(CONSENT_METHODS as readonly string[]).includes(m)) {
    throw new ApiError(400, "Say how the contributor agreed to be listed (written form, email or verbally)");
  }
  return { method: m, at: readDate(body?.consent_on) ?? new Date() };
}
