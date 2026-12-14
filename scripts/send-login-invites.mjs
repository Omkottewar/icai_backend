// Send the one-time "Create your login" email to a chosen list of people.
// Same email as the "Send 'Create your login' email" button on
// Admin → Users & roles, but only to the emails listed below.
//
// Usage (from the backend folder):
//   node scripts/send-login-invites.mjs          ← dry run: shows who would get it
//   node scripts/send-login-invites.mjs --send   ← actually sends
//
// Needs DATABASE_URL and RESEND_API_KEY (or BREVO_API_KEY), plus APP_URL and
// EMAIL_FROM if set — the same settings the server uses.
//
// Skips anyone who already has a login, isn't found, or was already sent
// this email. Every send is recorded in login_invites, so the admin button
// later skips these people too (nobody gets it twice).

import "dotenv/config";
import postgres from "postgres";

const EMAILS = `
abhisheksm.4u@gmail.com, aniketnabira@gmail.com, anjalidivecha@yahoo.co.in, ca.anubajaj@gmail.com,
ca.namanchhajed@gmail.com, ca.rohitnhargunani1051@gmail.com, ca.shwetatelang@gmail.com,
caanirudhaagrawal@gmail.com, caketanmunot@gmail.com, caneha.c.dewani@gmail.com, canikhilkochar@gmail.com,
casardamukund@gmail.com, cskhanorkar@yahoo.com, deepakagrawal1947@gmail.com, deshpandeabhishek94@gmail.com,
dtghoshca@gmail.com, hardikchordia@gmail.com, harshalkhedulkar@gmail.com, hetaljsampat@gmail.com,
mohanbalbudhe000@gmail.com, neeraj.gangwani@yahoo.com, nehajain9370@yahoo.com, parthmandavia0079@gmail.com,
r.d.wandhare@gmail.com, rahul_tapdia@yahoo.co.in, rasekarniraj@gmail.com, rathisaurabh5999@gmail.com,
sameerdivecha@yahoo.com, shanubose.sb@gmail.com, shroffaks@gmail.com, shvmrwl11@gmail.com,
siddharthmunot95@gmail.com, sjagwanica@gmail.com, sthool55@gmail.com, vaibhavghoradkar@rediffmail.com,
vinaychapekar74@gmail.com
`.split(/[\s,]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);

const SEND = process.argv.includes("--send");
const url = process.env.DATABASE_URL ?? process.env.SUPABASE_URL;
if (!url) { console.error("DATABASE_URL missing"); process.exit(1); }
if (SEND && !process.env.RESEND_API_KEY && !process.env.BREVO_API_KEY) {
  console.error("RESEND_API_KEY / BREVO_API_KEY missing — can't send."); process.exit(1);
}
const APP_URL = (process.env.APP_URL || "https://nagpur.icai.org").replace(/\/$/, "");
const FROM = process.env.EMAIL_FROM || "ICAI Nagpur <no-reply@icainagpur.in>";

const sql = postgres(url, { max: 2, prepare: false, onnotice: () => {} });

function parseFrom(from) {
  const m = from.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  return m ? { name: m[1].replace(/^"|"$/g, ""), email: m[2] } : { email: from.trim() };
}

function buildEmail(u) {
  const qs = new URLSearchParams({ email: u.email });
  if (u.mrn) qs.set("mrn", u.mrn);
  const signupUrl = `${APP_URL}/signup?${qs.toString()}`;
  const name = (u.name || "Member").replace(/[<>&]/g, "");
  const intro = "Your account on the ICAI Nagpur Branch portal was set up when you booked an event with your membership number. To sign in and see your bookings, create your login once.";
  return {
    subject: "Create your login — ICAI Nagpur Branch",
    text:
      `Dear ${name},\n\n${intro}\n\n` +
      `Create your login (use this same email) here:\n${signupUrl}\n\n` +
      `Or sign in with "Continue with Google" using ${u.email}.\n\n` +
      `Your bookings stay linked to your account.\n\nICAI Nagpur Branch`,
    html:
      `<p>Dear ${name},</p><p>${intro}</p>` +
      `<p><a href="${signupUrl}" style="display:inline-block;padding:10px 18px;background:#1e3a8a;color:#fff;border-radius:6px;text-decoration:none;font-weight:600">Create your login</a></p>` +
      `<p>Or sign in with <strong>Continue with Google</strong> using ${u.email}.</p>` +
      `<p>Your bookings stay linked to your account.</p><p>ICAI Nagpur Branch</p>`,
  };
}

