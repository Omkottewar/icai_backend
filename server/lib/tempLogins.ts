// Logins created by the branch with a temporary password.
//
// For accounts that exist on the portal but have no login yet (booked an
// event with only a membership number, or added by the branch office), an
// admin can create the login in bulk: the site creates the Auth0 email +
// password login (already verified), links it to the account, and emails the
// person their temporary password. On their first sign-in they must set a
// new password before using the site. The temporary password does not expire;
// it stops working once they set their own.
//
// We never store the password — only that one was issued (temp_logins).
import { and, eq, sql } from "drizzle-orm";
import { randomInt } from "node:crypto";
import { db } from "../../db/client.js";
import { users, oauthLinks } from "../../schema/index.js";
import { createOrResetDbUser, setDbUserPassword } from "../auth/auth0.js";
import { sendEmail } from "./email.js";
import { ensureTestAccountsColumn } from "./testAccounts.js";

const appUrl = () => (process.env.APP_URL ?? "http://localhost:5173").replace(/\/$/, "");

let ready: Promise<void> | null = null;
export function ensureTempLoginsTable(): Promise<void> {
  ready ??= db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS temp_logins (
      user_id        uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      auth0_user_id  text NOT NULL,
      issued_at      timestamptz NOT NULL DEFAULT now(),
      issued_by      uuid,
      email_status   text NOT NULL DEFAULT 'pending',   -- sent | failed | pending
      email_error    text,
      changed_at     timestamptz
    )`)).then(() => undefined).catch((e) => { ready = null; throw e; });
  return ready;
}

// Easy to read and type: no 0/O, 1/l/I. Always has upper, lower, digit and @.
function tempPassword(): string {
  const U = "ABCDEFGHJKMNPQRSTUVWXYZ", L = "abcdefghjkmnpqrstuvwxyz", D = "23456789";
  const pick = (s: string, n: number) => Array.from({ length: n }, () => s[randomInt(s.length)]).join("");
  return `${pick(U, 1)}${pick(L, 4)}@${pick(D, 4)}${pick(L, 2)}`;
}

/** Accounts that can get a temporary login: active, no login yet, real people. */
const ELIGIBLE = sql`
  u.deleted_at IS NULL
  AND u.status = 'active'
  AND u.email LIKE '%@%'
  AND lower(u.email) NOT LIKE '%@committee.icainagpur.in'
  AND COALESCE(u.is_test, false) = false
  AND NOT EXISTS (SELECT 1 FROM oauth_links l WHERE l.user_id = u.id AND l.provider = 'auth0')`;

export async function mustChangePassword(userId: string): Promise<boolean> {
  await ensureTempLoginsTable();
  const rows = (await db.execute(sql`SELECT 1 FROM temp_logins WHERE user_id = ${userId}::uuid AND changed_at IS NULL LIMIT 1`)) as unknown as unknown[];
  return rows.length > 0;
}

export async function tempLoginSummary() {
  await Promise.all([ensureTempLoginsTable(), ensureTestAccountsColumn()]);
  const [row] = (await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM users u WHERE ${ELIGIBLE}) AS without_login,
      (SELECT count(*)::int FROM temp_logins WHERE changed_at IS NULL AND email_status = 'sent') AS waiting_first_signin,
      (SELECT count(*)::int FROM temp_logins WHERE changed_at IS NOT NULL) AS password_set,
      (SELECT count(*)::int FROM temp_logins WHERE email_status = 'failed' AND changed_at IS NULL) AS email_failed`)) as unknown as Array<Record<string, number>>;
  const recent = await db.execute(sql`
    SELECT t.user_id, u.name, u.email, t.issued_at, t.email_status, t.email_error, t.changed_at
    FROM temp_logins t JOIN users u ON u.id = t.user_id
    ORDER BY t.issued_at DESC LIMIT 30`);
  return { ...row, recent };
}

export interface IssueResult { user_id: string; email: string; name: string | null; ok: boolean; error?: string }

