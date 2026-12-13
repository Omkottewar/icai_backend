import { Router } from "express";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "../../../db/client.js";
import { bills, users, events, committees, vendors, expenseCategories, files } from "../../../schema/index.js";
import { loadUserPermissions } from "../../auth/permissions.js";
import { storage } from "../../lib/storage.js";
import type { AuthedRequest } from "../../middleware/requireUser.js";
import { ApiError, handleApiError, need, trim } from "../../lib/apiError.js";
import { buildCsv, sendCsv } from "../../lib/csv.js";

export const billsAdminRouter = Router();

// How a bill was paid — kept outside the Drizzle schema (added here on
// first use) so older code paths selecting `bills` are unaffected.
let ensured: Promise<void> | null = null;
function ensureBillPaymentCols(): Promise<void> {
  ensured ??= db.execute(sql.raw(`
    ALTER TABLE bills ADD COLUMN IF NOT EXISTS payment_mode text;
    ALTER TABLE bills ADD COLUMN IF NOT EXISTS payment_ref text;
  `)).then(() => undefined).catch((e) => { ensured = null; throw e; });
  return ensured;
}
billsAdminRouter.use(async (_req, _res, next) => {
  try { await ensureBillPaymentCols(); next(); } catch (e) { next(e); }
});

// Maker–checker: the accountant records bills; only the treasurer, the
// branch chairman or an admin may approve, reject or mark them paid — and
// never a bill they submitted themselves (admins excepted, for a
// one-person office).
const APPROVER_ROLES = ["admin", "branch_treasurer", "branch_chairman"];
async function canApprove(userId: string): Promise<boolean> {
  const perms = await loadUserPermissions(userId);
  return APPROVER_ROLES.some((r) => perms.codes.has(r));
}
async function assertApprover(req: AuthedRequest, billId: string) {
  const userId = req.user!.id;
  const perms = await loadUserPermissions(userId);
  if (!APPROVER_ROLES.some((r) => perms.codes.has(r))) {
    throw new ApiError(403, "Only the Treasurer or Branch Chairman can approve bills");
  }
  if (!perms.isAdmin) {
    const [b] = await db.select({ submitted_by: bills.submitted_by }).from(bills).where(eq(bills.id, billId)).limit(1);
    if (b?.submitted_by === userId) throw new ApiError(403, "You submitted this bill, so someone else has to approve it");
  }
}

const UUID_RE = /^[0-9a-f-]{36}$/i;
function billId(raw: unknown): string {
  const id = trim(raw);
  if (!UUID_RE.test(id)) throw new ApiError(404, "Bill not found");
  return id;
}
function optUuid(v: unknown, label: string): string | null {
  const s = trim(v);
  if (!s) return null;
  if (!UUID_RE.test(s)) throw new ApiError(400, `${label} is not valid`);
  return s;
}
function readAmount(v: unknown, label: string): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0) throw new ApiError(400, `${label} must be more than ₹0`);
  return n;
}
const PAY_MODES = ["neft", "cheque", "upi", "cash", "card", "other"];

const STATUSES = ["draft", "submitted", "approved", "rejected", "paid"] as const;
type Status = typeof STATUSES[number];

function pickStatus(v: unknown): Status | null {
  return STATUSES.includes(v as Status) ? (v as Status) : null;
}

function parseDate(v: unknown, label: string): string {
  const s = trim(v);
  if (!s) throw new ApiError(400, `${label} is required`);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new ApiError(400, `${label} is not a valid date`);
  // Drizzle's date() column accepts an ISO yyyy-mm-dd string. Truncate the
  // input so callers can pass either yyyy-mm-dd or a full ISO timestamp.
  return s.slice(0, 10);
}

