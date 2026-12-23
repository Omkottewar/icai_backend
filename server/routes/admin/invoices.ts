// Admin: GST invoices for event bookings (see lib/invoices.ts).
//   GET  /api/admin/invoices/settings          — branch details printed on invoices
//   PUT  /api/admin/invoices/settings
//   GET  /api/admin/invoices?from=&to=&q=&page= — issued invoices
//   GET  /api/admin/invoices/export.xlsx?from=&to= — invoice register (for GST returns)
//   POST /api/admin/invoices/issue-missing      — issue for older paid bookings, oldest first
//   GET  /api/admin/invoices/:paymentId.pdf
//   POST /api/admin/invoices/:paymentId/issue   — issue (or re-send) one invoice
// Access follows the "Payments" row in Access control (treasurer, accountant).

import { Router } from "express";
import { sql } from "drizzle-orm";
import { db } from "../../../db/client.js";
import type { AuthedRequest } from "../../middleware/requireUser.js";
import { ApiError, handleApiError, trim } from "../../lib/apiError.js";
import { sendReport } from "../../lib/reportsXlsx.js";
import { logAudit } from "../../lib/audit.js";
import {
  emailInvoice, ensureInvoiceTables, getInvoice, getIssuer, issueInvoice, issueMissingInvoices,
  issuerMissing, saveIssuer, streamInvoicePdf, type InvoiceData,
} from "../../lib/invoices.js";

export const invoicesAdminRouter = Router();
const UUID = /^[0-9a-f-]{36}$/i;

invoicesAdminRouter.get("/settings", async (_req, res, next) => {
  try {
    const issuer = await getIssuer();
    res.json({ issuer, missing: issuerMissing(issuer) });
  } catch (err) { handleApiError(err, res, next); }
});

invoicesAdminRouter.put("/settings", async (req: AuthedRequest, res, next) => {
  try {
    const before = await getIssuer();
    let issuer;
    try { issuer = await saveIssuer(req.body ?? {}, req.user!.id); }
    catch (e: any) { throw new ApiError(e?.status ?? 400, e?.message ?? "Could not save"); }
    await logAudit({
      entity_type: "site_setting", entity_id: null as any, action: "invoice_details_updated",
      actor: { user_id: req.user!.id, ip: req.ip }, before, after: issuer,
      note: "Invoice details (branch name, GSTIN, address, signatory) updated",
    }).catch(() => {});
    res.json({ issuer, missing: issuerMissing(issuer) });
  } catch (err) { handleApiError(err, res, next); }
});

function rangeSql(query: Record<string, unknown>) {
  const from = trim(query.from), to = trim(query.to), q = trim(query.q);
  const parts = [sql`TRUE`];
  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) parts.push(sql`i.invoice_date >= ${from}::date`);
  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) parts.push(sql`i.invoice_date <= ${to}::date`);
  if (q) {
    const like = `%${q}%`;
    parts.push(sql`(i.invoice_no ILIKE ${like} OR i.data->'buyer'->>'name' ILIKE ${like}
      OR i.data->'buyer'->>'email' ILIKE ${like} OR i.data->'buyer'->>'gstin' ILIKE ${like}
      OR i.data->'event'->>'title' ILIKE ${like})`);
  }
  return sql.join(parts, sql` AND `);
}

invoicesAdminRouter.get("/", async (req, res, next) => {
  try {
    await ensureInvoiceTables();
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = 50;
    const where = rangeSql(req.query as any);
    const rows = (await db.execute(sql`
      SELECT i.payment_id, i.invoice_no, i.invoice_date::text AS invoice_date, i.emailed_at,
             i.data->>'title' AS title,
             i.data->'buyer'->>'name' AS buyer, i.data->'buyer'->>'email' AS buyer_email,
             i.data->'buyer'->>'gstin' AS buyer_gstin,
             i.data->'event'->>'title' AS event_title,
             (i.data->'line'->>'qty')::int AS qty,
             (i.data->'line'->>'taxable_paise')::bigint AS taxable_paise,
             (i.data->'tax'->>'total_gst_paise')::bigint AS gst_paise,
             (i.data->>'total_paise')::bigint AS total_paise
      FROM event_invoices i WHERE ${where}
      ORDER BY i.fy DESC, i.seq DESC
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`)) as unknown as Array<Record<string, any>>;
    const [{ total, sum_total, sum_gst }] = (await db.execute(sql`
      SELECT count(*)::int AS total,
             COALESCE(sum((i.data->>'total_paise')::bigint), 0)::bigint AS sum_total,
             COALESCE(sum((i.data->'tax'->>'total_gst_paise')::bigint), 0)::bigint AS sum_gst
      FROM event_invoices i WHERE ${where}`)) as unknown as Array<Record<string, any>>;
    const [{ pending }] = (await db.execute(sql`
      SELECT count(*)::int AS pending FROM payments p
      LEFT JOIN users u ON u.id = p.payer_user_id
      WHERE p.purpose = 'event_registration' AND p.ref_type = 'event'
        AND p.status IN ('success','refunded','partially_refunded') AND p.amount_paise > 0
        AND NOT COALESCE(u.is_test, false)
        AND NOT EXISTS (SELECT 1 FROM event_invoices i WHERE i.payment_id = p.id)`)) as unknown as Array<{ pending: number }>;
    res.json({
      rows: rows.map((r) => ({ ...r, qty: Number(r.qty), taxable_paise: Number(r.taxable_paise), gst_paise: Number(r.gst_paise), total_paise: Number(r.total_paise) })),
      total: Number(total), page, pageSize,
      sums: { total_paise: Number(sum_total), gst_paise: Number(sum_gst) },
      pending: Number(pending),
    });
  } catch (err) { handleApiError(err, res, next); }
});

