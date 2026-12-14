// "Create your login" emails for accounts that have no login yet.
//
// Members who book an event with only their membership number get an
// account (users + member_profiles) but no Auth0 login, so they can't sign
// in and "forgot password" has nothing to reset. These helpers:
//   • build the email (used by forgot-password and the one-time admin send),
//   • list accounts without a login,
//   • send the one-time invite in small batches, remembering who got it
//     (login_invites) so pressing the button again never emails twice.

import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { users, oauthLinks, memberProfiles } from "../../schema/index.js";
import { sendEmail } from "./email.js";
import { ensureTestAccountsColumn } from "./testAccounts.js";

const appUrl = () => (process.env.APP_URL ?? "http://localhost:5173").replace(/\/$/, "");

type InviteUser = { id: string; name: string | null; email: string };

let ensured: Promise<void> | null = null;
function ensureTable(): Promise<void> {
  if (!ensured) {
    ensured = ensureTestAccountsColumn().then(() => db.execute(sql`
      CREATE TABLE IF NOT EXISTS login_invites (
        user_id  uuid PRIMARY KEY,
        email    text NOT NULL,
        status   text NOT NULL,
        error    text,
        sent_at  timestamptz NOT NULL DEFAULT now(),
        sent_by  uuid
      )`)).then(() => undefined).catch((e) => { ensured = null; throw e; });
  }
  return ensured;
}

/** Has this user a login (an Auth0 link)? */
export async function hasLogin(userId: string): Promise<boolean> {
  const [link] = await db.select({ id: oauthLinks.id }).from(oauthLinks)
    .where(and(eq(oauthLinks.user_id, userId), eq(oauthLinks.provider, "auth0"))).limit(1);
  return Boolean(link);
}

/** Send the "Create your login" email. mode 'reset' = they asked to reset a password. */
export async function sendCreateLoginEmailTo(u: InviteUser, mode: "reset" | "invite") {
  const [mp] = await db.select({ mrn: memberProfiles.mrn }).from(memberProfiles)
    .where(and(eq(memberProfiles.user_id, u.id), isNull(memberProfiles.deleted_at))).limit(1);
  const qs = new URLSearchParams({ email: u.email });
  if (mp?.mrn) qs.set("mrn", mp.mrn);
  const signupUrl = `${appUrl()}/signup?${qs.toString()}`;
  const name = (u.name || "Member").replace(/[<>&]/g, "");
  const intro = mode === "reset"
    ? "You asked to reset your password, but you haven't created a login yet — your account was set up when you booked an event with your membership number."
    : "Your account on the ICAI Nagpur Branch portal was set up when you booked an event with your membership number. To sign in and see your bookings, create your login once.";
  return sendEmail({
    to: u.email,
    subject: "Create your login — ICAI Nagpur Branch",
    body:
      `Dear ${name},\n\n${intro}\n\n` +
      `Create your login (use this same email) here:\n${signupUrl}\n\n` +
      `Or sign in with "Continue with Google" using ${u.email}.\n\n` +
      `Your bookings stay linked to your account.\n\nICAI Nagpur Branch`,
    html:
      `<p>Dear ${name},</p><p>${intro}</p>` +
      `<p><a href="${signupUrl}" style="display:inline-block;padding:10px 18px;background:#1e3a8a;color:#fff;border-radius:6px;text-decoration:none;font-weight:600">Create your login</a></p>` +
      `<p>Or sign in with <strong>Continue with Google</strong> using ${u.email}.</p>` +
      `<p>Your bookings stay linked to your account.</p><p>ICAI Nagpur Branch</p>`,
  });
}

// Active accounts with no Auth0 login (test accounts and the branch's
// @committee.icainagpur.in placeholder accounts excluded).
const noLoginWhere = sql`
  u.deleted_at IS NULL
  AND u.status = 'active'
  AND u.email LIKE '%@%'
  AND lower(u.email) NOT LIKE '%@committee.icainagpur.in'
  AND COALESCE(u.is_test, false) = false
  AND NOT EXISTS (SELECT 1 FROM oauth_links l WHERE l.user_id = u.id AND l.provider = 'auth0')`;

