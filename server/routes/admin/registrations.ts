import { Router } from "express";
import { and, asc, desc, eq, ilike, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { db } from "../../../db/client.js";
import { eventRegistrations, events, users, committees, payments } from "../../../schema/index.js";
import type { AuthedRequest } from "../../middleware/requireUser.js";
import { cleanCollectReference, collectVenuePayment } from "../../lib/payAtVenue.js";
import { logAudit } from "../../lib/audit.js";
import { ApiError, handleApiError, need, trim } from "../../lib/apiError.js";
import { buildCsv, sendCsv } from "../../lib/csv.js";
import { sendReport } from "../../lib/reportsXlsx.js";
import { notTestUser } from "../../lib/testAccounts.js";
import { ensureEventOptionsTable } from "../../lib/eventOptions.js";
import { surnameFirstSql } from "../../lib/nameParts.js";
import { issueAndEmailInvoice } from "../../lib/invoices.js";

export const registrationsAdminRouter = Router();

const STATUSES = ["registered", "waitlisted", "cancelled", "attended", "no_show"] as const;

// Member / non-member columns. A member has a membership number (MRN) on
// member_profiles; mrn_in_directory=false means the MRN was typed by the
// member and wasn't found in the imported ICAI member list — admins check
// these and cancel the registration if the MRN is wrong.
const mrnSql = sql<string | null>`(SELECT mp.mrn FROM member_profiles mp WHERE mp.user_id = ${eventRegistrations.user_id} AND mp.deleted_at IS NULL LIMIT 1)`;
const memberTypeSql = sql<string>`CASE
  WHEN EXISTS (SELECT 1 FROM member_profiles mp WHERE mp.user_id = ${eventRegistrations.user_id} AND mp.deleted_at IS NULL) THEN 'member'
  WHEN ${users.primary_role} IN ('guest', 'employer', 'employee', 'non_member') THEN 'non_member'
  ELSE 'other' END`;
const MODES    = ["in_person", "online", "hybrid"] as const;

// ─── Payment status per attendee (event-day desk) ─────────────────────────
// Every seat links to the payment that covered it (event_registrations.payment_id);
// one payment can cover several seats in a group booking.
//   paid_online     — paid through the gateway / UPI and confirmed
//   venue_due       — "Pay at venue": amount still to collect at the desk
//   venue_collected — "Pay at venue": collected (mode in collected_mode)
//   verifying       — UPI reference submitted, awaiting the treasurer's check
//   refunded        — refunded (fully or partly)
//   free            — free event, nothing to pay
//   no_record       — paid event but no payment linked (e.g. added by an admin)
//   unpaid          — payment started but not completed
const PAYMENT_STATES = ["paid_online", "venue_due", "venue_collected", "verifying", "refunded", "free", "no_record", "unpaid"] as const;
const paymentStateSql = sql<string>`CASE
  WHEN ${payments.id} IS NULL THEN CASE WHEN COALESCE(${events.fee_paise}, 0) = 0 THEN 'free' ELSE 'no_record' END
  WHEN ${payments.provider} = 'pay_at_venue' AND ${payments.status} = 'pending' THEN 'venue_due'
  WHEN ${payments.provider} = 'pay_at_venue' AND ${payments.status} = 'success' THEN 'venue_collected'
  WHEN ${payments.status} = 'success' THEN 'paid_online'
  WHEN ${payments.status} = 'pending_verification' THEN 'verifying'
  WHEN ${payments.status} IN ('refunded', 'partially_refunded') THEN 'refunded'
  WHEN ${payments.amount_paise} = 0 THEN 'free'
  ELSE 'unpaid' END`;
// When the payment went through (same rule as the Tally ledger): SabPaisa →
// first time we heard it succeeded; venue / UPI → when it was collected or
// verified. NULL while unpaid, so unpaid rows sort after paid ones.
const paidAtSql = sql<Date | null>`CASE WHEN ${payments.status} IN ('success', 'refunded', 'partially_refunded') THEN COALESCE(
  CASE WHEN ${payments.provider} = 'sabpaisa'
       THEN LEAST(${payments.return_received_at}, ${payments.webhook_received_at}, ${payments.last_verified_at})
       ELSE ${payments.verified_at} END,
  ${payments.verified_at}, ${payments.created_at}) END`;
const bookingSeatsSql = sql<number>`(SELECT count(*)::int FROM event_registrations er2 WHERE er2.payment_id = ${payments.id} AND er2.deleted_at IS NULL)`;
// This attendee's share of the booking amount, in paise.
const seatAmountSql = sql<number>`CASE WHEN ${payments.id} IS NULL THEN 0 ELSE COALESCE(
  NULLIF(${payments.metadata} -> 'seat_prices' ->> (${eventRegistrations.user_id}::text), '')::numeric::int,
  NULLIF(${payments.metadata} ->> 'per_seat_paise', '')::numeric::int,
  ${payments.amount_paise} / GREATEST(1, ${bookingSeatsSql})
) END`;
// GST included in one seat's amount: the booking's GST (saved at payment)
// shared out by seat, else worked back from the event's GST rate.
const seatGstSql = sql<number>`CASE WHEN ${payments.id} IS NULL THEN 0
  WHEN NULLIF(${payments.metadata} ->> 'gst_paise', '') IS NOT NULL AND ${payments.amount_paise} > 0
    THEN round((${payments.metadata} ->> 'gst_paise')::numeric * (${seatAmountSql}) / ${payments.amount_paise})::int
  WHEN ${events.gst_applicable} AND ${events.gst_percent} > 0
    THEN ((${seatAmountSql}) - round((${seatAmountSql}) * 100.0 / (100 + ${events.gst_percent})))::int
  ELSE 0 END`;
// Event name with its date, e.g. "Seminar on GST (23 Dec 2026)".
const eventWithDate = (title: unknown, startsAt: unknown) => {
  const t = String(title ?? "");
  if (!startsAt) return t;
  const d = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric" })
    .format(new Date(startsAt as any));
  return t ? `${t} (${d})` : d;
};
// Names on this page: "Surname First Middle", no "CA" in front.
const userNameSql = surnameFirstSql(sql`${eventRegistrations.user_id}`);
const bookedByNameSql = surnameFirstSql(sql`${eventRegistrations.booked_by_user_id}`);
const collectedModeSql = sql<string | null>`(${payments.metadata} ->> 'collected_mode')`;
const collectedRefSql = sql<string | null>`upper(${payments.metadata} ->> 'collected_reference')`;
// Firm details from the member's profile (firm_name / firm_gstin are raw
// columns, see lib/memberFirm.ts). Falls back to firm details typed at
// sign-up that are still waiting for the profile. (Never the ICAI member
// list — only what the member entered.)
// Shown in CAPITALS everywhere (page and downloads), whatever case was typed.
const firmNameSql = sql<string | null>`upper(COALESCE(
  (SELECT NULLIF(btrim(mp.firm_name), '')
   FROM member_profiles mp WHERE mp.user_id = ${eventRegistrations.user_id} AND mp.deleted_at IS NULL LIMIT 1),
  (SELECT NULLIF(btrim(f.firm_name), '') FROM member_firm_pending f WHERE f.email = lower(${users.email}))))`;
const firmGstinSql = sql<string | null>`upper(COALESCE(
  (SELECT NULLIF(btrim(mp.firm_gstin), '') FROM member_profiles mp WHERE mp.user_id = ${eventRegistrations.user_id} AND mp.deleted_at IS NULL LIMIT 1),
  (SELECT NULLIF(btrim(f.firm_gstin), '') FROM member_firm_pending f WHERE f.email = lower(${users.email}))))`;
// Membership no. to show: the linked one, else the one typed at sign-up.
const mmbNoSql = sql<string | null>`COALESCE(${mrnSql}, NULLIF(btrim(${users.signup_mrn}), ''))`;
// Transaction id: SabPaisa's id for online payments; the UTR / receipt no.
// for payments collected at the venue or by UPI reference.
const txnIdSql = sql<string | null>`upper(COALESCE(NULLIF(${payments.sabpaisa_txn_id}, ''), NULLIF(${payments.metadata} ->> 'collected_reference', ''), NULLIF(${payments.upi_utr}, '')))`;
// Every detail column shared by the list and both downloads.
const detailFields = {
  mmb_no:          mmbNoSql,
  firm_name:       firmNameSql,
  firm_gstin:      firmGstinSql,
  txn_id:          txnIdSql,
  our_ref:         sql<string | null>`upper(${payments.client_txn_id})`,
  pay_mode:        sql<string | null>`upper(${payments.sabpaisa_payment_mode})`,
  bank_name:       sql<string | null>`upper(${payments.sabpaisa_bank_name})`,
  bank_txn_id:     sql<string | null>`upper(${payments.sabpaisa_bank_txn_id})`,
};
const COLLECT_MODE_LABEL: Record<string, string> = { cash: "Cash", upi: "UPI", bank: "Bank transfer", card: "Card", cheque: "Cheque" };
const modeLabel = (m: unknown) => (m ? COLLECT_MODE_LABEL[String(m)] ?? String(m).toUpperCase() : "");

// Shared filter builder — used by the list and CSV export endpoints so
// filters stay in sync. `event_ids` (comma-separated) is the multi-event
// variant used for combined exports; single `event_id` is kept for
// backwards compatibility.
function buildRegistrationFilters(query: Record<string, unknown>) {
  const q            = trim(query.q);
  const event_id     = trim(query.event_id);
  const event_ids    = trim(query.event_ids); // comma-separated UUIDs
  const user_id      = trim(query.user_id);
  const committee_id = trim(query.committee_id);
  const status       = trim(query.status);
  const mode         = trim(query.mode);
  const attended     = trim(query.attended);            // 'yes' | 'no'
  const fromDate     = trim(query.from);
  const toDate       = trim(query.to);
  const when         = trim(query.when);                // 'upcoming' | 'past'
  const member_type  = trim(query.member_type);         // 'member' | 'non_member' | 'mrn_unverified'
  const payment      = trim(query.payment);             // one of PAYMENT_STATES
  // When the registration was made (yyyy-mm-dd) — "Registrations (month)" tile.
  const regFrom      = trim(query.reg_from);
  const regTo        = trim(query.reg_to);

  // Seats held by test accounts (users.is_test) are left out.
  const conds: any[] = [isNull(eventRegistrations.deleted_at), notTestUser(eventRegistrations.user_id)];

  // Multi-event takes precedence over single event_id when both are
  // supplied — the multi-select picker on the frontend sends
  // `event_ids=uuid1,uuid2,uuid3`.
  if (event_ids) {
    const ids = event_ids.split(",").map((s) => s.trim()).filter(Boolean);
    if (ids.length > 0) conds.push(inArray(eventRegistrations.event_id, ids));
  } else if (event_id) {
    conds.push(eq(eventRegistrations.event_id, event_id));
  }

  if (user_id)  conds.push(eq(eventRegistrations.user_id, user_id));
  if (status && STATUSES.includes(status as any)) conds.push(eq(eventRegistrations.status, status as any));
  if (mode && MODES.includes(mode as any)) conds.push(eq(events.mode, mode as any));
  if (committee_id) conds.push(eq(events.committee_id, committee_id));
  if (q) conds.push(or(
    ilike(users.name,  `%${q}%`),
    sql`${userNameSql} ILIKE ${"%" + q + "%"}`,
    ilike(users.email, `%${q}%`),
    ilike(users.phone, `%${q}%`),
    ilike(events.title, `%${q}%`),
    sql`${mrnSql} ILIKE ${"%" + q + "%"}`,
  )!);
  if (payment && (PAYMENT_STATES as readonly string[]).includes(payment)) conds.push(sql`${paymentStateSql} = ${payment}`);
  if (attended === "yes") conds.push(sql`${eventRegistrations.attended_at} IS NOT NULL`);
  else if (attended === "no") conds.push(sql`${eventRegistrations.attended_at} IS NULL`);
  if (fromDate) conds.push(sql`${events.starts_at} >= ${fromDate}::timestamptz`);
  if (toDate)   conds.push(sql`${events.starts_at} <  (${toDate}::date + INTERVAL '1 day')`);
  if (when === "upcoming") conds.push(sql`${events.starts_at} >= now()`);
  else if (when === "past") conds.push(sql`${events.starts_at} <  now()`);
  const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
  if (isDate(regFrom)) conds.push(sql`${eventRegistrations.registered_at} >= ${regFrom}::timestamptz`);
  if (isDate(regTo))   conds.push(sql`${eventRegistrations.registered_at} <  (${regTo}::date + INTERVAL '1 day')`);
  if (member_type === "member" || member_type === "non_member") conds.push(sql`${memberTypeSql} = ${member_type}`);
  else if (member_type === "mrn_unverified") conds.push(sql`${memberTypeSql} = 'member' AND ${users.signup_mrn_in_directory} = false`);

  return conds;
}

// ─── GET /api/admin/registrations ────────────────────────────────────────
// Filters (all optional):
//   q            — attendee name / email / event title (ILIKE)
//   event_id     — exact event (single)
//   event_ids    — comma-separated UUIDs for multi-event filter
//   user_id      — exact user
//   committee_id — filter by the event's committee
//   status       — registration status
//   mode         — event mode (in_person / online / hybrid)
//   attended     — 'yes' → attended_at IS NOT NULL, 'no' → IS NULL
//   from / to    — event.starts_at date range (yyyy-mm-dd)
//   when         — 'upcoming' / 'past' shortcut on event.starts_at
// Sort:
//   sort  — registered_at | paid_at | attended_at | event_starts_at | user_name | event_title | status
//   dir   — asc | desc
registrationsAdminRouter.get("/", async (req, res, next) => {
  try {
    const sort         = trim(req.query.sort) || "registered_at";
    const dir          = trim(req.query.dir).toLowerCase() === "asc" ? "asc" : "desc";
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(200, Math.max(5, Number(req.query.pageSize) || 50));

    const conds = buildRegistrationFilters(req.query as any);

    const orderExpr = registrationOrder(sort, dir);

    const rows = await db
      .select({
        id: eventRegistrations.id,
        event_id: eventRegistrations.event_id,
        event_title: events.title,
        event_slug:  events.slug,
        event_starts_at: events.starts_at,
        event_venue: events.venue,
        event_mode:  events.mode,
        event_committee_id:   events.committee_id,
        event_committee_name: committees.name,
        user_id: eventRegistrations.user_id,
        user_name: userNameSql,
        user_email: users.email,
        member_type: memberTypeSql,
        mrn: mrnSql,
        mrn_in_directory: users.signup_mrn_in_directory,
        status: eventRegistrations.status,
        registered_at: eventRegistrations.registered_at,
        attended_at: eventRegistrations.attended_at,
        user_phone: users.phone,
        payment_id: eventRegistrations.payment_id,
        payment_state: paymentStateSql,
        paid_at: paidAtSql,
        seat_amount_paise: seatAmountSql,
        booking_amount_paise: payments.amount_paise,
        booking_seats: bookingSeatsSql,
        booked_by_name: bookedByNameSql,
        collected_mode: collectedModeSql,
        collected_ref: collectedRefSql,
        ...detailFields,
      })
      .from(eventRegistrations)
      .leftJoin(events, eq(events.id, eventRegistrations.event_id))
      .leftJoin(committees, eq(committees.id, events.committee_id))
      .leftJoin(users, eq(users.id, eventRegistrations.user_id))
      .leftJoin(payments, eq(payments.id, eventRegistrations.payment_id))
      .where(and(...conds))
      .orderBy(...orderExpr)
      .limit(pageSize)
      .offset((page - 1) * pageSize);

    const [{ total }] = await db
      .select({ total: sql<number>`count(*)::int`.as("total") })
      .from(eventRegistrations)
      .leftJoin(events, eq(events.id, eventRegistrations.event_id))
      .leftJoin(users, eq(users.id, eventRegistrations.user_id))
      .leftJoin(payments, eq(payments.id, eventRegistrations.payment_id))
      .where(and(...conds));

    res.json({ rows, total, page, pageSize });
  } catch (err) { handleApiError(err, res, next); }
});

// Whitelisted sort column → SQL. Unknown keys fall back to registration
// time so a URL tweak can't 500 the endpoint. Ties are broken by
// registration time (newest first) so paging is stable.
// Used by the list AND the Excel download, so the file matches the screen.
function registrationOrder(sort: string, dir: string) {
  const isAsc = dir === "asc";
  const by = (e: any) => (isAsc ? sql`${e} ASC NULLS LAST` : sql`${e} DESC NULLS LAST`);
  const tie = desc(eventRegistrations.registered_at);
  switch (sort) {
    case "event_starts_at": return [by(events.starts_at), tie];
    case "user_name":       return [by(sql`lower(${userNameSql})`), tie];
    case "event_title":     return [by(sql`lower(${events.title})`), tie];
    case "status":          return [by(eventRegistrations.status), tie];
    case "attended_at":     return [by(eventRegistrations.attended_at), tie];
    case "paid_at":         return [by(paidAtSql), tie];
    case "amount":          return [by(seatAmountSql), tie];
    case "payment":         return [by(paymentStateSql), tie];
    case "member_type":     return [by(memberTypeSql), tie];
    default:                return [by(eventRegistrations.registered_at)];
  }
}

// ─── GET /api/admin/registrations/_meta/events ────────────────────────────
// Lightweight event list for the multi-select event picker on this page.
// Ordered newest-event first, capped at 500 (the branch runs ~200/year).
// Returns id, title, starts_at, registered_count so the picker chip can
// render "Event title (Nov 12, 42 regs)".
registrationsAdminRouter.get("/_meta/events", async (_req, res, next) => {
  try {
    const rows = await db.select({
      id:               events.id,
      title:            events.title,
      starts_at:        events.starts_at,
      registered_count: events.registered_count,
      committee_name:   committees.name,
    })
      .from(events)
      .leftJoin(committees, eq(committees.id, events.committee_id))
      .where(isNull(events.deleted_at))
      .orderBy(desc(events.starts_at))
      .limit(500);
    res.json({ events: rows });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /api/admin/registrations/export.csv ─────────────────────────────
// Full-dataset CSV dump — honours the same filters as the list endpoint
// including `event_ids` for multi-event combined exports. NOT paginated:
// the admin explicitly asks for "everything matching these filters".
//
// Guard-rail: cap at 20,000 rows so a bad filter can't stream unbounded
// data. In practice the branch has < 5k registrations across all events.
registrationsAdminRouter.get("/export.csv", async (req, res, next) => {
  try {
    const conds = buildRegistrationFilters(req.query as any);

    const rows = await db
      .select({
        user_name:            userNameSql,
        user_email:           users.email,
        member_type:          memberTypeSql,
        mrn:                  mrnSql,
        mrn_in_directory:     users.signup_mrn_in_directory,
        event_title:          events.title,
        event_starts_at:      events.starts_at,
        event_committee_name: committees.name,
        event_venue:          events.venue,
        event_mode:           events.mode,
        status:               eventRegistrations.status,
        registered_at:        eventRegistrations.registered_at,
        attended_at:          eventRegistrations.attended_at,
        user_phone:           users.phone,
        payment_state:        paymentStateSql,
        paid_at:              paidAtSql,
        seat_amount_paise:    seatAmountSql,
        seat_gst_paise:       seatGstSql,
        booked_by_name:       bookedByNameSql,
        collected_mode:       collectedModeSql,
        collected_ref:        collectedRefSql,
        ...detailFields,
        booking_amount_paise: payments.amount_paise,
        booking_seats:        bookingSeatsSql,
      })
      .from(eventRegistrations)
      .leftJoin(events, eq(events.id, eventRegistrations.event_id))
      .leftJoin(committees, eq(committees.id, events.committee_id))
      .leftJoin(users, eq(users.id, eventRegistrations.user_id))
      .leftJoin(payments, eq(payments.id, eventRegistrations.payment_id))
      .where(and(...conds))
      .orderBy(desc(events.starts_at), desc(eventRegistrations.registered_at))
      .limit(20_000);

    const STATUS_LABEL: Record<string, string> = {
      registered: "Registered", waitlisted: "Waitlisted", attended: "Attended",
      no_show: "No-show", cancelled: "Cancelled",
    };
    const csv = buildCsv(
      ["Sr no", "Event", "Member name", "Mmb no", "Mobile no", "Regd date & time", "Payment status", "Payment mode", "Paid at",
       "GST no", "Firm name", "Registration amount (Rs)", "GST amount (Rs)", "Trnx id", "Email id",
       "Member / Non-member", "MRN check", "Committee", "Venue", "Mode", "Status", "Bank", "Bank ref no", "Our booking ref", "Collected via", "UTR / Ref",
       "Booking total (Rs)", "Seats in booking", "Booked by", "Checked in at"],
      rows.map((r, i) => ({ ...r, n: i + 1 })),
      (r) => [
        r.n,
        eventWithDate(r.event_title, r.event_starts_at),
        r.user_name,
        r.mmb_no ?? "",
        r.user_phone ?? "",
        r.registered_at,
        PAYMENT_LABEL[r.payment_state] ?? r.payment_state,
        r.pay_mode || modeLabel(r.collected_mode).toUpperCase(),
        r.paid_at ?? "",
        r.firm_gstin ?? "",
        r.firm_name ?? "",
        r.seat_amount_paise ? (Number(r.seat_amount_paise) / 100).toFixed(2) : "",
        r.seat_gst_paise ? (Number(r.seat_gst_paise) / 100).toFixed(2) : "",
        r.txn_id ?? "",
        r.user_email,
        r.member_type === "member" ? "Member" : r.member_type === "non_member" ? "Non-member" : "",
        r.member_type === "member" && r.mrn_in_directory === false ? "Not in ICAI list — please verify" : "",
        r.event_committee_name,
        r.event_venue,
        r.event_mode,
        STATUS_LABEL[String(r.status)] ?? r.status,
        r.bank_name ?? "",
        r.bank_txn_id ?? "",
        r.our_ref ?? "",
        modeLabel(r.collected_mode),
        r.collected_ref ?? "",
        r.booking_amount_paise ? (Number(r.booking_amount_paise) / 100).toFixed(2) : "",
        r.booking_seats ?? "",
        r.booked_by_name ?? "",
        r.attended_at ?? "",
      ],
    );

    sendCsv(res, "registrations", csv);
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /api/admin/registrations/export.xlsx ────────────────────────────
// The same list as an Excel file — same filters AND same sort order as the
// screen, with formatted dates, ₹ amounts and a totals row.
registrationsAdminRouter.get("/export.xlsx", async (req, res, next) => {
  try {
    const conds = buildRegistrationFilters(req.query as any);
    const sort = trim(req.query.sort) || "registered_at";
    const dir  = trim(req.query.dir).toLowerCase() === "asc" ? "asc" : "desc";

    const raw = await db
      .select({
        user_name:            userNameSql,
        user_email:           users.email,
        user_phone:           users.phone,
        member_type:          memberTypeSql,
        mrn:                  mrnSql,
        mrn_in_directory:     users.signup_mrn_in_directory,
        event_title:          events.title,
        event_starts_at:      events.starts_at,
        event_committee_name: committees.name,
        event_venue:          events.venue,
        event_mode:           events.mode,
        status:               eventRegistrations.status,
        payment_state:        paymentStateSql,
        paid_at:              paidAtSql,
        seat_amount_paise:    seatAmountSql,
        seat_gst_paise:       seatGstSql,
        collected_mode:       collectedModeSql,
        collected_ref:        collectedRefSql,
        booked_by_name:       bookedByNameSql,
        registered_at:        eventRegistrations.registered_at,
        attended_at:          eventRegistrations.attended_at,
        ...detailFields,
        booking_amount_paise: payments.amount_paise,
        booking_seats:        bookingSeatsSql,
      })
      .from(eventRegistrations)
      .leftJoin(events, eq(events.id, eventRegistrations.event_id))
      .leftJoin(committees, eq(committees.id, events.committee_id))
      .leftJoin(users, eq(users.id, eventRegistrations.user_id))
      .leftJoin(payments, eq(payments.id, eventRegistrations.payment_id))
      .where(and(...conds))
      .orderBy(...registrationOrder(sort, dir))
      .limit(20_000);

    const STATUS_LABEL: Record<string, string> = {
      registered: "Registered", waitlisted: "Waitlisted", attended: "Attended",
      no_show: "No-show", cancelled: "Cancelled",
    };
    const rows = raw.map((r, i) => ({
      n: i + 1,
      name: r.user_name ?? "",
      email: r.user_email ?? "",
      phone: r.user_phone ?? "",
      member: r.member_type === "member" ? "Member" : r.member_type === "non_member" ? "Non-member" : "",
      mrn: r.mrn ?? "",
      mrn_check: r.member_type === "member" && r.mrn_in_directory === false ? "Not in ICAI list — verify" : "",
      event: eventWithDate(r.event_title, r.event_starts_at),
      event_title: r.event_title ?? "",
      event_starts_at: r.event_starts_at,
      committee: r.event_committee_name ?? "",
      status: STATUS_LABEL[String(r.status)] ?? String(r.status ?? ""),
      payment: PAYMENT_LABEL[r.payment_state] ?? r.payment_state ?? "",
      paid_at: r.paid_at,
      amount: r.seat_amount_paise ? Number(r.seat_amount_paise) : null,
      gst_amount: r.seat_amount_paise ? Number(r.seat_gst_paise ?? 0) : null,
      collected_via: modeLabel(r.collected_mode),
      collected_ref: r.collected_ref ?? "",
      booked_by: r.booked_by_name ?? "",
      registered_at: r.registered_at,
      checked_in_at: r.attended_at,
      mmb_no: r.mmb_no ?? "",
      firm_name: r.firm_name ?? "",
      firm_gstin: r.firm_gstin ?? "",
      txn_id: r.txn_id ?? "",
      our_ref: r.our_ref ?? "",
      pay_mode: r.pay_mode || modeLabel(r.collected_mode).toUpperCase(),
      bank_name: r.bank_name ?? "",
      bank_txn_id: r.bank_txn_id ?? "",
      venue: r.event_venue ?? "",
      mode: r.event_mode ? String(r.event_mode).replace("_", " ") : "",
      booking_amount: r.booking_amount_paise ? Number(r.booking_amount_paise) : null,
      booking_seats: r.booking_seats ?? null,
    }));

    // Sub-title: which event(s) and filters this file covers.
    const titles = Array.from(new Set(rows.map((r) => r.event).filter(Boolean)));
    // One event: a title line on top with its name and date.
    const sheetTitle = titles.length === 1 ? titles[0] : undefined;
    const parts: string[] = [titles.length === 1 ? titles[0] : `${titles.length} events`];
    const statusQ = trim(req.query.status); const payQ = trim(req.query.payment); const q = trim(req.query.q);
    if (statusQ) parts.push(`Status: ${STATUS_LABEL[statusQ] ?? statusQ}`);
    if (payQ) parts.push(`Payment: ${PAYMENT_LABEL[payQ] ?? payQ}`);
    if (q) parts.push(`Search: "${q}"`);

    await sendReport(res, {
      plain: true,
      plainTitle: sheetTitle,
      filename: `registrations-${new Date().toISOString().slice(0, 10)}`,
      title: "Event registrations",
      subtitle: parts.join(" · "),
      sheetName: "Registrations",
      showTotals: true,
      columns: [
        // The branch's format first…
        { header: "Sr no", key: "n", kind: "number", width: 6, skipTotal: true },
        { header: "Event", key: "event", kind: "text", width: 48 },
        { header: "Member name", key: "name", kind: "text", width: 28 },
        { header: "Mmb no", key: "mmb_no", kind: "text", width: 10 },
        { header: "Mobile no", key: "phone", kind: "text", width: 14 },
        { header: "Regd date & time", key: "registered_at", kind: "datetime", width: 18 },
        { header: "Payment status", key: "payment", kind: "text", width: 20 },
        { header: "Payment mode", key: "pay_mode", kind: "text", width: 14 },
        { header: "Paid at", key: "paid_at", kind: "datetime", width: 18 },
        { header: "GST no", key: "firm_gstin", kind: "text", width: 18 },
        { header: "Firm name", key: "firm_name", kind: "text", width: 28 },
        { header: "Registration amount", key: "amount", kind: "currency", width: 14 },
        { header: "GST amount", key: "gst_amount", kind: "currency", width: 12 },
        { header: "Trnx id", key: "txn_id", kind: "text", width: 22 },
        { header: "Email id", key: "email", kind: "text", width: 30 },
        // …then every other detail.
        { header: "Member / Non-member", key: "member", kind: "text", width: 14 },
        { header: "MRN check", key: "mrn_check", kind: "text", width: 22 },
        { header: "Committee", key: "committee", kind: "text", width: 24 },
        { header: "Venue", key: "venue", kind: "text", width: 24 },
        { header: "Mode", key: "mode", kind: "text", width: 10 },
        { header: "Status", key: "status", kind: "text", width: 12 },
        { header: "Bank", key: "bank_name", kind: "text", width: 18 },
        { header: "Bank ref no", key: "bank_txn_id", kind: "text", width: 22 },
        { header: "Our booking ref", key: "our_ref", kind: "text", width: 22 },
        { header: "Collected via", key: "collected_via", kind: "text", width: 14 },
        { header: "UTR / Ref", key: "collected_ref", kind: "text", width: 22 },
        { header: "Booking total", key: "booking_amount", kind: "currency", width: 14, skipTotal: true },
        { header: "Seats in booking", key: "booking_seats", kind: "number", width: 8, skipTotal: true },
        { header: "Booked by", key: "booked_by", kind: "text", width: 22 },
        { header: "Checked in at", key: "checked_in_at", kind: "datetime", width: 18 },
      ],
      rows,
    });
  } catch (err) { handleApiError(err, res, next); }
});

const PAYMENT_LABEL: Record<string, string> = {
  paid_online: "Paid online", venue_due: "Pay at venue - due", venue_collected: "Collected at venue",
  verifying: "Verification pending", refunded: "Refunded", free: "Free", no_record: "No payment record", unpaid: "Not paid",
};

// One row per event: seats, who registered (members / students /
// non-members), attendance, fees, and money (online, at venue, still due,
// GST, refunds). Test accounts are left out. `where` adds extra conditions
// on the events table (alias e). Used by the events report (Excel) and the
// single-event summary on the Events page.
async function eventStats(where: SQL) {
  const rows = (await db.execute(sql`
    WITH regs AS (
      SELECT r.event_id, r.status, r.payment_id,
             p.provider, p.status AS pstatus, p.amount_paise AS pamount,
             CASE
               WHEN EXISTS (SELECT 1 FROM member_profiles mp WHERE mp.user_id = r.user_id AND mp.deleted_at IS NULL) THEN 'member'
               WHEN u.primary_role = 'student'
                 OR EXISTS (SELECT 1 FROM student_profiles sp WHERE sp.user_id = r.user_id AND sp.deleted_at IS NULL) THEN 'student'
               ELSE 'other' END AS cat
      FROM event_registrations r
      JOIN users u ON u.id = r.user_id
      LEFT JOIN payments p ON p.id = r.payment_id
      WHERE r.deleted_at IS NULL AND NOT COALESCE(u.is_test, false)
    ),
    rc AS (
      SELECT event_id,
        count(*) FILTER (WHERE status IN ('registered','attended','no_show'))                       AS booked,
        count(*) FILTER (WHERE status IN ('registered','attended','no_show') AND cat = 'member')     AS members,
        count(*) FILTER (WHERE status IN ('registered','attended','no_show') AND cat = 'student')    AS students,
        count(*) FILTER (WHERE status IN ('registered','attended','no_show') AND cat = 'other')      AS others,
        count(*) FILTER (WHERE status = 'attended')    AS attended,
        count(*) FILTER (WHERE status = 'no_show')     AS no_show,
        count(*) FILTER (WHERE status = 'waitlisted')  AS waitlisted,
        count(*) FILTER (WHERE status = 'cancelled')   AS cancelled,
        count(*) FILTER (WHERE status IN ('registered','attended','no_show') AND provider IS DISTINCT FROM 'pay_at_venue'
                           AND pstatus IN ('success','refunded','partially_refunded') AND pamount > 0)         AS seats_online,
        count(*) FILTER (WHERE status IN ('registered','attended','no_show') AND provider = 'pay_at_venue' AND pstatus = 'success') AS seats_venue_paid,
        count(*) FILTER (WHERE status IN ('registered','attended','no_show') AND provider = 'pay_at_venue' AND pstatus = 'pending') AS seats_venue_due,
        count(*) FILTER (WHERE status IN ('registered','attended','no_show') AND (payment_id IS NULL OR pamount = 0))          AS seats_free,
        count(*) FILTER (WHERE status IN ('registered','attended','no_show') AND pstatus = 'pending_verification')            AS seats_verifying
      FROM regs GROUP BY event_id
    ),
    pay AS (
      SELECT p.ref_id AS event_id, p.id, p.provider, p.status, p.amount_paise,
             COALESCE(NULLIF(p.metadata->>'gst_paise','')::numeric::bigint,
                      CASE WHEN e.gst_applicable AND e.gst_percent > 0
                           THEN p.amount_paise - round(p.amount_paise * 100.0 / (100 + e.gst_percent))
                           ELSE 0 END) AS gst_paise,
             COALESCE((SELECT sum(rf.amount_paise) FROM payment_refunds rf
                       WHERE rf.payment_id = p.id AND rf.status IN ('approved','processed')), 0) AS refunded_paise
      FROM payments p
      JOIN events e ON e.id = p.ref_id
      WHERE p.ref_type = 'event' AND p.purpose = 'event_registration'
        AND NOT EXISTS (SELECT 1 FROM users tu WHERE tu.id = p.payer_user_id AND tu.is_test)
    ),
    pm AS (
      SELECT event_id,
        count(*)          FILTER (WHERE provider <> 'pay_at_venue' AND status IN ('success','refunded','partially_refunded')) AS online_bookings,
        sum(amount_paise) FILTER (WHERE provider <> 'pay_at_venue' AND status IN ('success','refunded','partially_refunded')) AS online_paise,
        sum(amount_paise) FILTER (WHERE provider =  'pay_at_venue' AND status = 'success')  AS venue_paise,
        sum(amount_paise) FILTER (WHERE provider =  'pay_at_venue' AND status = 'pending')  AS due_paise,
        sum(gst_paise)    FILTER (WHERE status IN ('success','refunded','partially_refunded')) AS gst_paise,
        sum(refunded_paise) AS refunded_paise,
        count(*)          FILTER (WHERE provider <> 'pay_at_venue' AND status = 'failed') AS failed_attempts
      FROM pay GROUP BY event_id
    )
    SELECT e.id, e.title, e.starts_at, e.ends_at, e.status::text AS status, e.mode::text AS mode, e.venue,
           e.audience::text AS audience, c.name AS committee, e.cpe_hours::float AS cpe_hours, e.capacity,
           e.fee_paise, e.gst_applicable, e.gst_percent::float AS gst_percent,
           o.allow_non_members, o.pay_at_venue, o.non_member_fee_paise, o.member_capacity, o.non_member_capacity,
           COALESCE(rc.booked,0)::int AS booked, COALESCE(rc.members,0)::int AS members,
           COALESCE(rc.students,0)::int AS students, COALESCE(rc.others,0)::int AS others,
           COALESCE(rc.attended,0)::int AS attended, COALESCE(rc.no_show,0)::int AS no_show,
           COALESCE(rc.waitlisted,0)::int AS waitlisted, COALESCE(rc.cancelled,0)::int AS cancelled,
           COALESCE(rc.seats_online,0)::int AS seats_online, COALESCE(rc.seats_venue_paid,0)::int AS seats_venue_paid,
           COALESCE(rc.seats_venue_due,0)::int AS seats_venue_due, COALESCE(rc.seats_free,0)::int AS seats_free,
           COALESCE(rc.seats_verifying,0)::int AS seats_verifying,
           COALESCE(pm.online_bookings,0)::int AS online_bookings, COALESCE(pm.failed_attempts,0)::int AS failed_attempts,
           COALESCE(pm.online_paise,0)::bigint AS online_paise, COALESCE(pm.venue_paise,0)::bigint AS venue_paise,
           COALESCE(pm.due_paise,0)::bigint AS due_paise, COALESCE(pm.gst_paise,0)::bigint AS gst_paise,
           COALESCE(pm.refunded_paise,0)::bigint AS refunded_paise
    FROM events e
    LEFT JOIN committees c ON c.id = e.committee_id
    LEFT JOIN event_payment_options o ON o.event_id = e.id
    LEFT JOIN rc ON rc.event_id = e.id
    LEFT JOIN pm ON pm.event_id = e.id
    WHERE e.deleted_at IS NULL ${where}
    ORDER BY e.starts_at DESC`)) as unknown as Array<Record<string, any>>;

  const label = (m: string | null) => ({ in_person: "In person", online: "Online", hybrid: "Hybrid" } as Record<string, string>)[m ?? ""] ?? (m ?? "");
  const aud = (a: string | null) => ({ members: "Members", students: "Students", all: "Everyone" } as Record<string, string>)[a ?? ""] ?? (a ?? "");
  const st  = (s: string | null) => (s ? s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, " ") : "");

  const out = rows.map((r) => {
    const n = (v: unknown) => Number(v ?? 0);
    const gstPct = r.gst_applicable ? n(r.gst_percent) : 0;
    const withGst = (paise: number) => Math.round(paise * (1 + gstPct / 100));
    const nmFee = r.allow_non_members ? (r.non_member_fee_paise ?? r.fee_paise) : null;
    const collected = n(r.online_paise) + n(r.venue_paise);
    const gst = n(r.gst_paise);
    const capacity = r.capacity == null ? null : n(r.capacity);
    const booked = n(r.booked);
    return {
      title: r.title,
      starts_at: r.starts_at,
      status: st(r.status),
      committee: r.committee ?? "",
      mode: label(r.mode),
      venue: r.venue ?? "",
      audience: aud(r.audience),
      cpe_hours: n(r.cpe_hours),
      capacity,
      member_cap: r.member_capacity == null ? null : n(r.member_capacity),
      non_member_cap: r.non_member_capacity == null ? null : n(r.non_member_capacity),
      booked,
      seats_left: capacity == null ? null : Math.max(0, capacity - booked),
      fill: capacity ? booked / capacity : null,
      members: n(r.members),
      students: n(r.students),
      others: n(r.others),
      attended: n(r.attended),
      no_show: n(r.no_show),
      attendance: booked ? n(r.attended) / booked : null,
      waitlisted: n(r.waitlisted),
      cancelled: n(r.cancelled),
      fee_paise: n(r.fee_paise),
      gst_pct: r.gst_applicable ? `${gstPct}%` : "No GST",
      fee_with_gst: withGst(n(r.fee_paise)),
      nm_fee: nmFee == null ? null : n(nmFee),
      nm_fee_with_gst: nmFee == null ? null : withGst(n(nmFee)),
      non_members_allowed: r.allow_non_members ? "Yes" : "No",
      pay_at_venue: r.pay_at_venue ? "Yes" : "No",
      seats_online: n(r.seats_online),
      seats_venue_paid: n(r.seats_venue_paid),
      seats_venue_due: n(r.seats_venue_due),
      seats_verifying: n(r.seats_verifying),
      seats_free: n(r.seats_free),
      online_bookings: n(r.online_bookings),
      failed_attempts: n(r.failed_attempts),
      online_paise: n(r.online_paise),
      venue_paise: n(r.venue_paise),
      collected_paise: collected,
      taxable_paise: collected - gst,
      gst_paise: gst,
      cgst_paise: Math.round(gst / 2),
      sgst_paise: gst - Math.round(gst / 2),
      refunded_paise: n(r.refunded_paise),
      net_paise: collected - n(r.refunded_paise),
      due_paise: n(r.due_paise),
    };
  });
  return out;
}

// Every booking (payment) for one event: who booked, how many seats and of
// which kind, amount, taxable value and GST, payment status and reference.
// Paid, refunded, UPI-verifying and pay-at-venue bookings; abandoned or
// failed attempts are left out. Test accounts excluded.
async function eventBookings(eventId: string) {
  const rows = (await db.execute(sql`
    WITH seat AS (
      SELECT r.payment_id,
        count(*) FILTER (WHERE r.status IN ('registered','attended','no_show')) AS seats,
        count(*) FILTER (WHERE r.status IN ('registered','attended','no_show')
          AND EXISTS (SELECT 1 FROM member_profiles mp WHERE mp.user_id = r.user_id AND mp.deleted_at IS NULL)) AS members,
        count(*) FILTER (WHERE r.status IN ('registered','attended','no_show')
          AND NOT EXISTS (SELECT 1 FROM member_profiles mp WHERE mp.user_id = r.user_id AND mp.deleted_at IS NULL)
          AND (u.primary_role = 'student' OR EXISTS (SELECT 1 FROM student_profiles sp WHERE sp.user_id = r.user_id AND sp.deleted_at IS NULL))) AS students,
        count(*) FILTER (WHERE r.status = 'waitlisted') AS waitlisted,
        count(*) FILTER (WHERE r.status = 'cancelled') AS cancelled
      FROM event_registrations r JOIN users u ON u.id = r.user_id
      WHERE r.event_id = ${eventId}::uuid AND r.deleted_at IS NULL AND r.payment_id IS NOT NULL
      GROUP BY r.payment_id
    )
    SELECT p.id, p.provider, p.status::text AS status, p.amount_paise,
           p.sabpaisa_txn_id, p.client_txn_id, p.upi_utr, p.sabpaisa_payment_mode,
           p.metadata ->> 'collected_mode' AS collected_mode,
           p.metadata ->> 'collected_reference' AS collected_ref,
           p.created_at,
           CASE WHEN p.status IN ('success','refunded','partially_refunded') THEN COALESCE(
             CASE WHEN p.provider = 'sabpaisa' THEN LEAST(p.return_received_at, p.webhook_received_at, p.last_verified_at) ELSE p.verified_at END,
             p.verified_at, p.created_at) END AS paid_at,
           COALESCE(NULLIF(p.metadata->>'gst_paise','')::numeric::bigint,
                    CASE WHEN e.gst_applicable AND e.gst_percent > 0
                         THEN p.amount_paise - round(p.amount_paise * 100.0 / (100 + e.gst_percent))
                         ELSE 0 END) AS gst_paise,
           COALESCE((SELECT sum(rf.amount_paise) FROM payment_refunds rf
                     WHERE rf.payment_id = p.id AND rf.status IN ('approved','processed')), 0) AS refunded_paise,
           ${surnameFirstSql(sql`p.payer_user_id`)} AS booker,
           bu.email AS booker_email, bu.phone AS booker_phone,
           COALESCE(seat.seats, 0)::int AS seats, COALESCE(seat.members, 0)::int AS members,
           COALESCE(seat.students, 0)::int AS students,
           COALESCE(seat.waitlisted, 0)::int AS waitlisted, COALESCE(seat.cancelled, 0)::int AS cancelled
    FROM payments p
    JOIN events e ON e.id = p.ref_id
    LEFT JOIN users bu ON bu.id = p.payer_user_id
    LEFT JOIN seat ON seat.payment_id = p.id
    WHERE p.ref_type = 'event' AND p.purpose = 'event_registration' AND p.ref_id = ${eventId}::uuid
      AND NOT COALESCE(bu.is_test, false)
      AND (p.status IN ('success','refunded','partially_refunded','pending_verification')
           OR (p.provider = 'pay_at_venue' AND p.status = 'pending'))
    ORDER BY paid_at DESC NULLS LAST, p.created_at DESC`)) as unknown as Array<Record<string, any>>;

  const STATE: Record<string, string> = {
    success: "Paid", refunded: "Refunded", partially_refunded: "Partly refunded",
    pending_verification: "UPI verification pending", pending: "Due at venue",
  };
  return rows.map((r, i) => {
    const n = (v: unknown) => Number(v ?? 0);
    const amount = n(r.amount_paise);
    const paid = ["success", "refunded", "partially_refunded"].includes(r.status);
    const gst = paid ? n(r.gst_paise) : 0;
    const venue = r.provider === "pay_at_venue";
    const via = venue
      ? (r.status === "success" ? `At venue · ${modeLabel(r.collected_mode) || "—"}` : "At venue")
      : (r.sabpaisa_payment_mode ? `Online · ${r.sabpaisa_payment_mode}` : "Online");
    const seats = n(r.seats);
    return {
      n: i + 1,
      id: String(r.id),
      booker: String(r.booker ?? ""),
      booker_email: String(r.booker_email ?? ""),
      booker_phone: String(r.booker_phone ?? ""),
      seats,
      members: n(r.members),
      students: n(r.students),
      non_members: Math.max(0, seats - n(r.members) - n(r.students)),
      waitlisted: n(r.waitlisted),
      cancelled: n(r.cancelled),
      state: STATE[venue && r.status === "pending" ? "pending" : r.status] ?? r.status,
      via,
      amount_paise: amount,
      taxable_paise: paid ? amount - gst : 0,
      gst_paise: gst,
      cgst_paise: Math.round(gst / 2),
      sgst_paise: gst - Math.round(gst / 2),
      refunded_paise: n(r.refunded_paise),
      due_paise: venue && r.status === "pending" ? amount : 0,
      txn_id: String(r.sabpaisa_txn_id || r.collected_ref || r.upi_utr || ""),
      our_ref: String(r.client_txn_id ?? ""),
      paid_at: r.paid_at ? new Date(r.paid_at) : null,
      booked_at: r.created_at ? new Date(r.created_at) : null,
    };
  });
}

// ─── GET /api/admin/registrations/event-summary?event_id= ─────────────────
// Whole-event summary for the Events page: the same numbers as the events
// report (seats, members / students / non-members, fees, collections, GST,
// refunds, dues) plus every booking with its own GST split.
registrationsAdminRouter.get("/event-summary", async (req, res, next) => {
  try {
    await ensureEventOptionsTable();
    const eventId = need(trim(req.query.event_id), "Event ID");
    if (!/^[0-9a-f-]{36}$/i.test(eventId)) throw new ApiError(400, "Invalid event");
    const [stats] = await eventStats(sql`AND e.id = ${eventId}::uuid`);
    if (!stats) throw new ApiError(404, "Event not found");
    res.json({ event: stats, bookings: await eventBookings(eventId) });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /api/admin/registrations/event-summary.xlsx?event_id= ────────────
registrationsAdminRouter.get("/event-summary.xlsx", async (req, res, next) => {
  try {
    await ensureEventOptionsTable();
    const eventId = need(trim(req.query.event_id), "Event ID");
    if (!/^[0-9a-f-]{36}$/i.test(eventId)) throw new ApiError(400, "Invalid event");
    const [e] = await eventStats(sql`AND e.id = ${eventId}::uuid`);
    if (!e) throw new ApiError(404, "Event not found");
    const rows = await eventBookings(eventId);
    const rs = (p: number) => `Rs ${(p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
    const subtitle = [
      `Seats ${e.booked}${e.capacity != null ? ` of ${e.capacity}` : ""}`,
      `Members ${e.members} · Non-members ${e.others} · Students ${e.students}`,
      `Attended ${e.attended} · Waitlisted ${e.waitlisted} · Cancelled ${e.cancelled}`,
      `Collected ${rs(e.collected_paise)} (taxable ${rs(e.taxable_paise)} + GST ${rs(e.gst_paise)})`,
      `Refunded ${rs(e.refunded_paise)} · Due at venue ${rs(e.due_paise)}`,
    ].join("  |  ");
    await sendReport(res, {
      plain: true,
      filename: `event-summary-${String(e.title).replace(/[^A-Za-z0-9]+/g, "-").slice(0, 40)}`,
      title: `${e.title} — bookings & GST`,
      subtitle,
      sheetName: "Bookings",
      showTotals: true,
      columns: [
        { header: "Sr no", key: "n", kind: "number", width: 6, skipTotal: true },
        { header: "Booked by", key: "booker", kind: "text", width: 28 },
        { header: "Email", key: "booker_email", kind: "text", width: 28 },
        { header: "Mobile", key: "booker_phone", kind: "text", width: 13 },
        { header: "Seats", key: "seats", kind: "number", width: 7 },
        { header: "Members", key: "members", kind: "number", width: 9 },
        { header: "Non-members", key: "non_members", kind: "number", width: 11 },
        { header: "Students", key: "students", kind: "number", width: 9 },
        { header: "Payment status", key: "state", kind: "text", width: 18 },
        { header: "Paid via", key: "via", kind: "text", width: 16 },
        { header: "Amount (incl GST)", key: "amount_paise", kind: "currency" },
        { header: "Taxable value", key: "taxable_paise", kind: "currency" },
        { header: "GST", key: "gst_paise", kind: "currency" },
        { header: "CGST", key: "cgst_paise", kind: "currency" },
        { header: "SGST", key: "sgst_paise", kind: "currency" },
        { header: "Refunded", key: "refunded_paise", kind: "currency" },
        { header: "Due at venue", key: "due_paise", kind: "currency" },
        { header: "Trnx id", key: "txn_id", kind: "text", width: 22 },
        { header: "Our booking ref", key: "our_ref", kind: "text", width: 22 },
        { header: "Paid at", key: "paid_at", kind: "datetime" },
        { header: "Booked at", key: "booked_at", kind: "datetime" },
      ],
      rows,
    });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /api/admin/registrations/events-report.xlsx?from=&to= ───────────
// One row per event: seats, who registered (members / students / others),
// attendance, fees, and money (online, at venue, still due, GST, refunds).
// Test accounts are left out. from/to filter on the event start date.
registrationsAdminRouter.get("/events-report.xlsx", async (req, res, next) => {
  try {
    await ensureEventOptionsTable();
    const from = trim(req.query.from);
    const to   = trim(req.query.to);
    const fromSql = from ? sql`AND e.starts_at >= ${new Date(from).toISOString()}::timestamptz` : sql``;
    const toSql   = to   ? sql`AND e.starts_at < ${new Date(new Date(to).getTime() + 86_400_000).toISOString()}::timestamptz` : sql``;

    const out = await eventStats(sql`${fromSql} ${toSql}`);

    const sub = [from && `From ${from}`, to && `to ${to}`].filter(Boolean).join(" ") || "All events";
    await sendReport(res, {
      plain: true,
      filename: `events-report-${new Date().toISOString().slice(0, 10)}`,
      title: "Events report — registrations, attendance & collections",
      subtitle: `${sub} · test accounts excluded · amounts include GST unless marked "taxable"`,
      sheetName: "Events",
      showTotals: true,
      columns: [
        { header: "Event",                 key: "title",            kind: "text", width: 44 },
        { header: "Date & time",           key: "starts_at",        kind: "datetime" },
        { header: "Status",                key: "status",           kind: "text", width: 12 },
        { header: "Committee",             key: "committee",        kind: "text", width: 30 },
        { header: "Mode",                  key: "mode",             kind: "text", width: 11 },
        { header: "Venue",                 key: "venue",            kind: "text", width: 26 },
        { header: "Open to",               key: "audience",         kind: "text", width: 11 },
        { header: "CPE hrs",               key: "cpe_hours",        kind: "number", width: 9, skipTotal: true },
        { header: "Capacity",              key: "capacity",         kind: "number", width: 10 },
        { header: "Member seat limit",     key: "member_cap",       kind: "number", width: 11 },
        { header: "Non-member seat limit", key: "non_member_cap",   kind: "number", width: 12 },
        { header: "Seats booked",          key: "booked",           kind: "number", width: 11 },
        { header: "Seats left",            key: "seats_left",       kind: "number", width: 10 },
        { header: "Fill %",                key: "fill",             kind: "percent", width: 9 },
        { header: "Members",               key: "members",          kind: "number", width: 10 },
        { header: "Students",              key: "students",         kind: "number", width: 10 },
        { header: "Non-members",           key: "others",           kind: "number", width: 12 },
        { header: "Attended",              key: "attended",         kind: "number", width: 10 },
        { header: "No-show",               key: "no_show",          kind: "number", width: 9 },
        { header: "Attendance %",          key: "attendance",       kind: "percent", width: 12 },
        { header: "Waitlisted",            key: "waitlisted",       kind: "number", width: 10 },
        { header: "Cancelled",             key: "cancelled",        kind: "number", width: 10 },
        { header: "Member fee (excl GST)", key: "fee_paise",        kind: "currency", skipTotal: true },
        { header: "GST rate",              key: "gst_pct",          kind: "text", width: 9 },
        { header: "Member fee (incl GST)", key: "fee_with_gst",     kind: "currency", skipTotal: true },
        { header: "Non-members allowed",   key: "non_members_allowed", kind: "text", width: 11 },
        { header: "Non-member fee (excl GST)", key: "nm_fee",       kind: "currency", skipTotal: true },
        { header: "Non-member fee (incl GST)", key: "nm_fee_with_gst", kind: "currency", skipTotal: true },
        { header: "Pay at venue allowed",  key: "pay_at_venue",     kind: "text", width: 11 },
        { header: "Seats paid online",     key: "seats_online",     kind: "number", width: 11 },
        { header: "Seats paid at venue",   key: "seats_venue_paid", kind: "number", width: 11 },
        { header: "Seats venue due",       key: "seats_venue_due",  kind: "number", width: 11 },
        { header: "Seats UPI verifying",   key: "seats_verifying",  kind: "number", width: 11 },
        { header: "Free seats",            key: "seats_free",       kind: "number", width: 9 },
        { header: "Online bookings",       key: "online_bookings",  kind: "number", width: 11 },
        { header: "Failed payment attempts", key: "failed_attempts", kind: "number", width: 12 },
        { header: "Collected online",      key: "online_paise",     kind: "currency" },
        { header: "Collected at venue",    key: "venue_paise",      kind: "currency" },
        { header: "Total collected",       key: "collected_paise",  kind: "currency" },
        { header: "Taxable value",         key: "taxable_paise",    kind: "currency" },
        { header: "GST",                   key: "gst_paise",        kind: "currency" },
        { header: "CGST (9%)",             key: "cgst_paise",       kind: "currency" },
        { header: "SGST (9%)",             key: "sgst_paise",       kind: "currency" },
        { header: "Refunded",              key: "refunded_paise",   kind: "currency" },
        { header: "Net collected",         key: "net_paise",        kind: "currency" },
        { header: "Still due at venue",    key: "due_paise",        kind: "currency" },
      ],
      rows: out,
    });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /api/admin/registrations/_summary?event_id= ─────────────────────
// Event-day numbers for the desk: registered / attended, and money —
// paid online, still due at the venue, collected at the venue (cash / UPI).
registrationsAdminRouter.get("/_summary", async (req, res, next) => {
  try {
    const eventId = need(trim(req.query.event_id), "Event ID");
    const rows = await db.select({
      status: eventRegistrations.status,
      state: paymentStateSql,
      mode: collectedModeSql,
      n: sql<number>`count(*)::int`,
      paise: sql<number>`COALESCE(sum(${seatAmountSql}), 0)::bigint`,
    })
      .from(eventRegistrations)
      .leftJoin(events, eq(events.id, eventRegistrations.event_id))
      .leftJoin(payments, eq(payments.id, eventRegistrations.payment_id))
      .where(and(
        eq(eventRegistrations.event_id, eventId),
        isNull(eventRegistrations.deleted_at),
        notTestUser(eventRegistrations.user_id),
      ))
      .groupBy(eventRegistrations.status, sql`2`, sql`3`);

    const out = {
      registered: 0, attended: 0, waitlisted: 0, cancelled: 0, no_show: 0,
      payment: Object.fromEntries(PAYMENT_STATES.map((k) => [k, { count: 0, paise: 0 }])) as Record<string, { count: number; paise: number }>,
      collected_by_mode: {} as Record<string, { count: number; paise: number }>,
    };
    for (const r of rows) {
      const n = Number(r.n), p = Number(r.paise);
      if (r.status === "registered" || r.status === "attended") out.registered += n;
      if (r.status === "attended") out.attended += n;
      if (r.status === "waitlisted") out.waitlisted += n;
      if (r.status === "cancelled") out.cancelled += n;
      if (r.status === "no_show") out.no_show += n;
      if (r.status !== "registered" && r.status !== "attended") continue; // money views cover confirmed seats only
      const bucket = out.payment[r.state] ?? (out.payment[r.state] = { count: 0, paise: 0 });
      bucket.count += n; bucket.paise += p;
      if (r.state === "venue_collected") {
        const m = r.mode || "other";
        const mb = out.collected_by_mode[m] ?? (out.collected_by_mode[m] = { count: 0, paise: 0 });
        mb.count += n; mb.paise += p;
      }
    }
    res.json(out);
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/registrations/:id/collect ───────────────────────────
// Desk staff record a "Pay at venue" amount as received. Body: { mode: 'cash' | 'upi' }.
// Covers every seat of that booking (one payment). Needs Edit on Registrations
// in Access control. Logged in the audit trail.
registrationsAdminRouter.post("/:id/collect", async (req: AuthedRequest, res, next) => {
  try {
    const id = trim(req.params.id);
    const mode = trim(req.body?.mode).toLowerCase();
    if (!["cash", "upi", "bank"].includes(mode)) throw new ApiError(400, "Choose how it was paid: Cash, UPI or Bank transfer.");
    const reference = cleanCollectReference(req.body?.reference);
    const [reg] = await db.select({ id: eventRegistrations.id, payment_id: eventRegistrations.payment_id, event_id: eventRegistrations.event_id })
      .from(eventRegistrations).where(and(eq(eventRegistrations.id, id), isNull(eventRegistrations.deleted_at))).limit(1);
    if (!reg) throw new ApiError(404, "Registration not found");
    if (!reg.payment_id) throw new ApiError(400, "This seat has no payment to collect.");
    const payment = await collectVenuePayment(reg.payment_id, mode, reference, req.user!.id);
    const seats = await db.select({ id: eventRegistrations.id }).from(eventRegistrations)
      .where(and(eq(eventRegistrations.payment_id, reg.payment_id), isNull(eventRegistrations.deleted_at)));
    await logAudit({
      entity_type: "payment", entity_id: payment.id, action: "venue_collected",
      actor: { user_id: req.user!.id, ip: req.ip },
      after: { mode, reference, amount_paise: payment.amount_paise, seats: seats.length, event_id: reg.event_id },
      note: `Collected Rs ${(payment.amount_paise / 100).toFixed(2)} at venue by ${modeLabel(mode)}${reference ? ` ref ${reference}` : ""} (${seats.length} seat${seats.length === 1 ? "" : "s"})`,
    });
    // GST invoice for the amount collected at the venue (emailed to the payer).
    void issueAndEmailInvoice(payment.id);
    res.json({ ok: true, amount_paise: payment.amount_paise, seats: seats.length, mode, reference });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/registrations ────────────────────────────────────────
// Admin manually enrolls a user. Wrapped in a transaction so the registered_count
// stays consistent with the registration row (the schema has a CHECK constraint).
registrationsAdminRouter.post("/", async (req, res, next) => {
  try {
    const event_id = need(trim(req.body.event_id), "Event ID");
    const user_id = need(trim(req.body.user_id), "User ID");
    const status = STATUSES.includes(req.body.status) ? req.body.status : "registered";

    const row = await db.transaction(async (tx) => {
      const [event] = await tx.select().from(events).where(and(eq(events.id, event_id), isNull(events.deleted_at))).limit(1);
      if (!event) throw new ApiError(404, "Event not found");
      if (event.capacity !== null && event.registered_count >= event.capacity && status === "registered") {
        throw new ApiError(400, "Event is at capacity. Use status='waitlisted' instead.");
      }

      const [existing] = await tx
        .select()
        .from(eventRegistrations)
        .where(and(
          eq(eventRegistrations.event_id, event_id),
          eq(eventRegistrations.user_id, user_id),
          isNull(eventRegistrations.deleted_at),
        ))
        .limit(1);
      if (existing) throw new ApiError(409, "User is already registered for this event");

      const [inserted] = await tx.insert(eventRegistrations).values({
        event_id, user_id, status,
      }).returning();

      if (status === "registered" || status === "attended") {
        await tx.update(events).set({
          registered_count: sql`${events.registered_count} + 1`,
          updated_at: new Date(),
        }).where(eq(events.id, event_id));
      }

      return inserted;
    });

    res.status(201).json(row);
  } catch (err) { handleApiError(err, res, next); }
});

// â”€â”€â”€ PATCH /api/admin/registrations/:id â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
registrationsAdminRouter.patch("/:id", async (req, res, next) => {
  try {
    const id = req.params.id;
    if (!STATUSES.includes(req.body.status)) throw new ApiError(400, "Invalid status");
    const newStatus = req.body.status as typeof STATUSES[number];

    const row = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(eventRegistrations)
        .where(and(eq(eventRegistrations.id, id), isNull(eventRegistrations.deleted_at)))
        .limit(1);
      if (!existing) throw new ApiError(404, "Registration not found");
      if (existing.status === newStatus) return existing;

      const wasCounted = existing.status === "registered" || existing.status === "attended";
      const willBeCounted = newStatus === "registered" || newStatus === "attended";
      const delta = (willBeCounted ? 1 : 0) - (wasCounted ? 1 : 0);

      const patch: Record<string, any> = { status: newStatus };
      if (newStatus === "attended" && !existing.attended_at) patch.attended_at = new Date();

      const [updated] = await tx.update(eventRegistrations).set(patch).where(eq(eventRegistrations.id, id)).returning();

      if (delta !== 0) {
        await tx.update(events).set({
          registered_count: sql`greatest(0, ${events.registered_count} + ${delta})`,
          updated_at: new Date(),
        }).where(eq(events.id, existing.event_id));
      }
      return updated;
    });

    res.json(row);
  } catch (err) { handleApiError(err, res, next); }
});

// â”€â”€â”€ POST /api/admin/registrations/bulk-attended â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Body: { ids: string[] } â€” mark a batch of registrations as attended.
registrationsAdminRouter.post("/bulk-attended", async (req, res, next) => {
  try {
    const ids: string[] = Array.isArray(req.body.ids) ? req.body.ids.filter((s: any) => typeof s === "string") : [];
    if (ids.length === 0) throw new ApiError(400, "No registration IDs provided");

    const updated = await db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(eventRegistrations)
        .where(and(isNull(eventRegistrations.deleted_at)));
      const targets = rows.filter((r) => ids.includes(r.id) && r.status !== "attended" && r.status !== "cancelled" && r.status !== "no_show");

      // Tally count adjustments per event_id (only "registered" â†’ "attended" doesn't change count).
      const now = new Date();
      let count = 0;
      for (const r of targets) {
        const patch: Record<string, any> = { status: "attended" as const, attended_at: now };
        await tx.update(eventRegistrations).set(patch).where(eq(eventRegistrations.id, r.id));
        // both "registered" and "attended" count toward registered_count, so no delta needed
        // for the common case (registered â†’ attended). If status was "waitlisted",
        // moving to attended means +1.
        if (r.status === "waitlisted") {
          await tx.update(events).set({
            registered_count: sql`${events.registered_count} + 1`,
            updated_at: now,
          }).where(eq(events.id, r.event_id));
        }
        count++;
      }
      return count;
    });

    res.json({ ok: true, updated });
  } catch (err) { handleApiError(err, res, next); }
});