async function sendTempPasswordEmail(u: { name: string | null; email: string }, password: string) {
  const name = (u.name || "Member").replace(/[<>&]/g, "");
  const loginUrl = `${appUrl()}/login`;
  return sendEmail({
    to: u.email,
    subject: "Your ICAI Nagpur Branch portal login",
    body:
      `Dear ${name},\n\nYour login for the ICAI Nagpur Branch portal is ready.\n\n` +
      `Email: ${u.email}\nTemporary password: ${password}\n\n` +
      `Sign in here: ${loginUrl}\n\n` +
      `After signing in you'll be asked to set your own password. You can also use "Continue with Google" with this email.\n\n` +
      `If you didn't expect this email, please contact the branch office.\n\nICAI Nagpur Branch`,
    html:
      `<p>Dear ${name},</p><p>Your login for the ICAI Nagpur Branch portal is ready.</p>` +
      `<table style="border-collapse:collapse;margin:8px 0 14px"><tr><td style="padding:4px 12px 4px 0;color:#64748b">Email</td><td style="padding:4px 0"><strong>${u.email}</strong></td></tr>` +
      `<tr><td style="padding:4px 12px 4px 0;color:#64748b">Temporary password</td><td style="padding:4px 0"><strong style="font-family:monospace;font-size:16px;letter-spacing:1px">${password}</strong></td></tr></table>` +
      `<p><a href="${loginUrl}" style="display:inline-block;padding:10px 18px;background:#1e3a8a;color:#fff;border-radius:6px;text-decoration:none;font-weight:600">Sign in</a></p>` +
      `<p>After signing in you'll be asked to set your own password. You can also use <strong>Continue with Google</strong> with this email.</p>` +
      `<p style="color:#64748b;font-size:13px">If you didn't expect this email, please contact the branch office.</p><p>ICAI Nagpur Branch</p>`,
  });
}

/**
 * Create (or, with resend, re-issue) a temporary login for one account and
 * email it. Re-issuing gives a new temporary password and only applies while
 * the person hasn't set their own yet.
 */
export async function issueTempLogin(userId: string, issuedBy: string | null, opts: { resend?: boolean } = {}): Promise<IssueResult> {
  await ensureTempLoginsTable();
  const [u] = await db.select({ id: users.id, name: users.name, email: users.email, status: users.status, deleted_at: users.deleted_at })
    .from(users).where(eq(users.id, userId)).limit(1);
  if (!u || u.deleted_at || u.status !== "active") return { user_id: userId, email: u?.email ?? "", name: u?.name ?? null, ok: false, error: "Account not active" };

  const [existing] = (await db.execute(sql`SELECT auth0_user_id, changed_at FROM temp_logins WHERE user_id = ${userId}::uuid`)) as unknown as Array<{ auth0_user_id: string; changed_at: Date | null }>;
  // Only an email + password login counts here ("auth0|…"). Someone who
  // signed up with Google ("google-oauth2|…") has no password, so they can
  // be given one too — then both ways of signing in work for them.
  const [link] = await db.select({ id: oauthLinks.id }).from(oauthLinks)
    .where(and(eq(oauthLinks.user_id, userId), eq(oauthLinks.provider, "auth0"), sql`${oauthLinks.external_id} LIKE 'auth0|%'`)).limit(1);
  if (existing?.changed_at) return { user_id: userId, email: u.email, name: u.name, ok: false, error: "Already set their own password" };
  if (link && !existing) return { user_id: userId, email: u.email, name: u.name, ok: false, error: "Already has a login" };
  if (existing && !opts.resend) return { user_id: userId, email: u.email, name: u.name, ok: false, error: "Temporary password already sent" };

  const password = tempPassword();
  let auth0Id: string;
  try {
    if (existing) {
      await setDbUserPassword(existing.auth0_user_id, password);
      auth0Id = existing.auth0_user_id;
    } else {
      auth0Id = await createOrResetDbUser({ email: u.email, password, name: u.name ?? undefined });
    }
  } catch (e) {
    return { user_id: userId, email: u.email, name: u.name, ok: false, error: `Auth0: ${e instanceof Error ? e.message : String(e)}` };
  }

  // Link the login to this account, so the first sign-in lands here.
  if (!link) {
    await db.insert(oauthLinks).values({ user_id: userId, provider: "auth0", external_id: auth0Id }).onConflictDoNothing();
  }
  await db.execute(sql`
    INSERT INTO temp_logins (user_id, auth0_user_id, issued_at, issued_by, email_status, email_error, changed_at)
    VALUES (${userId}::uuid, ${auth0Id}, now(), ${issuedBy}, 'pending', NULL, NULL)
    ON CONFLICT (user_id) DO UPDATE SET auth0_user_id = EXCLUDED.auth0_user_id, issued_at = now(),
      issued_by = EXCLUDED.issued_by, email_status = 'pending', email_error = NULL`);

  const sent = await sendTempPasswordEmail(u, password).catch((e) => ({ status: "failed" as const, error: e instanceof Error ? e.message : String(e) }));
  const ok = sent.status === "sent";
  const err = sent.status === "failed" ? sent.error : sent.status === "skipped" ? sent.reason : null;
  await db.execute(sql`UPDATE temp_logins SET email_status = ${ok ? "sent" : "failed"}, email_error = ${err} WHERE user_id = ${userId}::uuid`);
  return { user_id: userId, email: u.email, name: u.name, ok, error: ok ? undefined : `Email: ${err}` };
}

