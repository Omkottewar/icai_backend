// Reading room — shared helpers.
//
// Flow (redesign, Dec 2026):
//   1. A CA student pays a one-time refundable deposit ONLINE (SabPaisa).
//      The payment callback marks the deposit verified — no admin check.
//   2. With a verified deposit the student books a monthly pass (current
//      month any time, next month from the 25th, India time). Any free seat.
//   3. At the door the gate guard looks the student up and marks entry for
//      the day (reading_room_attendance). Guards hold the
//      `reading_room_guard` role and use /reading-room/gate.
//   4. Admin can mark a deposit refunded (money goes back outside the
//      portal) — future bookings are cancelled.
//
// Tables/role/settings this needs beyond migrations 0090/0091 are created on
// first use here (also migration 0112).

import { sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { sendEmail } from "./email.js";

// ─── India time ────────────────────────────────────────────────────────────
// The server runs in UTC; months, the 25th rule and "today" at the gate must
// follow Nagpur's calendar or bookings flip a day early/late around midnight.
export function istParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const year = get("year"); const month = get("month"); const day = get("day");
  const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { year, month, day, date };
}

export function istCurrentMonth(now = new Date()) {
  const { year, month } = istParts(now);
  return { year, month };
}

export function istNextMonth(now = new Date()) {
  const { year, month } = istParts(now);
  return month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };
}

// 00:00 IST on the 25th of the current IST month, as an ISO timestamp.
export function istNextMonthOpensAt(now = new Date()) {
  const { year, month } = istParts(now);
  return new Date(Date.UTC(year, month - 1, 25, 0, 0, 0) - (5.5 * 60 * 60 * 1000)).toISOString();
}

export const MONTH_FULL = ["January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"];

// ─── One-time setup ────────────────────────────────────────────────────────
let ready: Promise<void> | null = null;
export function ensureReadingRoomExtras(): Promise<void> {
  ready ??= db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS "reading_room_attendance" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
      "booking_id" uuid REFERENCES "reading_room_bookings"("id") ON DELETE SET NULL,
      "room_id" uuid REFERENCES "reading_rooms"("id") ON DELETE SET NULL,
      "visit_date" date NOT NULL,
      "entered_at" timestamptz NOT NULL DEFAULT now(),
      "marked_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
      "without_pass" boolean NOT NULL DEFAULT false,
      "note" text
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "reading_room_attendance_user_day_uq"
      ON "reading_room_attendance" ("user_id", "visit_date");
    CREATE INDEX IF NOT EXISTS "reading_room_attendance_day_idx"
      ON "reading_room_attendance" ("visit_date", "entered_at" DESC);
    INSERT INTO "roles" ("code", "name", "scope", "singleton_per_scope", "description")
      VALUES ('reading_room_guard', 'Reading room gate staff', 'global', false,
              'Marks student entry at the reading room gate (/reading-room/gate).')
      ON CONFLICT ("code") DO NOTHING;
    ALTER TABLE "reading_room_deposits" ADD COLUMN IF NOT EXISTS "payment_id" uuid;
  `)).then(() => undefined).catch((e) => { ready = null; throw e; });
  return ready;
}

// ─── Settings ──────────────────────────────────────────────────────────────
// reading_room_live          '1' = students see the booking page (else "coming soon")
// reading_room_open          '1' = new bookings allowed
// reading_room_deposit_paise deposit amount in paise (₹500 = 50000)
export async function loadReadingRoomSettings() {
  const rows = (await db.execute(sql`
    SELECT key, value FROM site_settings
    WHERE key IN ('reading_room_live', 'reading_room_open', 'reading_room_deposit_paise')`)) as unknown as Array<{ key: string; value: string }>;
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return {
    live: (map.get("reading_room_live") ?? "0") === "1",
    open: (map.get("reading_room_open") ?? "1") !== "0",
    depositPaise: Number.parseInt(map.get("reading_room_deposit_paise") || "50000", 10) || 50000,
  };
}

export async function saveReadingRoomSetting(key: string, value: string, userId: string | null) {
  await db.execute(sql`
    INSERT INTO site_settings (key, value, updated_by, updated_at)
    VALUES (${key}, ${value}, ${userId}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`);
}

// ─── Emails ────────────────────────────────────────────────────────────────
// Sent directly (not via notification templates) so no template rows are
// needed. Failures are logged, never thrown — an email must not undo a
// payment or booking.
const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN")}`;

async function mail(to: string | null | undefined, subject: string, lines: string[]) {
  if (!to) return;
  const body = lines.join("\n");
  const html = lines.map((l) => (l ? `<p>${l.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!))}</p>` : "")).join("");
  try { await sendEmail({ to, subject, body, html }); }
  catch (e) { console.warn("[reading-room] email failed", e); } // eslint-disable-line no-console
}

export function emailDepositPaid(u: { name?: string | null; email?: string | null }, amountPaise: number) {
  return mail(u.email, "Reading room deposit received — ICAI Nagpur Branch", [
    `Dear ${u.name || "Student"},`,
    `We have received your refundable reading room deposit of ${rupees(amountPaise)}.`,
    "You can now book a monthly pass at https://nagpur.icai.org/reading-room",
    "The deposit is refunded when you stop using the reading room — ask at the branch office.",
    "ICAI Nagpur Branch",
  ]);
}

export function emailBooked(u: { name?: string | null; email?: string | null }, roomName: string, year: number, month: number) {
  return mail(u.email, `Reading room pass for ${MONTH_FULL[month - 1]} ${year} confirmed`, [
    `Dear ${u.name || "Student"},`,
    `Your reading room pass for ${MONTH_FULL[month - 1]} ${year} (${roomName}) is confirmed.`,
    "Give your name or registration number at the gate each day — the guard will mark your entry.",
    "ICAI Nagpur Branch",
  ]);
}

export function emailCancelled(u: { name?: string | null; email?: string | null }, roomName: string, year: number, month: number) {
  return mail(u.email, `Reading room pass for ${MONTH_FULL[month - 1]} ${year} cancelled`, [
    `Dear ${u.name || "Student"},`,
    `Your reading room pass for ${MONTH_FULL[month - 1]} ${year} (${roomName}) has been cancelled and the seat released.`,
    "ICAI Nagpur Branch",
  ]);
}

export function emailRefunded(u: { name?: string | null; email?: string | null }, amountPaise: number, note: string | null) {
  return mail(u.email, "Reading room deposit refunded — ICAI Nagpur Branch", [
    `Dear ${u.name || "Student"},`,
    `Your reading room deposit of ${rupees(amountPaise)} has been marked as refunded.${note ? ` Note: ${note}` : ""}`,
    "Any upcoming reading room passes have been cancelled.",
    "ICAI Nagpur Branch",
  ]);
}
