// GST invoices for event registrations.
//
// One invoice per paid booking (payment). Numbered NGP/2026-27/0001 — a
// running number per financial year (April–March), never reused. The
// branch's own details (legal name, GSTIN, address, signatory…) come from
// the "Invoice details" form on the admin Invoices page and are copied into
// each invoice when it's issued, so later edits never change old invoices.
//
// Bill-to: the person who paid. If their profile has a firm GSTIN, the
// invoice is made out to the firm with that GSTIN (B2B) so they can claim
// the GST back. Same state as the branch → CGST + SGST, otherwise IGST.
//
// Issued automatically when a payment succeeds (online, collected at the
// venue, or a verified UPI payment), or in bulk for older payments from the
// admin page (oldest first, so numbers follow payment dates).
//
// Raw SQL only (tables created on first use), like the other add-on tables.

import { createHmac } from "node:crypto";
import type { Writable } from "node:stream";
import PDFDocument from "pdfkit";
import { sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { sendEmail } from "./email.js";

// ── Settings ─────────────────────────────────────────────────────────────
export interface InvoiceIssuer {
  legal_name: string;
  trade_name: string;
  gstin: string;
  pan: string;
  address: string;
  state_name: string;
  email: string;
  phone: string;
  sac_code: string;
  signatory_name: string;
  signatory_designation: string;
  prefix: string;
  footer_note: string;
}
const SETTINGS_KEY = "invoice.issuer";
const EMPTY_ISSUER: InvoiceIssuer = {
  legal_name: "", trade_name: "", gstin: "", pan: "", address: "", state_name: "",
  email: "", phone: "", sac_code: "", signatory_name: "", signatory_designation: "",
  prefix: "NGP", footer_note: "",
};

export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

const STATES: Record<string, string> = {
  "01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh", "05": "Uttarakhand",
  "06": "Haryana", "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh", "10": "Bihar", "11": "Sikkim",
  "12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur", "15": "Mizoram", "16": "Tripura", "17": "Meghalaya",
  "18": "Assam", "19": "West Bengal", "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh",
  "24": "Gujarat", "26": "Dadra and Nagar Haveli and Daman and Diu", "27": "Maharashtra", "29": "Karnataka",
  "30": "Goa", "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry",
  "35": "Andaman and Nicobar Islands", "36": "Telangana", "37": "Andhra Pradesh", "38": "Ladakh",
};
export const stateOfGstin = (g: string | null | undefined) => (g && /^\d{2}/.test(g) ? g.slice(0, 2) : null);

let ensured: Promise<void> | null = null;
export function ensureInvoiceTables(): Promise<void> {
  ensured ??= (async () => {
    await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS event_invoices (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      payment_id   uuid NOT NULL UNIQUE,
      invoice_no   text NOT NULL UNIQUE,
      fy           text NOT NULL,
      seq          integer NOT NULL,
      invoice_date date NOT NULL,
      data         jsonb NOT NULL,
      emailed_at   timestamptz,
      created_at   timestamptz NOT NULL DEFAULT now(),
      UNIQUE (fy, seq))`));
  })().catch((e) => { ensured = null; throw e; });
  return ensured;
}

export async function getIssuer(): Promise<InvoiceIssuer> {
  const [row] = (await db.execute(sql`SELECT value FROM site_settings WHERE key = ${SETTINGS_KEY}`)) as unknown as Array<{ value: string }>;
  try { return { ...EMPTY_ISSUER, ...(row?.value ? JSON.parse(row.value) : {}) }; } catch { return { ...EMPTY_ISSUER }; }
}

/** What's still missing before invoices can be issued (empty = ready). */
export function issuerMissing(i: InvoiceIssuer): string[] {
  const miss: string[] = [];
  if (!i.legal_name.trim()) miss.push("Legal name");
  if (!GSTIN_RE.test(i.gstin.trim().toUpperCase())) miss.push("GSTIN");
  if (!i.address.trim()) miss.push("Address");
  if (!i.sac_code.trim()) miss.push("SAC code");
  if (!i.signatory_name.trim()) miss.push("Signatory name");
  if (!i.prefix.trim()) miss.push("Number prefix");
  return miss;
}

export async function saveIssuer(raw: Record<string, unknown>, userId: string): Promise<InvoiceIssuer> {
  const clean = (v: unknown, max = 300) => String(v ?? "").replace(/\s+\n/g, "\n").trim().slice(0, max);
  const next: InvoiceIssuer = {
    legal_name: clean(raw.legal_name, 200),
    trade_name: clean(raw.trade_name, 200),
    gstin: clean(raw.gstin, 15).toUpperCase(),
    pan: clean(raw.pan, 10).toUpperCase(),
    address: clean(raw.address, 500),
    state_name: clean(raw.state_name, 60),
    email: clean(raw.email, 120),
    phone: clean(raw.phone, 40),
    sac_code: clean(raw.sac_code, 10),
    signatory_name: clean(raw.signatory_name, 120),
    signatory_designation: clean(raw.signatory_designation, 120),
    prefix: clean(raw.prefix, 12).toUpperCase().replace(/[^A-Z0-9-]/g, "") || "NGP",
    footer_note: clean(raw.footer_note, 400),
  };
  if (next.gstin && !GSTIN_RE.test(next.gstin)) throw Object.assign(new Error("GSTIN doesn't look right (15 characters, e.g. 27AAATT1234A1Z5)."), { status: 400 });
  if (next.gstin && !next.state_name) next.state_name = STATES[next.gstin.slice(0, 2)] ?? "";
  await db.execute(sql`
    INSERT INTO site_settings (key, value, updated_by, updated_at)
    VALUES (${SETTINGS_KEY}, ${JSON.stringify(next)}, ${userId}::uuid, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`);
  return next;
}

// ── Numbering ────────────────────────────────────────────────────────────
const istDate = (d: Date) => new Date(d.getTime() + 330 * 60_000); // shift to IST for date parts
export function fyOf(d: Date): string {
  const t = istDate(d);
  const y = t.getUTCFullYear(), m = t.getUTCMonth() + 1;
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}
const isoDateIst = (d: Date) => istDate(d).toISOString().slice(0, 10);

// ── Issue ────────────────────────────────────────────────────────────────
export interface InvoiceData {
  title: "Tax Invoice" | "Bill of Supply";
  issuer: InvoiceIssuer & { state_code: string };
  buyer: { name: string; person: string; email: string; phone: string; gstin: string | null; state_code: string; state_name: string; b2b: boolean };
  event: { title: string; date: string; venue: string };
  line: { description: string; sac: string; qty: number; rate_paise: number; taxable_paise: number };
  tax: { gst_percent: number; intra_state: boolean; cgst_paise: number; sgst_paise: number; igst_paise: number; total_gst_paise: number };
  total_paise: number;
  payment: { mode: string; reference: string; paid_at: string };
}

type IssueResult =
  | { status: "issued" | "exists"; invoice_no: string; payment_id: string }
  | { status: "skipped"; reason: string; payment_id: string };

/** Issue the invoice for one payment (safe to call many times). */
export async function issueInvoice(paymentId: string): Promise<IssueResult> {
  await ensureInvoiceTables();
  const [have] = (await db.execute(sql`SELECT invoice_no FROM event_invoices WHERE payment_id = ${paymentId}::uuid`)) as unknown as Array<{ invoice_no: string }>;
  if (have) return { status: "exists", invoice_no: have.invoice_no, payment_id: paymentId };

  const issuer = await getIssuer();
  const missing = issuerMissing(issuer);
  if (missing.length) return { status: "skipped", reason: `Invoice details not filled in: ${missing.join(", ")}`, payment_id: paymentId };

  const [p] = (await db.execute(sql`
    SELECT p.id, p.status::text AS status, p.provider, p.purpose, p.amount_paise, p.metadata,
           p.sabpaisa_txn_id, p.sabpaisa_payment_mode, p.upi_utr, p.client_txn_id,
           CASE WHEN p.provider = 'sabpaisa'
                THEN COALESCE(LEAST(p.return_received_at, p.webhook_received_at, p.last_verified_at), p.verified_at, p.created_at)
                ELSE COALESCE(p.verified_at, p.created_at) END AS paid_at,
           e.title AS event_title, e.starts_at, e.venue, e.mode::text AS event_mode,
           e.gst_applicable, e.gst_percent::float AS gst_percent,
           u.name AS payer_name, u.email AS payer_email, u.phone AS payer_phone, COALESCE(u.is_test, false) AS is_test,
           NULLIF(btrim(to_jsonb(mp) ->> 'firm_name'), '') AS firm_name,
           NULLIF(upper(btrim(to_jsonb(mp) ->> 'firm_gstin')), '') AS firm_gstin,
           (SELECT count(*)::int FROM event_registrations r WHERE r.payment_id = p.id AND r.deleted_at IS NULL) AS seats
    FROM payments p
    JOIN events e ON e.id = p.ref_id
    LEFT JOIN users u ON u.id = p.payer_user_id
    LEFT JOIN member_profiles mp ON mp.user_id = p.payer_user_id AND mp.deleted_at IS NULL
    WHERE p.id = ${paymentId}::uuid`)) as unknown as Array<Record<string, any>>;
  if (!p) return { status: "skipped", reason: "Payment not found", payment_id: paymentId };
  if (p.purpose !== "event_registration") return { status: "skipped", reason: "Not an event booking", payment_id: paymentId };
  if (!["success", "refunded", "partially_refunded"].includes(p.status)) return { status: "skipped", reason: "Not paid", payment_id: paymentId };
  if (Number(p.amount_paise) <= 0) return { status: "skipped", reason: "Free booking", payment_id: paymentId };
  if (p.is_test) return { status: "skipped", reason: "Test account", payment_id: paymentId };

  const meta = (p.metadata ?? {}) as Record<string, any>;
  const total = Number(p.amount_paise);
  const gstPct = p.gst_applicable ? Number(p.gst_percent) || 0 : 0;
  const gst = meta.gst_paise != null && meta.gst_paise !== ""
    ? Math.round(Number(meta.gst_paise))
    : gstPct > 0 ? total - Math.round(total * 100 / (100 + gstPct)) : 0;
  const taxable = total - gst;
  const qty = Math.max(1, Number(p.seats) || Number(meta.seat_count) || 1);

  const issuerState = issuer.gstin.slice(0, 2);
  const buyerGstin = p.firm_gstin && GSTIN_RE.test(p.firm_gstin) ? String(p.firm_gstin) : null;
  const buyerState = buyerGstin ? buyerGstin.slice(0, 2) : issuerState;
  const intra = buyerState === issuerState;
  const half = Math.round(gst / 2);

  const paidAt = new Date(p.paid_at);
  const startsAt = new Date(p.starts_at);
  const mode = p.provider === "pay_at_venue"
    ? `At venue (${String(meta.collected_mode || "cash").toUpperCase()})`
    : p.provider === "upi_manual" || p.upi_utr ? "UPI" : `Online${p.sabpaisa_payment_mode ? ` (${p.sabpaisa_payment_mode})` : ""}`;
  const reference = String(p.sabpaisa_txn_id || meta.collected_reference || p.upi_utr || p.client_txn_id || "");

  const data: InvoiceData = {
    title: gst > 0 ? "Tax Invoice" : "Bill of Supply",
    issuer: { ...issuer, state_code: issuerState, state_name: issuer.state_name || STATES[issuerState] || "" },
    buyer: {
      name: buyerGstin ? (p.firm_name || p.payer_name || "") : (p.payer_name || ""),
      person: String(p.payer_name || ""),
      email: String(p.payer_email || ""),
      phone: String(p.payer_phone || ""),
      gstin: buyerGstin,
      state_code: buyerState,
      state_name: STATES[buyerState] || "",
      b2b: !!buyerGstin,
    },
    event: {
      title: String(p.event_title),
      date: startsAt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }),
      venue: String(p.venue || (p.event_mode === "online" ? "Online" : "")),
    },
    line: {
      description: `Registration fee — ${p.event_title}`,
      sac: issuer.sac_code,
      qty,
      rate_paise: Math.round(taxable / qty),
      taxable_paise: taxable,
    },
    tax: {
      gst_percent: gstPct,
      intra_state: intra,
      cgst_paise: intra ? half : 0,
      sgst_paise: intra ? gst - half : 0,
      igst_paise: intra ? 0 : gst,
      total_gst_paise: gst,
    },
    total_paise: total,
    payment: { mode, reference, paid_at: paidAt.toISOString() },
  };

  const fy = fyOf(paidAt);
  const invoiceDate = isoDateIst(paidAt);
  const issued = await db.transaction(async (tx) => {
    // One numbering sequence per financial year — serialise issuers.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('event_invoices'))`);
    const [again] = (await tx.execute(sql`SELECT invoice_no FROM event_invoices WHERE payment_id = ${paymentId}::uuid`)) as unknown as Array<{ invoice_no: string }>;
    if (again) return { invoice_no: again.invoice_no, fresh: false };
    const [{ next }] = (await tx.execute(sql`SELECT COALESCE(max(seq), 0) + 1 AS next FROM event_invoices WHERE fy = ${fy}`)) as unknown as Array<{ next: number }>;
    const seq = Number(next);
    const invoiceNo = `${issuer.prefix}/${fy}/${String(seq).padStart(4, "0")}`;
    await tx.execute(sql`
      INSERT INTO event_invoices (payment_id, invoice_no, fy, seq, invoice_date, data)
      VALUES (${paymentId}::uuid, ${invoiceNo}, ${fy}, ${seq}, ${invoiceDate}::date, ${JSON.stringify(data)}::jsonb)`);
    return { invoice_no: invoiceNo, fresh: true };
  });
  return { status: issued.fresh ? "issued" : "exists", invoice_no: issued.invoice_no, payment_id: paymentId };
}

/** Issue + email the invoice to the payer. Never throws (payments must not fail on it). */
export async function issueAndEmailInvoice(paymentId: string): Promise<void> {
  try {
    const r = await issueInvoice(paymentId);
    if (r.status !== "issued") return;
    await emailInvoice(paymentId);
  } catch (e) {
    console.warn("[invoices] issue failed for", paymentId, e); // eslint-disable-line no-console
  }
}

export async function emailInvoice(paymentId: string): Promise<boolean> {
  const inv = await getInvoice(paymentId);
  if (!inv || !inv.data.buyer.email) return false;
  const d = inv.data;
  const url = invoiceLink(paymentId);
  const amt = rupees(d.total_paise);
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
  const r = await sendEmail({
    to: d.buyer.email,
    subject: `Your invoice ${inv.invoice_no} — ${d.event.title}`,
    body: `Dear ${d.buyer.person || "Member"},\n\nThank you for registering for "${d.event.title}" (${d.event.date}).\n\nYour ${d.title.toLowerCase()} ${inv.invoice_no} for ${amt} is ready:\n${url}\n\nYou can also download it any time from your dashboard on the portal.\n\n— ${d.issuer.trade_name || d.issuer.legal_name}`,
    html: `<p>Dear ${esc(d.buyer.person || "Member")},</p>
      <p>Thank you for registering for <strong>${esc(d.event.title)}</strong> (${esc(d.event.date)}).</p>
      <p>Your ${d.title.toLowerCase()} <strong>${esc(inv.invoice_no)}</strong> for <strong>${amt}</strong> is ready.</p>
      <p><a href="${url}">Download invoice (PDF)</a></p>
      <p>You can also download it any time from your dashboard on the portal.</p>
      <p>— ${esc(d.issuer.trade_name || d.issuer.legal_name)}</p>`,
  });
  if (r.status === "sent" || r.status === "skipped") {
    await db.execute(sql`UPDATE event_invoices SET emailed_at = now() WHERE payment_id = ${paymentId}::uuid`);
    return true;
  }
  return false;
}

export async function getInvoice(paymentId: string): Promise<{ invoice_no: string; invoice_date: string; data: InvoiceData; payer_user_id: string | null } | null> {
  await ensureInvoiceTables();
  const [row] = (await db.execute(sql`
    SELECT i.invoice_no, i.invoice_date::text AS invoice_date, i.data, p.payer_user_id
    FROM event_invoices i JOIN payments p ON p.id = i.payment_id
    WHERE i.payment_id = ${paymentId}::uuid`)) as unknown as Array<any>;
  return row ? { invoice_no: row.invoice_no, invoice_date: row.invoice_date, data: row.data as InvoiceData, payer_user_id: row.payer_user_id } : null;
}

/** Issue invoices for every older paid booking that has none, oldest first. */
export async function issueMissingInvoices(limit = 500): Promise<{ issued: number; skipped: number; reason?: string }> {
  await ensureInvoiceTables();
  const missing = issuerMissing(await getIssuer());
  if (missing.length) return { issued: 0, skipped: 0, reason: `Invoice details not filled in: ${missing.join(", ")}` };
  const rows = (await db.execute(sql`
    SELECT p.id FROM payments p
    LEFT JOIN users u ON u.id = p.payer_user_id
    WHERE p.purpose = 'event_registration' AND p.ref_type = 'event'
      AND p.status IN ('success','refunded','partially_refunded') AND p.amount_paise > 0
      AND NOT COALESCE(u.is_test, false)
      AND NOT EXISTS (SELECT 1 FROM event_invoices i WHERE i.payment_id = p.id)
    ORDER BY CASE WHEN p.provider = 'sabpaisa'
                  THEN COALESCE(LEAST(p.return_received_at, p.webhook_received_at, p.last_verified_at), p.verified_at, p.created_at)
                  ELSE COALESCE(p.verified_at, p.created_at) END ASC
    LIMIT ${limit}`)) as unknown as Array<{ id: string }>;
  let issued = 0, skipped = 0;
  for (const r of rows) {
    const out = await issueInvoice(r.id);
    if (out.status === "issued") issued++; else if (out.status === "skipped") skipped++;
  }
  return { issued, skipped };
}

// ── Download links ───────────────────────────────────────────────────────
// A signed link so the emailed invoice opens without signing in.
function linkKey(): string {
  const base = process.env.JWT_SECRET;
  if (!base) throw new Error("JWT_SECRET is not set");
  return createHmac("sha256", base).update("invoice-link").digest("hex");
}
export function invoiceToken(paymentId: string): string {
  return createHmac("sha256", linkKey()).update(paymentId).digest("base64url").slice(0, 32);
}
export function invoiceLink(paymentId: string): string {
  return `${process.env.APP_URL ?? ""}/api/events/invoices/${paymentId}.pdf?t=${invoiceToken(paymentId)}`;
}

// ── PDF ──────────────────────────────────────────────────────────────────
export const rupees = (paise: number) => `Rs ${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const num = (paise: number) => (paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve",
  "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
function words99(n: number): string { return n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? " " + ONES[n % 10] : ""}`; }
function words999(n: number): string {
  const h = Math.floor(n / 100), r = n % 100;
  return [h ? `${ONES[h]} Hundred` : "", r ? words99(r) : ""].filter(Boolean).join(" ");
}
/** Indian-style amount in words: "Eight Hundred Eighty Five Rupees Only". */
export function amountInWords(paise: number): string {
  let n = Math.floor(paise / 100);
  const p = paise % 100;
  if (n === 0 && p === 0) return "Zero Rupees Only";
  const parts: string[] = [];
  const crore = Math.floor(n / 1e7); n %= 1e7;
  const lakh = Math.floor(n / 1e5); n %= 1e5;
  const thousand = Math.floor(n / 1e3); n %= 1e3;
  if (crore) parts.push(`${words999(crore)} Crore`);
  if (lakh) parts.push(`${words99(lakh)} Lakh`);
  if (thousand) parts.push(`${words99(thousand)} Thousand`);
  if (n) parts.push(words999(n));
  let s = parts.length ? `${parts.join(" ")} Rupees` : "";
  if (p) s += `${s ? " and " : ""}${words99(p)} Paise`;
  return `${s} Only`;
}