/** Next `limit` accounts without a login (oldest first), or one account by email. */
export async function issueTempLoginBatch(issuedBy: string, opts: { limit?: number; email?: string; retryFailed?: boolean }): Promise<IssueResult[]> {
  await Promise.all([ensureTempLoginsTable(), ensureTestAccountsColumn()]);
  let ids: string[];
  if (opts.email) {
    const rows = (await db.execute(sql`SELECT id FROM users WHERE lower(email) = lower(${opts.email.trim()}) AND deleted_at IS NULL LIMIT 1`)) as unknown as Array<{ id: string }>;
    if (!rows[0]) return [{ user_id: "", email: opts.email, name: null, ok: false, error: "No account with this email" }];
    return [await issueTempLogin(rows[0].id, issuedBy, { resend: true })];
  }
  if (opts.retryFailed) {
    const rows = (await db.execute(sql`
      SELECT user_id FROM temp_logins WHERE email_status = 'failed' AND changed_at IS NULL
      ORDER BY issued_at LIMIT ${Math.min(50, Math.max(1, opts.limit ?? 20))}`)) as unknown as Array<{ user_id: string }>;
    ids = rows.map((r) => r.user_id);
    const out: IssueResult[] = [];
    for (const id of ids) out.push(await issueTempLogin(id, issuedBy, { resend: true }));
    return out;
  }
  const rows = (await db.execute(sql`
    SELECT u.id FROM users u WHERE ${ELIGIBLE}
    ORDER BY u.created_at LIMIT ${Math.min(50, Math.max(1, opts.limit ?? 20))}`)) as unknown as Array<{ id: string }>;
  ids = rows.map((r) => r.id);
  const out: IssueResult[] = [];
  for (const id of ids) out.push(await issueTempLogin(id, issuedBy));
  return out;
}

/** The person set their own password at first sign-in. */
export async function completeTempLogin(userId: string, newPassword: string): Promise<void> {
  await ensureTempLoginsTable();
  const [row] = (await db.execute(sql`SELECT auth0_user_id FROM temp_logins WHERE user_id = ${userId}::uuid AND changed_at IS NULL`)) as unknown as Array<{ auth0_user_id: string }>;
  if (!row) throw new Error("No temporary password to replace");
  await setDbUserPassword(row.auth0_user_id, newPassword);
  await db.execute(sql`UPDATE temp_logins SET changed_at = now() WHERE user_id = ${userId}::uuid`);
}

/** Accounts without a login, plus everyone already sent a temporary password. */
export async function listTempLoginAccounts() {
  await Promise.all([ensureTempLoginsTable(), ensureTestAccountsColumn()]);
  return db.execute(sql`
    SELECT u.id, u.name, u.email, u.phone, u.primary_role::text AS primary_role, u.created_at,
           mp.mrn,
           t.issued_at, t.email_status, t.email_error, t.changed_at,
           CASE WHEN t.changed_at IS NOT NULL THEN 'password_set'
                WHEN t.email_status = 'sent' THEN 'sent'
                WHEN t.email_status = 'failed' THEN 'failed'
                WHEN t.user_id IS NOT NULL THEN 'pending'
                ELSE 'not_sent' END AS state
    FROM users u
    LEFT JOIN temp_logins t ON t.user_id = u.id
    LEFT JOIN member_profiles mp ON mp.user_id = u.id AND mp.deleted_at IS NULL
    WHERE (${ELIGIBLE}) OR t.user_id IS NOT NULL
    ORDER BY (t.user_id IS NULL) DESC, u.name
    LIMIT 2000`);
}

/** Send (or re-send) to the chosen accounts. */
export async function issueTempLoginsFor(issuedBy: string, userIds: string[]): Promise<IssueResult[]> {
  const out: IssueResult[] = [];
  for (const id of userIds.slice(0, 50)) out.push(await issueTempLogin(id, issuedBy, { resend: true }));
  return out;
}