invoicesAdminRouter.get("/export.xlsx", async (req, res, next) => {
  try {
    await ensureInvoiceTables();
    const rows = (await db.execute(sql`
      SELECT i.invoice_no, i.invoice_date, i.data FROM event_invoices i
      WHERE ${rangeSql(req.query as any)} ORDER BY i.fy, i.seq`)) as unknown as Array<{ invoice_no: string; invoice_date: string; data: InvoiceData }>;
    const out = rows.map((r) => {
      const d = r.data;
      return {
        invoice_no: r.invoice_no,
        invoice_date: new Date(r.invoice_date),
        type: d.buyer.b2b ? "B2B" : "B2C",
        title: d.title,
        buyer: d.buyer.name,
        buyer_gstin: d.buyer.gstin ?? "",
        place: `${d.buyer.state_code}-${d.buyer.state_name}`,
        email: d.buyer.email,
        event: d.event.title,
        sac: d.line.sac,
        qty: d.line.qty,
        taxable: d.line.taxable_paise,
        rate: d.tax.gst_percent ? `${d.tax.gst_percent}%` : "0%",
        cgst: d.tax.cgst_paise,
        sgst: d.tax.sgst_paise,
        igst: d.tax.igst_paise,
        total: d.total_paise,
        mode: d.payment.mode,
        reference: d.payment.reference,
      };
    });
    const from = trim(req.query.from), to = trim(req.query.to);
    await sendReport(res, {
      plain: true,
      filename: `invoice-register-${new Date().toISOString().slice(0, 10)}`,
      title: "Invoice register — event registrations",
      subtitle: [from && `From ${from}`, to && `to ${to}`].filter(Boolean).join(" ") || "All invoices",
      sheetName: "Invoices",
      showTotals: true,
      columns: [
        { header: "Invoice no", key: "invoice_no", kind: "text", width: 20 },
        { header: "Date", key: "invoice_date", kind: "date" },
        { header: "B2B / B2C", key: "type", kind: "text", width: 9 },
        { header: "Document", key: "title", kind: "text", width: 14 },
        { header: "Billed to", key: "buyer", kind: "text", width: 30 },
        { header: "Buyer GSTIN", key: "buyer_gstin", kind: "text", width: 18 },
        { header: "Place of supply", key: "place", kind: "text", width: 18 },
        { header: "Email", key: "email", kind: "text", width: 28 },
        { header: "Event", key: "event", kind: "text", width: 36 },
        { header: "SAC", key: "sac", kind: "text", width: 8 },
        { header: "Seats", key: "qty", kind: "number", width: 7 },
        { header: "Taxable value", key: "taxable", kind: "currency" },
        { header: "GST rate", key: "rate", kind: "text", width: 8 },
        { header: "CGST", key: "cgst", kind: "currency" },
        { header: "SGST", key: "sgst", kind: "currency" },
        { header: "IGST", key: "igst", kind: "currency" },
        { header: "Invoice total", key: "total", kind: "currency" },
        { header: "Paid via", key: "mode", kind: "text", width: 16 },
        { header: "Payment ref", key: "reference", kind: "text", width: 22 },
      ],
      rows: out,
    });
  } catch (err) { handleApiError(err, res, next); }
});

invoicesAdminRouter.post("/issue-missing", async (req: AuthedRequest, res, next) => {
  try {
    const r = await issueMissingInvoices(1000);
    if (r.reason) throw new ApiError(400, r.reason);
    await logAudit({
      entity_type: "payment", entity_id: null as any, action: "invoices_issued_bulk",
      actor: { user_id: req.user!.id, ip: req.ip }, after: r,
      note: `Issued ${r.issued} invoices for earlier paid bookings`,
    }).catch(() => {});
    res.json(r);
  } catch (err) { handleApiError(err, res, next); }
});

invoicesAdminRouter.get("/:paymentId.pdf", async (req, res, next) => {
  try {
    const id = trim(req.params.paymentId);
    if (!UUID.test(id)) throw new ApiError(400, "Invalid payment");
    let inv = await getInvoice(id);
    if (!inv) {
      const r = await issueInvoice(id);
      if (r.status === "skipped") throw new ApiError(400, `No invoice: ${r.reason}`);
      inv = await getInvoice(id);
    }
    if (!inv) throw new ApiError(404, "Invoice not found");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${inv.invoice_no.replace(/\//g, "-")}.pdf"`);
    streamInvoicePdf(res, inv);
  } catch (err) { handleApiError(err, res, next); }
});

// Issue one invoice now (if missing) and email it to the payer.
invoicesAdminRouter.post("/:paymentId/issue", async (req: AuthedRequest, res, next) => {
  try {
    const id = trim(req.params.paymentId);
    if (!UUID.test(id)) throw new ApiError(400, "Invalid payment");
    const r = await issueInvoice(id);
    if (r.status === "skipped") throw new ApiError(400, `No invoice: ${r.reason}`);
    const emailed = req.body?.email === false ? false : await emailInvoice(id);
    res.json({ invoice_no: r.invoice_no, emailed });
  } catch (err) { handleApiError(err, res, next); }
});