async function sendViaResend(to, m) {
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from: FROM, to, subject: m.subject, text: m.text, html: m.html }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`resend: ${j?.message || `HTTP ${r.status}`}`);
}

async function sendViaBrevo(to, m) {
  const r = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": process.env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ sender: parseFrom(FROM), to: [{ email: to }], subject: m.subject, textContent: m.text, htmlContent: m.html }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`brevo: ${j?.message || `HTTP ${r.status}`}`);
}

async function send(to, m) {
  if (process.env.RESEND_API_KEY) {
    try { return await sendViaResend(to, m); }
    catch (e) { if (!process.env.BREVO_API_KEY) throw e; console.warn(`  resend failed (${e.message}) — trying Brevo`); }
  }
  return sendViaBrevo(to, m);
}

try {
  await sql`
    CREATE TABLE IF NOT EXISTS login_invites (
      user_id uuid PRIMARY KEY, email text NOT NULL, status text NOT NULL,
      error text, sent_at timestamptz NOT NULL DEFAULT now(), sent_by uuid
    )`;

  const users = await sql`
    SELECT u.id, u.name, u.email, u.status,
           mp.mrn,
           EXISTS (SELECT 1 FROM oauth_links l WHERE l.user_id = u.id AND l.provider = 'auth0') AS has_login,
           i.status AS invite_status
    FROM users u
    LEFT JOIN member_profiles mp ON mp.user_id = u.id AND mp.deleted_at IS NULL
    LEFT JOIN login_invites i ON i.user_id = u.id
    WHERE lower(u.email) = ANY(${EMAILS}) AND u.deleted_at IS NULL`;

  const byEmail = new Map(users.map((u) => [u.email.toLowerCase(), u]));
  const todo = [];
  for (const e of EMAILS) {
    const u = byEmail.get(e);
    if (!u) { console.log(`SKIP  ${e} — no account found`); continue; }
    if (u.has_login) { console.log(`SKIP  ${e} — already has a login`); continue; }
    if (u.status !== "active") { console.log(`SKIP  ${e} — account is ${u.status}`); continue; }
    if (u.invite_status === "sent") { console.log(`SKIP  ${e} — already emailed`); continue; }
    todo.push(u);
  }
  console.log(`\n${todo.length} of ${EMAILS.length} will get the email.${SEND ? "" : "  (dry run — add --send to send)"}\n`);
  if (!SEND) { todo.forEach((u) => console.log(`  ${u.email}  ${u.name ?? ""}  MRN ${u.mrn ?? "-"}`)); process.exit(0); }

  let sent = 0, failed = 0;
  for (const u of todo) {
    let status = "sent", error = null;
    try { await send(u.email, buildEmail(u)); }
    catch (e) { status = "failed"; error = e instanceof Error ? e.message : String(e); }
    await sql`
      INSERT INTO login_invites (user_id, email, status, error)
      VALUES (${u.id}, ${u.email}, ${status}, ${error})
      ON CONFLICT (user_id) DO UPDATE SET status = EXCLUDED.status, error = EXCLUDED.error, sent_at = now()`;
    if (status === "sent") { sent++; console.log(`SENT  ${u.email}`); }
    else { failed++; console.log(`FAIL  ${u.email} — ${error}`); }
    await new Promise((r) => setTimeout(r, 700));
  }
  console.log(`\nDone: ${sent} sent, ${failed} failed.`);
} finally {
  await sql.end({ timeout: 5 });
}