// ─── GET /api/admin/bills ─────────────────────────────────────────────────
// Accountant + treasurer share this list; filter by ?status= to narrow.
billsAdminRouter.get("/", async (req, res, next) => {
  try {
    const status = pickStatus(req.query.status);
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(5, Number(req.query.pageSize) || 20));
    const offset = (page - 1) * pageSize;

    const conds = [isNull(bills.deleted_at)] as any[];
    if (status) conds.push(eq(bills.status, status));

    const rows = await db
      .select({
        id:               bills.id,
        vendor_id:        bills.vendor_id,
        vendor_name:      bills.vendor_name,
        vendor_directory_name: vendors.name,
        category_id:      bills.category_id,
        category_label:   expenseCategories.label,
        description:      bills.description,
        amount_paise:     bills.amount_paise,
        budget_paise:     bills.budget_paise,
        bill_date:        bills.bill_date,
        bill_number:      bills.bill_number,
        status:           bills.status,
        submitted_at:     bills.submitted_at,
        approved_at:      bills.approved_at,
        paid_at:          bills.paid_at,
        rejection_reason: bills.rejection_reason,
        event_id:         bills.event_id,
        event_title:      events.title,
        committee_name:   committees.name,
        submitted_by_name: users.name,
        submitted_by:     bills.submitted_by,
        document_file_id: bills.document_file_id,
        document_path:    files.storage_path,
        document_name:    files.name,
        payment_mode:     sql<string | null>`bills.payment_mode`,
        payment_ref:      sql<string | null>`bills.payment_ref`,
      })
      .from(bills)
      .leftJoin(files, eq(files.id, bills.document_file_id))
      .leftJoin(events, eq(events.id, bills.event_id))
      .leftJoin(committees, eq(committees.id, bills.committee_id))
      .leftJoin(users, eq(users.id, bills.submitted_by))
      .leftJoin(vendors, eq(vendors.id, bills.vendor_id))
      .leftJoin(expenseCategories, eq(expenseCategories.id, bills.category_id))
      .where(and(...conds))
      .orderBy(desc(bills.created_at))
      .limit(pageSize)
      .offset(offset);

    const [{ total }] = await db
      .select({ total: sql<number>`count(*)::int`.as("total") })
      .from(bills)
      .where(and(...conds));

    const me = (req as AuthedRequest).user!.id;
    const approver = await canApprove(me);
    const perms = await loadUserPermissions(me);
    res.json({
      rows: rows.map(({ document_path, ...r }) => ({
        ...r,
        document_url: document_path ? storage().url(document_path) : null,
        // Whether *this* viewer may approve / reject / mark paid this row.
        can_approve: approver && (perms.isAdmin || r.submitted_by !== me),
      })),
      total, page, pageSize,
      can_approve: approver,
    });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /api/admin/bills/export.csv ──────────────────────────────────────
// Respects the status filter (matches the currently-active tab on the
// admin page). Rupee amounts are converted from paise for readability.
billsAdminRouter.get("/export.csv", async (req, res, next) => {
  try {
    const status = pickStatus(req.query.status);
    const conds = [isNull(bills.deleted_at)] as any[];
    if (status) conds.push(eq(bills.status, status));

    const rows = await db.select({
      bill_date:        bills.bill_date,
      status:           bills.status,
      vendor_name:      bills.vendor_name,
      description:      bills.description,
      amount_paise:     bills.amount_paise,
      budget_paise:     bills.budget_paise,
      bill_number:      bills.bill_number,
      category_label:   expenseCategories.label,
      committee_name:   committees.name,
      event_title:      events.title,
      submitted_at:     bills.submitted_at,
      submitted_by:     users.name,
      approved_at:      bills.approved_at,
      paid_at:          bills.paid_at,
      payment_mode:     sql<string | null>`bills.payment_mode`,
      payment_ref:      sql<string | null>`bills.payment_ref`,
      rejection_reason: bills.rejection_reason,
    })
      .from(bills)
      .leftJoin(events, eq(events.id, bills.event_id))
      .leftJoin(committees, eq(committees.id, bills.committee_id))
      .leftJoin(users, eq(users.id, bills.submitted_by))
      .leftJoin(expenseCategories, eq(expenseCategories.id, bills.category_id))
      .where(and(...conds))
      .orderBy(desc(bills.created_at))
      .limit(20_000);

    const csv = buildCsv(
      ["Bill date", "Status", "Vendor", "Description", "Amount (₹)",
       "Budget (₹)", "Bill number", "Category", "Committee", "Event",
       "Submitted at", "Submitted by", "Approved at", "Paid at", "Paid by (mode)", "Payment reference", "Rejection reason"],
      rows,
      (r) => [
        r.bill_date, r.status, r.vendor_name, r.description,
        r.amount_paise != null ? (Number(r.amount_paise) / 100).toFixed(2) : "",
        r.budget_paise != null ? (Number(r.budget_paise) / 100).toFixed(2) : "",
        r.bill_number, r.category_label, r.committee_name, r.event_title,
        r.submitted_at, r.submitted_by, r.approved_at, r.paid_at, r.payment_mode, r.payment_ref, r.rejection_reason,
      ],
    );
    sendCsv(res, `bills-${status || "all"}`, csv);
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/bills ────────────────────────────────────────────────
// Accountant records a new bill (draft by default).
billsAdminRouter.post("/", async (req: AuthedRequest, res, next) => {
  try {
    const vendor_name = need(trim(req.body?.vendor_name), "Vendor name");
    const bill_date = parseDate(req.body?.bill_date, "Bill date");
    const amount_paise = readAmount(req.body?.amount_paise, "Amount");

    const description    = trim(req.body?.description) || null;
    const bill_number    = trim(req.body?.bill_number) || null;
    const event_id       = optUuid(req.body?.event_id, "Event");
    const committee_id   = optUuid(req.body?.committee_id, "Committee");
    const document_file_id = optUuid(req.body?.document_file_id, "Bill copy");
    const vendor_id      = optUuid(req.body?.vendor_id, "Vendor");
    const category_id    = optUuid(req.body?.category_id, "Category");
    const budget_paise = req.body?.budget_paise != null && req.body.budget_paise !== ""
      ? readAmount(req.body.budget_paise, "Budget")
      : null;

    const submit = req.body?.submit === true;
    const status: Status = submit ? "submitted" : "draft";

    const [row] = await db.insert(bills).values({
      vendor_id,
      vendor_name,
      category_id,
      description,
      amount_paise,
      bill_date,
      bill_number,
      budget_paise,
      event_id,
      committee_id,
      document_file_id,
      status,
      submitted_by: req.user?.id ?? null,
      submitted_at: submit ? new Date() : null,
    }).returning();

    res.status(201).json({ item: row });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── PATCH /api/admin/bills/:id ───────────────────────────────────────────
// Edit a draft bill. Once submitted, a bill is locked except via approve/reject.
billsAdminRouter.patch("/:id", async (req: AuthedRequest, res, next) => {
  try {
    const id = billId(req.params.id);
    const [existing] = await db.select().from(bills)
      .where(and(eq(bills.id, id), isNull(bills.deleted_at)))
      .limit(1);
    if (!existing) throw new ApiError(404, "Bill not found");
    if (existing.status !== "draft") {
      throw new ApiError(409, "Only drafts can be edited. A rejected bill can be reopened as a draft first.");
    }

    const patch: Record<string, unknown> = { updated_at: new Date() };
    if (typeof req.body?.vendor_name === "string") patch.vendor_name = trim(req.body.vendor_name);
    if (typeof req.body?.description === "string") patch.description = trim(req.body.description) || null;
    if (typeof req.body?.bill_number === "string") patch.bill_number = trim(req.body.bill_number) || null;
    if (typeof patch.vendor_name === "string" && !patch.vendor_name) throw new ApiError(400, "Vendor name is required");
    if (req.body?.amount_paise !== undefined) patch.amount_paise = readAmount(req.body.amount_paise, "Amount");
    if (req.body?.budget_paise !== undefined) {
      patch.budget_paise = req.body.budget_paise == null || req.body.budget_paise === "" ? null : readAmount(req.body.budget_paise, "Budget");
    }
    if (typeof req.body?.bill_date === "string") patch.bill_date = parseDate(req.body.bill_date, "Bill date");
    if ("event_id" in req.body) patch.event_id = optUuid(req.body.event_id, "Event");
    if ("committee_id" in req.body) patch.committee_id = optUuid(req.body.committee_id, "Committee");
    if ("vendor_id" in req.body) patch.vendor_id = optUuid(req.body.vendor_id, "Vendor");
    if ("category_id" in req.body) patch.category_id = optUuid(req.body.category_id, "Category");
    if ("document_file_id" in req.body) patch.document_file_id = optUuid(req.body.document_file_id, "Bill copy");

    const [row] = await db.update(bills).set(patch as any).where(eq(bills.id, id)).returning();
    res.json({ item: row });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/bills/:id/submit ─────────────────────────────────────
// Accountant submits a draft for treasurer approval.
billsAdminRouter.post("/:id/submit", async (req: AuthedRequest, res, next) => {
  try {
    const id = billId(req.params.id);
    const [row] = await db.update(bills)
      .set({ status: "submitted", submitted_at: new Date(), submitted_by: req.user?.id ?? null, rejection_reason: null, updated_at: new Date() })
      .where(and(eq(bills.id, id), eq(bills.status, "draft")))
      .returning();
    if (!row) throw new ApiError(404, "Bill not found or not in draft state");
    res.json({ item: row });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/bills/:id/approve ────────────────────────────────────
billsAdminRouter.post("/:id/approve", async (req: AuthedRequest, res, next) => {
  try {
    const id = billId(req.params.id);
    await assertApprover(req, id);
    const [row] = await db.update(bills)
      .set({ status: "approved", approved_by: req.user?.id ?? null, approved_at: new Date(), updated_at: new Date() })
      .where(and(eq(bills.id, id), eq(bills.status, "submitted")))
      .returning();
    if (!row) throw new ApiError(404, "Bill not found or not in submitted state");
    res.json({ item: row });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/bills/:id/reject ─────────────────────────────────────
billsAdminRouter.post("/:id/reject", async (req: AuthedRequest, res, next) => {
  try {
    const id = billId(req.params.id);
    await assertApprover(req, id);
    const reason = need(trim(req.body?.reason), "Rejection reason");
    const [row] = await db.update(bills)
      .set({
        status: "rejected",
        rejection_reason: reason,
        approved_by: req.user?.id ?? null,
        approved_at: new Date(),
        updated_at: new Date(),
      })
      .where(and(eq(bills.id, id), eq(bills.status, "submitted")))
      .returning();
    if (!row) throw new ApiError(404, "Bill not found or not in submitted state");
    res.json({ item: row });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/bills/:id/paid ───────────────────────────────────────
// Body: { payment_mode, payment_ref?, paid_on? (yyyy-mm-dd) }
billsAdminRouter.post("/:id/paid", async (req: AuthedRequest, res, next) => {
  try {
    const id = billId(req.params.id);
    await assertApprover(req, id);
    const mode = trim(req.body?.payment_mode).toLowerCase();
    if (!PAY_MODES.includes(mode)) throw new ApiError(400, "Choose how the bill was paid (NEFT, cheque, UPI, cash…)");
    const ref = trim(req.body?.payment_ref).slice(0, 100) || null;
    if ((mode === "neft" || mode === "cheque" || mode === "upi") && !ref) {
      throw new ApiError(400, mode === "cheque" ? "Enter the cheque number" : "Enter the transaction reference (UTR)");
    }
    const paidOn = trim(req.body?.paid_on);
    const paidAt = /^\d{4}-\d{2}-\d{2}$/.test(paidOn) ? new Date(`${paidOn}T12:00:00+05:30`) : new Date();
    if (paidAt.getTime() > Date.now() + 86_400_000) throw new ApiError(400, "Payment date can't be in the future");
    const rows = (await db.execute(sql`
      UPDATE bills SET status = 'paid', paid_at = ${paidAt.toISOString()}::timestamptz,
        payment_mode = ${mode}, payment_ref = ${ref}, updated_at = now()
      WHERE id = ${id}::uuid AND status = 'approved' AND deleted_at IS NULL
      RETURNING *`)) as unknown as Array<Record<string, unknown>>;
    if (!rows[0]) throw new ApiError(404, "Bill not found or not in approved state");
    res.json({ item: rows[0] });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/bills/:id/reopen ─────────────────────────────────────
// A rejected bill goes back to draft so the accountant can fix and
// resubmit it. The rejection reason is kept until it's resubmitted.
billsAdminRouter.post("/:id/reopen", async (req: AuthedRequest, res, next) => {
  try {
    const id = billId(req.params.id);
    const [row] = await db.update(bills)
      .set({ status: "draft", approved_by: null, approved_at: null, updated_at: new Date() })
      .where(and(eq(bills.id, id), eq(bills.status, "rejected"), isNull(bills.deleted_at)))
      .returning();
    if (!row) throw new ApiError(404, "Bill not found or not rejected");
    res.json({ item: row });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── DELETE /api/admin/bills/:id ──────────────────────────────────────────
// Soft-delete; only allowed for drafts.
billsAdminRouter.delete("/:id", async (req, res, next) => {
  try {
    const id = billId(req.params.id);
    const [row] = await db.update(bills)
      .set({ deleted_at: new Date(), updated_at: new Date() })
      .where(and(eq(bills.id, id), eq(bills.status, "draft"), isNull(bills.deleted_at)))
      .returning();
    if (!row) throw new ApiError(404, "Bill not found or already submitted");
    res.json({ ok: true });
  } catch (err) { handleApiError(err, res, next); }
});
