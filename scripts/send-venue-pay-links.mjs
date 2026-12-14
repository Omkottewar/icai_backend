// Personal "Pay now" links for everyone who chose "Pay at venue" for an
// event and hasn't paid yet. Each link opens /pay/venue?t=... — their own
// booking and amount, paid online without logging in.
//
// Usage (on the server, from /app):
//   node scripts/send-venue-pay-links.mjs <event-slug>          ← list + links (nothing sent)
//   node scripts/send-venue-pay-links.mjs <event-slug> --csv    ← same, as CSV
//   node scripts/send-venue-pay-links.mjs <event-slug> --send   ← email each person their link
//
// Testing safely:
//   --preview-to you@example.com   send ONE person's email (the first in the
//                                  list, or --only's) to you instead. Not
//                                  recorded; nobody else is emailed.
//   --only member@example.com      work on just that person's booking.
//
// Needs DATABASE_URL, JWT_SECRET, APP_URL and RESEND_API_KEY / BREVO_API_KEY
// (the server's own settings). A person already emailed for this booking is
// skipped on --send (add --resend to email them again).

import "dotenv/config";
import { createHash } from "node:crypto";
import jwt from "jsonwebtoken";
import postgres from "postgres";

const args = process.argv.slice(2);
const flagValues = new Set(["--preview-to", "--only"].filter((f) => args.includes(f)).map((f) => args[args.indexOf(f) + 1]).filter(Boolean));
const slug = args.find((a) => !a.startsWith("--") && !flagValues.has(a));
const SEND = args.includes("--send");
const RESEND_AGAIN = args.includes("--resend");
const CSV = args.includes("--csv");
const argVal = (flag) => { const i = args.indexOf(flag); return i >= 0 ? (args[i + 1] || "").trim() : ""; };
const PREVIEW_TO = argVal("--preview-to");
const ONLY = argVal("--only").toLowerCase();
if (!slug) { console.error("Usage: node scripts/send-venue-pay-links.mjs <event-slug> [--csv | --send]"); process.exit(1); }

const url = process.env.DATABASE_URL ?? process.env.SUPABASE_URL;
const base = process.env.JWT_SECRET;
if (!url) { console.error("DATABASE_URL missing"); process.exit(1); }
if (!base || base.length < 32) { console.error("JWT_SECRET missing — links must be signed with the server's secret"); process.exit(1); }
if ((SEND || PREVIEW_TO) && !process.env.RESEND_API_KEY && !process.env.BREVO_API_KEY) { console.error("RESEND_API_KEY / BREVO_API_KEY missing"); process.exit(1); }
const APP_URL = (process.env.APP_URL || "https://nagpur.icai.org").replace(/\/$/, "");
const FROM = process.env.EMAIL_FROM || "ICAI Nagpur <no-reply@icainagpur.in>";

// Must match server/lib/venuePayLink.ts
const secret = createHash("sha256").update(`${base}:venue-pay-link`).digest("hex");
const linkFor = (paymentId) =>
  `${APP_URL}/pay/venue?t=${jwt.sign({ typ: "venuepay" }, secret, { subject: paymentId, expiresIn: 10 * 24 * 60 * 60 })}`;

const rupees = (p) => "₹" + (Number(p) / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 });
const when = (d) => new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "numeric", minute: "2-digit" });
const esc = (s) => String(s ?? "").replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));

function parseFrom(from) {
  const m = from.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  return m ? { name: m[1].replace(/^"|"$/g, ""), email: m[2] } : { email: from.trim() };
}

function buildEmail(r, ev, link) {
  const name = r.name || "Member";
  const amt = rupees(r.amount_paise);
  const subject = `Complete your ${amt} payment — ${ev.title.slice(0, 60)}${ev.title.length > 60 ? "…" : ""}`;
  const text =
    `Dear ${name},\n\n` +
    `You registered for ${ev.title} on ${when(ev.starts_at)}${ev.venue ? ` at ${ev.venue}` : ""}.\n\n` +
    `Your online payment didn't go through, and you chose "Pay at venue". Your seat is booked, but ${amt} is still pending${r.seats > 1 ? ` for ${r.seats} seats` : ""}.\n\n` +
    `Pay online now — no login needed:\n${link}\n\n` +
    `On a laptop or computer you'll get a UPI QR code to scan with your phone. On a phone, please pay by card (UPI isn't working on phones right now).\n\n` +
    `Can't pay online? You can still pay ${amt} at the registration desk by cash or UPI. Please arrive 15 minutes early.\n\n` +
    `Regards,\nICAI Nagpur Branch (WIRC)`;
  const html =
    `<p>Dear ${esc(name)},</p>` +
    `<p>You registered for <strong>${esc(ev.title)}</strong> on <strong>${esc(when(ev.starts_at))}</strong>${ev.venue ? ` at ${esc(ev.venue)}` : ""}.</p>` +
    `<p>Your online payment didn't go through, and you chose <strong>"Pay at venue"</strong>. Your seat is booked, but <strong>${amt}</strong> is still pending${r.seats > 1 ? ` for ${r.seats} seats` : ""}.</p>` +
    `<p><a href="${link}" style="display:inline-block;padding:12px 22px;background:#1e3a8a;color:#fff;border-radius:6px;text-decoration:none;font-weight:700">Pay ${amt} now</a><br>` +
    `<span style="font-size:12px;color:#64748b">No login needed — this link is only for your booking.</span></p>` +
    `<p><strong>On a laptop or computer:</strong> you'll get a UPI QR code to scan with your phone.<br>` +
    `<strong>On a phone:</strong> please pay by card (UPI isn't working on phones right now).</p>` +
    `<p>Can't pay online? You can still pay ${amt} at the registration desk by cash or UPI. Please arrive 15 minutes early.</p>` +
    `<p>Regards,<br>ICAI Nagpur Branch (WIRC)</p>`;
  return { subject, text, html };
}

