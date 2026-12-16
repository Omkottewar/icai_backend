// Accounting view of payments, for the accountant entering receipts in Tally.
//
//   • Receipt numbers — every successful payment gets one, numbered per
//     financial year and series, e.g. NGP/EVT/2026-27/0001. Assigned in
//     order of the date the money was received. Kept in payment_receipts
//     (created on first use), so a number never changes once given.
//   • GST split — taxable value + CGST/SGST (9% + 9%), or IGST (18%) when
//     the payer gave a GSTIN from outside Maharashtra (state code 27).
//   • Narration — a ready-to-paste voucher narration.
//
// Test accounts and the admin SabPaisa test launcher are left out.
import { sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { ensureMemberFirmColumns } from "./memberFirm.js";

const HOME_STATE = "27"; // Maharashtra
const STATE_NAMES: Record<string, string> = {
  "01": "Jammu & Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh", "05": "Uttarakhand",
  "06": "Haryana", "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh", "10": "Bihar", "11": "Sikkim",
  "12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur", "15": "Mizoram", "16": "Tripura", "17": "Meghalaya",
  "18": "Assam", "19": "West Bengal", "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh",
  "24": "Gujarat", "26": "Dadra & Nagar Haveli and Daman & Diu", "27": "Maharashtra", "29": "Karnataka", "30": "Goa",
  "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry", "35": "Andaman & Nicobar Islands",
  "36": "Telangana", "37": "Andhra Pradesh", "38": "Ladakh",
};

const SERIES: Record<string, string> = {
  event_registration: "EVT", cabf_donation: "CABF", room_booking: "RR", job_posting: "JOB",
  assignment_posting: "JOB", firm_registration: "FIRM", cop_renewal: "COP", consultation: "CON", other: "OTH",
};
export const PURPOSE_LABEL: Record<string, string> = {
  event_registration: "Event registration", cabf_donation: "CABF contribution", room_booking: "Reading room",
  job_posting: "Job posting", assignment_posting: "Assignment posting", firm_registration: "Firm registration",
  cop_renewal: "COP renewal", consultation: "Consultation", other: "Other",
};
const COLLECT_LABEL: Record<string, string> = { cash: "Cash", upi: "UPI", bank: "Bank transfer", card: "Card", cheque: "Cheque" };

const PAID = `('success','refunded','partially_refunded')`;
// When the money was actually received.
const PAID_AT = `COALESCE(
  CASE WHEN p.provider = 'sabpaisa'
       THEN LEAST(p.return_received_at, p.webhook_received_at, p.last_verified_at)
       ELSE p.verified_at END,
  p.verified_at, p.created_at)`;
const ELIGIBLE = `p.status IN ${PAID} AND p.amount_paise > 0 AND p.deleted_at IS NULL
  AND p.ref_type IS DISTINCT FROM 'admin_test'
  AND NOT EXISTS (SELECT 1 FROM users tu WHERE tu.id = p.payer_user_id AND tu.is_test)`;

let ready: Promise<void> | null = null;
function ensureTable(): Promise<void> {
  ready ??= db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS payment_receipts (
      payment_id  uuid PRIMARY KEY REFERENCES payments(id) ON DELETE CASCADE,
      series      text NOT NULL,
      fy          text NOT NULL,
      seq         integer NOT NULL,
      receipt_no  text NOT NULL UNIQUE,
      paid_at     timestamptz NOT NULL,
      created_at  timestamptz NOT NULL DEFAULT now(),
      UNIQUE (series, fy, seq)
    )`)).then(() => undefined).catch((e) => { ready = null; throw e; });
  return ready;
}

/** Indian financial year of a date (in IST), e.g. "2026-27". */
export function financialYear(d: Date): string {
  const ist = new Date(d.getTime() + 330 * 60_000);
  const y = ist.getUTCFullYear();
  const start = ist.getUTCMonth() >= 3 ? y : y - 1; // April onwards
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

/** Give a receipt number to every successful payment that doesn't have one yet. */
export async function ensureReceiptNumbers(): Promise<void> {
  await ensureTable();
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('payment_receipts'))`);
    const todo = (await tx.execute(sql.raw(`
      SELECT p.id, p.purpose::text AS purpose, ${PAID_AT} AS paid_at
      FROM payments p
      WHERE ${ELIGIBLE} AND NOT EXISTS (SELECT 1 FROM payment_receipts r WHERE r.payment_id = p.id)
      ORDER BY ${PAID_AT}, p.created_at
      LIMIT 5000`))) as unknown as Array<{ id: string; purpose: string; paid_at: Date | string }>;
    if (todo.length === 0) return;
    const next = new Map<string, number>();
    for (const t of todo) {
      const paidAt = new Date(t.paid_at);
      const series = SERIES[t.purpose] ?? "OTH";
      const fy = financialYear(paidAt);
      const key = `${series}|${fy}`;
      if (!next.has(key)) {
        const [m] = (await tx.execute(sql`SELECT COALESCE(max(seq), 0)::int AS m FROM payment_receipts WHERE series = ${series} AND fy = ${fy}`)) as unknown as Array<{ m: number }>;
        next.set(key, Number(m?.m ?? 0) + 1);
      }
      const seq = next.get(key)!;
      next.set(key, seq + 1);
      const receiptNo = `NGP/${series}/${fy}/${String(seq).padStart(4, "0")}`;
      await tx.execute(sql`
        INSERT INTO payment_receipts (payment_id, series, fy, seq, receipt_no, paid_at)
        VALUES (${t.id}::uuid, ${series}, ${fy}, ${seq}, ${receiptNo}, ${paidAt.toISOString()}::timestamptz)
        ON CONFLICT (payment_id) DO NOTHING`);
    }
  });
}