export function streamInvoicePdf(out: Writable, inv: { invoice_no: string; invoice_date: string; data: InvoiceData }) {
  const d = inv.data;
  const doc = new PDFDocument({ size: "A4", margin: 40 });
  doc.pipe(out);
  const W = doc.page.width - 80; // content width
  const L = 40;
  const grey = "#555555";

  // Header
  doc.font("Helvetica-Bold").fontSize(16).fillColor("#000").text(d.issuer.legal_name, L, 40, { width: W * 0.62 });
  if (d.issuer.trade_name && d.issuer.trade_name !== d.issuer.legal_name) doc.font("Helvetica").fontSize(10).text(d.issuer.trade_name, { width: W * 0.62 });
  doc.font("Helvetica").fontSize(9).fillColor(grey).text(d.issuer.address, { width: W * 0.62 });
  const contact = [d.issuer.phone && `Phone: ${d.issuer.phone}`, d.issuer.email && `Email: ${d.issuer.email}`].filter(Boolean).join("   ");
  if (contact) doc.text(contact, { width: W * 0.62 });
  doc.fillColor("#000").font("Helvetica-Bold").text(`GSTIN: ${d.issuer.gstin}`, { width: W * 0.62, continued: !!d.issuer.pan });
  if (d.issuer.pan) doc.font("Helvetica").text(`    PAN: ${d.issuer.pan}`);
  doc.font("Helvetica").text(`State: ${d.issuer.state_name} (${d.issuer.state_code})`, { width: W * 0.62 });
  const headerBottom = doc.y;

  doc.font("Helvetica-Bold").fontSize(15).text(d.title.toUpperCase(), L + W * 0.62, 40, { width: W * 0.38, align: "right" });
  doc.font("Helvetica").fontSize(9.5)
    .text(`Invoice no: ${inv.invoice_no}`, L + W * 0.62, doc.y + 4, { width: W * 0.38, align: "right" })
    .text(`Date: ${new Date(inv.invoice_date + "T00:00:00Z").toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" })}`, { width: W * 0.38, align: "right" })
    .text(`Place of supply: ${d.buyer.state_name} (${d.buyer.state_code})`, { width: W * 0.38, align: "right" });

  let y = Math.max(headerBottom, doc.y) + 14;
  doc.moveTo(L, y).lineTo(L + W, y).strokeColor("#999").stroke();
  y += 10;

  // Bill to
  doc.font("Helvetica-Bold").fontSize(9).fillColor(grey).text("BILL TO", L, y);
  doc.fillColor("#000").font("Helvetica-Bold").fontSize(11).text(d.buyer.name || "—", L, doc.y + 2, { width: W * 0.6 });
  doc.font("Helvetica").fontSize(9.5);
  if (d.buyer.b2b && d.buyer.person && d.buyer.person !== d.buyer.name) doc.text(`Attn: ${d.buyer.person}`, { width: W * 0.6 });
  if (d.buyer.gstin) doc.font("Helvetica-Bold").text(`GSTIN: ${d.buyer.gstin}`, { width: W * 0.6 }).font("Helvetica");
  if (d.buyer.email) doc.text(d.buyer.email, { width: W * 0.6 });
  if (d.buyer.phone) doc.text(d.buyer.phone, { width: W * 0.6 });
  const billBottom = doc.y;
  doc.font("Helvetica-Bold").fontSize(9).fillColor(grey).text("EVENT", L + W * 0.62, y, { width: W * 0.38 });
  doc.fillColor("#000").font("Helvetica").fontSize(9.5)
    .text(d.event.title, L + W * 0.62, doc.y + 2, { width: W * 0.38 })
    .text(d.event.date, { width: W * 0.38 });
  if (d.event.venue) doc.text(d.event.venue, { width: W * 0.38 });
  y = Math.max(billBottom, doc.y) + 16;

  // Items table
  const cols = [
    { h: "#", w: 0.05, a: "left" as const },
    { h: "Description", w: 0.43, a: "left" as const },
    { h: "SAC", w: 0.1, a: "left" as const },
    { h: "Qty", w: 0.07, a: "right" as const },
    { h: "Rate", w: 0.15, a: "right" as const },
    { h: "Taxable value", w: 0.2, a: "right" as const },
  ];
  const row = (vals: string[], bold = false, fill?: string) => {
    const h = 20;
    if (fill) doc.rect(L, y, W, h).fill(fill).fillColor("#000");
    let x = L;
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(9);
    cols.forEach((c, i) => { doc.text(vals[i] ?? "", x + 4, y + 6, { width: c.w * W - 8, align: c.a, lineBreak: false, ellipsis: true }); x += c.w * W; });
    y += h;
  };
  row(cols.map((c) => c.h), true, "#eeeeee");
  row(["1", d.line.description, d.line.sac, String(d.line.qty), num(d.line.rate_paise), num(d.line.taxable_paise)]);
  doc.moveTo(L, y).lineTo(L + W, y).strokeColor("#ccc").stroke();
  y += 8;

  // Totals
  const tl = (label: string, val: string, bold = false) => {
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(bold ? 10.5 : 9.5);
    doc.text(label, L + W * 0.5, y, { width: W * 0.3, align: "right" });
    doc.text(val, L + W * 0.8, y, { width: W * 0.2 - 4, align: "right" });
    y += bold ? 18 : 15;
  };
  tl("Taxable value", num(d.line.taxable_paise));
  if (d.tax.total_gst_paise > 0) {
    if (d.tax.intra_state) {
      tl(`CGST @ ${d.tax.gst_percent / 2}%`, num(d.tax.cgst_paise));
      tl(`SGST @ ${d.tax.gst_percent / 2}%`, num(d.tax.sgst_paise));
    } else {
      tl(`IGST @ ${d.tax.gst_percent}%`, num(d.tax.igst_paise));
    }
  }
  doc.moveTo(L + W * 0.5, y).lineTo(L + W, y).strokeColor("#999").stroke();
  y += 5;
  tl("Total (Rs)", num(d.total_paise), true);
  doc.font("Helvetica").fontSize(9).fillColor(grey).text(`Amount in words: ${amountInWords(d.total_paise)}`, L, y + 2, { width: W });
  y = doc.y + 12;

  // Payment
  doc.fillColor("#000").font("Helvetica-Bold").fontSize(9).text("PAYMENT RECEIVED", L, y);
  doc.font("Helvetica").fontSize(9)
    .text(`${d.payment.mode}${d.payment.reference ? ` · Ref: ${d.payment.reference}` : ""} · ${new Date(d.payment.paid_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" })}`, L, doc.y + 2, { width: W });
  if (d.title === "Bill of Supply") doc.fillColor(grey).text("No GST is charged on this supply.", { width: W }).fillColor("#000");
  if (d.issuer.footer_note) doc.fillColor(grey).text(d.issuer.footer_note, L, doc.y + 6, { width: W }).fillColor("#000");

  // Signature
  y = Math.max(doc.y + 40, 620);
  doc.font("Helvetica").fontSize(9).text(`For ${d.issuer.legal_name}`, L + W * 0.55, y, { width: W * 0.45, align: "right" });
  doc.font("Helvetica-Bold").text(d.issuer.signatory_name, L + W * 0.55, y + 36, { width: W * 0.45, align: "right" });
  if (d.issuer.signatory_designation) doc.font("Helvetica").text(d.issuer.signatory_designation, { width: W * 0.45, align: "right" });
  doc.font("Helvetica").fontSize(8).fillColor(grey)
    .text("This is a computer-generated invoice and does not need a physical signature.", L, doc.page.height - 60, { width: W, align: "center" });

  doc.end();
}