export async function loginInviteSummary() {
  await ensureTable();
  const [row] = (await db.execute(sql`
    SELECT
      count(*)::int AS without_login,
      count(*) FILTER (WHERE i.user_id IS NULL)::int AS not_yet_emailed,
      count(*) FILTER (WHERE i.status = 'sent')::int AS emailed,
      count(*) FILTER (WHERE i.status = 'failed')::int AS failed
    FROM users u LEFT JOIN login_invites i ON i.user_id = u.id
    WHERE ${noLoginWhere}`)) as unknown as Array<{ without_login: number; not_yet_emailed: number; emailed: number; failed: number }>;
  return row;
}

/** Email the next batch of accounts that haven't been invited yet. */
// retryFailedBefore: also re-send to people whose email failed before this
// time (the moment the admin pressed "Retry failed"), so one press retries
// each failure once.
export async function sendLoginInviteBatch(byUserId: string, batch = 20, retryFailedBefore: Date | null = null) {
  await ensureTable();
  const rows = (await db.execute(sql`
    SELECT u.id, u.name, u.email FROM users u
    WHERE ${noLoginWhere}
      AND NOT EXISTS (
        SELECT 1 FROM login_invites i WHERE i.user_id = u.id
          ${retryFailedBefore ? sql`AND NOT (i.status = 'failed' AND i.sent_at < ${retryFailedBefore.toISOString()}::timestamptz)` : sql``})
    ORDER BY u.created_at
    LIMIT ${batch}`)) as unknown as InviteUser[];
  let sent = 0, failed = 0;
  for (const u of rows) {
    // Claim first so a double click can't email the same person twice.
    const claimed = (await db.execute(sql`
      INSERT INTO login_invites (user_id, email, status, sent_by)
      VALUES (${u.id}::uuid, ${u.email}, 'sending', ${byUserId}::uuid)
      ON CONFLICT (user_id) DO UPDATE SET status = 'sending', sent_by = EXCLUDED.sent_by, sent_at = now()
        WHERE login_invites.status = 'failed'
      RETURNING user_id`)) as unknown as unknown[];
    if (claimed.length === 0) continue;
    let status = "sent", error: string | null = null;
    try {
      const r = await sendCreateLoginEmailTo(u, "invite");
      if (r.status === "failed") { status = "failed"; error = r.error; }
      else if (r.status === "skipped") { status = "failed"; error = r.reason; }
    } catch (e) {
      status = "failed"; error = e instanceof Error ? e.message : String(e);
    }
    await db.execute(sql`UPDATE login_invites SET status = ${status}, error = ${error}, sent_at = now() WHERE user_id = ${u.id}::uuid`);
    if (status === "sent") sent++; else failed++;
    // Stay well inside the email provider's rate limit.
    await new Promise((r) => setTimeout(r, 600));
  }
  const summary = await loginInviteSummary();
  const remaining = retryFailedBefore
    ? Number(((await db.execute(sql`SELECT count(*)::int AS n FROM login_invites WHERE status = 'failed' AND sent_at < ${retryFailedBefore.toISOString()}::timestamptz`)) as unknown as Array<{ n: number }>)[0]?.n ?? 0)
    : summary.not_yet_emailed;
  return { sent, failed, remaining, summary };
}

/** Everyone without a login, for the admin's Excel list. */
export async function listAccountsWithoutLogin() {
  await ensureTable();
  return (await db.execute(sql`
    SELECT u.name, u.email, u.phone, u.created_at,
           mp.mrn,
           (SELECT count(*)::int FROM event_registrations r
             WHERE r.user_id = u.id AND r.deleted_at IS NULL) AS bookings,
           (SELECT string_agg(e.title, '; ' ORDER BY e.starts_at)
              FROM event_registrations r JOIN events e ON e.id = r.event_id
             WHERE r.user_id = u.id AND r.deleted_at IS NULL) AS events,
           i.status AS invite_status, i.sent_at AS invite_sent_at
    FROM users u
    LEFT JOIN member_profiles mp ON mp.user_id = u.id AND mp.deleted_at IS NULL
    LEFT JOIN login_invites i ON i.user_id = u.id
    WHERE ${noLoginWhere}
    ORDER BY u.created_at DESC`)) as unknown as Array<{
      name: string | null; email: string; phone: string | null; created_at: string; mrn: string | null;
      bookings: number; events: string | null; invite_status: string | null; invite_sent_at: string | null;
    }>;
}