export interface LedgerInfo {
  receipt_no: string | null;
  paid_at: string | null;
  purpose_label: string;
  payer_name: string | null;
  payer_email: string | null;
  payer_phone: string | null;
  mrn: string | null;
  firm_name: string | null;
  gstin: string | null;
  place_of_supply: string;
  event_title: string | null;
  event_date: string | null;
  committee: string | null;
  seats: number;
  attendees: string[];
  gst_rate: number;
  taxable_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  total_paise: number;
  refunded_paise: number;
  received_in: string;     // e.g. "SabPaisa (online)", "Cash at venue"
  mode: string | null;     // e.g. "BHIM UPI QR", "Cash"
  bank_name: string | null;
  gateway_txn_id: string | null;
  bank_ref: string | null; // bank txn id / UTR / collected reference
  our_txn_id: string | null;
  narration: string;
}

const istDate = (d: Date | string | null) => d
  ? new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric" }).format(new Date(d))
  : null;

/** Accounting details for these payments (any status). */
export async function ledgerFor(paymentIds: string[]): Promise<Map<string, LedgerInfo>> {
  const out = new Map<string, LedgerInfo>();
  if (paymentIds.length === 0) return out;
  await Promise.all([ensureTable(), ensureMemberFirmColumns().catch(() => undefined)]);
  const ids = sql.join(paymentIds.map((id) => sql`${id}::uuid`), sql`, `);
  const rows = (await db.execute(sql`
    SELECT p.id, p.purpose::text AS purpose, p.provider, p.status::text AS status, p.amount_paise, p.metadata,
           p.sabpaisa_txn_id, p.sabpaisa_bank_txn_id, p.sabpaisa_payment_mode, p.sabpaisa_bank_name,
           p.razorpay_payment_id, p.upi_utr, p.client_txn_id, p.ref_type, p.ref_id,
           ${sql.raw(PAID_AT)} AS paid_at,
           r.receipt_no,
           u.name AS payer_name, u.email AS payer_email, u.phone AS payer_phone,
           COALESCE(mp.mrn, u.signup_mrn) AS mrn, mp.firm_name, mp.firm_gstin,
           e.title AS event_title, e.starts_at AS event_starts, e.gst_applicable, e.gst_percent::float AS gst_percent,
           c.name AS committee,
           (SELECT count(*)::int FROM event_registrations er WHERE er.payment_id = p.id AND er.deleted_at IS NULL) AS seats,
           (SELECT array_agg(au.name ORDER BY er.registered_at) FROM event_registrations er JOIN users au ON au.id = er.user_id
              WHERE er.payment_id = p.id AND er.deleted_at IS NULL) AS attendees,
           COALESCE((SELECT sum(rf.amount_paise) FROM payment_refunds rf
                     WHERE rf.payment_id = p.id AND rf.status IN ('approved','processed')), 0)::int AS refunded_paise
    FROM payments p
    LEFT JOIN payment_receipts r ON r.payment_id = p.id
    LEFT JOIN users u ON u.id = p.payer_user_id
    LEFT JOIN member_profiles mp ON mp.user_id = p.payer_user_id AND mp.deleted_at IS NULL
    LEFT JOIN events e ON e.id = COALESCE(
      CASE WHEN p.ref_type = 'event' THEN p.ref_id END,
      (SELECT er.event_id FROM event_registrations er WHERE er.payment_id = p.id LIMIT 1))
    LEFT JOIN committees c ON c.id = e.committee_id
    WHERE p.id IN (${ids})`)) as unknown as Array<Record<string, any>>;

  for (const p of rows) {
    const meta = (p.metadata ?? {}) as Record<string, any>;
    const total = Number(p.amount_paise ?? 0);

    // GST: what was recorded at booking, else worked back from the event's rate.
    const rate = p.event_title != null ? (p.gst_applicable ? Number(p.gst_percent ?? 18) : 0) : Number(meta.gst_percent ?? 0);
    let gst = meta.gst_paise != null && meta.base_paise != null && Number(meta.base_paise) + Number(meta.gst_paise) === total
      ? Number(meta.gst_paise)
      : rate > 0 ? total - Math.round((total * 100) / (100 + rate)) : 0;
    if (!Number.isFinite(gst) || gst < 0) gst = 0;
    const taxable = total - gst;

    const gstin = (p.firm_gstin as string | null) || null;
    const state = gstin && /^\d{2}/.test(gstin) ? gstin.slice(0, 2) : HOME_STATE;
    const inter = state !== HOME_STATE;
    const cgst = inter ? 0 : Math.round(gst / 2);
    const sgst = inter ? 0 : gst - cgst;
    const igst = inter ? gst : 0;

    // How the money came in.
    let receivedIn = "Online";
    let mode: string | null = null;
    let bankRef: string | null = null;
    if (p.provider === "pay_at_venue") {
      const m = String(meta.collected_mode ?? "");
      mode = COLLECT_LABEL[m] ?? (m ? m.toUpperCase() : null);
      receivedIn = m === "cash" ? "Cash at venue" : m === "bank" ? "Bank transfer (at venue)" : m ? `${mode} at venue` : "Pay at venue";
      bankRef = (meta.collected_reference as string) || null;
    } else if (p.provider === "sabpaisa") {
      receivedIn = "SabPaisa (online)";
      mode = p.sabpaisa_payment_mode || null;
      bankRef = p.sabpaisa_bank_txn_id || null;
    } else if (p.upi_utr) {
      receivedIn = "UPI to branch account";
      mode = "UPI";
      bankRef = p.upi_utr;
    } else if (p.razorpay_payment_id) {
      receivedIn = "Razorpay (online)";
    }
    const gatewayTxn = p.sabpaisa_txn_id || p.razorpay_payment_id || null;

    const attendees: string[] = Array.isArray(p.attendees) ? p.attendees.filter(Boolean) : [];
    const seats = Number(p.seats ?? 0) || Number(meta.seat_count ?? 0) || 0;
    const purposeLabel = PURPOSE_LABEL[p.purpose] ?? p.purpose;
    const eventDate = istDate(p.event_starts);

    const who = [p.payer_name || meta.payer_name || "—", p.mrn ? `(MRN ${p.mrn})` : null].filter(Boolean).join(" ");
    const forWhat = p.event_title
      ? `for ${p.event_title}${eventDate ? ` on ${eventDate}` : ""}${seats ? ` – ${seats} seat${seats === 1 ? "" : "s"}` : ""}${attendees.length > 1 ? ` (${attendees.join(", ")})` : ""}`
      : `towards ${purposeLabel.toLowerCase()}`;
    const refs = [mode, gatewayTxn ? `Txn ${gatewayTxn}` : null, bankRef ? `Ref ${bankRef}` : null].filter(Boolean).join(", ");
    const gstPart = gst > 0
      ? (inter ? ` (Taxable ₹${(taxable / 100).toFixed(2)} + IGST ₹${(igst / 100).toFixed(2)})`
               : ` (Taxable ₹${(taxable / 100).toFixed(2)} + CGST ₹${(cgst / 100).toFixed(2)} + SGST ₹${(sgst / 100).toFixed(2)})`)
      : "";
    const narration = `Being ${p.event_title ? "registration fee" : purposeLabel.toLowerCase()} ₹${(total / 100).toFixed(2)}${gstPart} received from ${who} ${forWhat}`
      + `${gstin ? `, GSTIN ${gstin}` : ""}. ${receivedIn}${refs ? ` – ${refs}` : ""}${p.receipt_no ? `. Receipt ${p.receipt_no}` : ""}.`;

    out.set(p.id, {
      receipt_no: p.receipt_no ?? null,
      paid_at: p.status && ["success", "refunded", "partially_refunded"].includes(p.status) && p.paid_at ? new Date(p.paid_at).toISOString() : null,
      purpose_label: purposeLabel,
      payer_name: p.payer_name ?? meta.payer_name ?? null,
      payer_email: p.payer_email ?? meta.payer_email ?? null,
      payer_phone: p.payer_phone || meta.payer_phone || null,
      mrn: p.mrn ?? null,
      firm_name: p.firm_name ?? null,
      gstin,
      place_of_supply: `${STATE_NAMES[state] ?? "State"} (${state})`,
      event_title: p.event_title ?? null,
      event_date: eventDate,
      committee: p.committee ?? null,
      seats,
      attendees,
      gst_rate: rate,
      taxable_paise: taxable,
      cgst_paise: cgst,
      sgst_paise: sgst,
      igst_paise: igst,
      total_paise: total,
      refunded_paise: Number(p.refunded_paise ?? 0),
      received_in: receivedIn,
      mode,
      bank_name: p.sabpaisa_bank_name || null,
      gateway_txn_id: gatewayTxn,
      bank_ref: bankRef,
      our_txn_id: p.client_txn_id || null,
      narration,
    });
  }
  return out;
}

/** Ids of received payments (with receipt numbers) between two dates, oldest first. */
export async function receivedPaymentIds(from: Date, to: Date): Promise<string[]> {
  await ensureReceiptNumbers();
  const rows = (await db.execute(sql`
    SELECT r.payment_id FROM payment_receipts r
    JOIN payments p ON p.id = r.payment_id
    WHERE r.paid_at >= ${from.toISOString()}::timestamptz AND r.paid_at < ${to.toISOString()}::timestamptz AND p.deleted_at IS NULL
    ORDER BY r.paid_at, r.receipt_no`)) as unknown as Array<{ payment_id: string }>;
  return rows.map((r) => r.payment_id);
}