async function send(to, m) {
  if (process.env.RESEND_API_KEY) {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ from: FROM, to, subject: m.subject, text: m.text, html: m.html }),
    });
    if (r.ok) return;
    const j = await r.json().catch(() => ({}));
    if (!process.env.BREVO_API_KEY) throw new Error(`resend: ${j?.message || `HTTP ${r.status}`}`);
    console.warn(`  resend failed (${j?.message || r.status}) — trying Brevo`);
  }
  const r = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": process.env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ sender: parseFrom(FROM), to: [{ email: to }], subject: m.subject, textContent: m.text, htmlContent: m.html }),
  });
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(`brevo: ${j?.message || `HTTP ${r.status}`}`); }
}

const sql = postgres(url, { max: 2, prepare: false, onnotice: () => {} });
try {
  const [ev] = await sql`SELECT id, title, starts_at, venue FROM events WHERE slug = ${slug} AND deleted_at IS NULL`;
  if (!ev) { console.error(`No event with slug '${slug}'`); process.exit(1); }

  await sql`
    CREATE TABLE IF NOT EXISTS venue_pay_reminders (
      payment_id uuid PRIMARY KEY, email text NOT NULL, status text NOT NULL,
      error text, sent_at timestamptz NOT NULL DEFAULT now()
    )`;

  // Pending pay-at-venue bookings for this event with at least one active seat.
  const rows = await sql`
    SELECT p.id AS payment_id, p.amount_paise, p.metadata, u.name, u.email, u.phone,
           (SELECT count(*)::int FROM event_registrations r
             WHERE r.payment_id = p.id AND r.deleted_at IS NULL
               AND r.status IN ('registered','waitlisted','attended')) AS seats,
           vr.status AS reminder_status
    FROM payments p
    JOIN users u ON u.id = p.payer_user_id
    LEFT JOIN venue_pay_reminders vr ON vr.payment_id = p.id
    WHERE p.provider = 'pay_at_venue' AND p.status = 'pending' AND p.ref_id = ${ev.id}
      AND COALESCE(u.is_test, false) = false
    ORDER BY u.name`;
  const due = rows.filter((r) => r.seats > 0 && (!ONLY || r.email.toLowerCase() === ONLY)).map((r) => {
    // Charge only active seats (same rule as the server).
    const meta = r.metadata ?? {};
    const booked = Number(meta.seat_count) || r.seats;
    let amount = r.amount_paise;
    if (r.seats < booked) {
      const per = Number(meta.per_seat_paise) || Math.round(r.amount_paise / Math.max(1, booked));
      amount = per * r.seats;
    }
    return { ...r, amount_paise: amount, link: linkFor(r.payment_id) };
  });

  console.error(`${ev.title}\n${when(ev.starts_at)} · ${due.length} unpaid pay-at-venue booking(s)\n`);
  if (ONLY && due.length === 0) { console.error(`No unpaid pay-at-venue booking for ${ONLY} on this event.`); process.exit(1); }

  if (PREVIEW_TO) {
    const r = due[0];
    if (!r) { console.error("Nobody to preview."); process.exit(1); }
    const m = buildEmail(r, ev, r.link);
    await send(PREVIEW_TO, { ...m, subject: `[PREVIEW for ${r.email}] ${m.subject}` });
    console.log(`Preview of ${r.name} <${r.email}>'s email sent to ${PREVIEW_TO}.\nIts link is that member's real link — open it to check, but don't press Pay.`);
    process.exit(0);
  }

  if (CSV) {
    console.log("Name,Email,Mobile,Seats,Amount,Pay link");
    for (const r of due) console.log([r.name, r.email, r.phone ?? "", r.seats, r.amount_paise / 100, r.link].map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(","));
  } else if (!SEND) {
    for (const r of due) console.log(`${r.name} <${r.email}> · ${rupees(r.amount_paise)}\n  ${r.link}\n`);
    console.error("Nothing sent. Add --send to email each person their link.");
  }

  if (SEND) {
    let sent = 0, failed = 0, skipped = 0;
    for (const r of due) {
      if (r.reminder_status === "sent" && !RESEND_AGAIN) { skipped++; console.log(`SKIP  ${r.email} — already emailed`); continue; }
      let status = "sent", error = null;
      try { await send(r.email, buildEmail(r, ev, r.link)); }
      catch (e) { status = "failed"; error = e instanceof Error ? e.message : String(e); }
      await sql`
        INSERT INTO venue_pay_reminders (payment_id, email, status, error) VALUES (${r.payment_id}, ${r.email}, ${status}, ${error})
        ON CONFLICT (payment_id) DO UPDATE SET status = EXCLUDED.status, error = EXCLUDED.error, sent_at = now()`;
      if (status === "sent") { sent++; console.log(`SENT  ${r.email}`); } else { failed++; console.log(`FAIL  ${r.email} — ${error}`); }
      await new Promise((res) => setTimeout(res, 700));
    }
    console.log(`\nDone: ${sent} sent, ${failed} failed, ${skipped} skipped.`);
  }
} finally {
  await sql.end({ timeout: 5 });
}
