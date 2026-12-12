// Sign-up checks and admin alerts.
//
//  • Members sign up straight away. Their membership number (MRN) is looked
//    up in the imported ICAI member list (icai_member_master). If it isn't
//    there, sign-up still goes through and every admin gets a bell
//    notification + email so they can check the person.
//  • Students wait for approval (status 'pending_approval'). Admins get the
//    same kind of alert so the request doesn't sit unseen.
//
// Alerts never throw and never block the sign-up.

import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { icaiMemberMaster, notifications, roles, userRoleAssignments, users } from "../../schema/index.js";
import { sendEmail } from "./email.js";

// Leading zeros don't count: 012345 and 12345 are the same number.
export function cleanMrn(v: unknown): string {
  return String(v ?? "").replace(/\D/g, "").replace(/^0+/, "");
}

export async function mrnInDirectory(mrn: string): Promise<boolean> {
  const m = cleanMrn(mrn);
  if (!m) return false;
  const [row] = await db.select({ mrn: icaiMemberMaster.mrn }).from(icaiMemberMaster)
    .where(sql`ltrim(${icaiMemberMaster.mrn}, '0') = ${m}`).limit(1);
  return Boolean(row);
}

// Everyone currently holding the admin role.
async function adminRecipients(): Promise<Array<{ id: string; name: string; email: string }>> {
  const today = new Date().toISOString().slice(0, 10);
  const rows = await db
    .selectDistinct({ id: users.id, name: users.name, email: users.email })
    .from(userRoleAssignments)
    .innerJoin(roles, eq(roles.id, userRoleAssignments.role_id))
    .innerJoin(users, eq(users.id, userRoleAssignments.user_id))
    .where(and(
      eq(roles.code, "admin"),
      isNull(users.deleted_at),
      sql`${userRoleAssignments.effective_from} <= ${today}`,
      sql`(${userRoleAssignments.effective_to} IS NULL OR ${userRoleAssignments.effective_to} >= ${today})`,
    ));
  return rows;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

async function alertAdmins(a: { title: string; intro: string; rows: Array<[string, string]>; link: string; linkLabel: string; kind: string; userId: string }) {
  const admins = await adminRecipients();
  if (admins.length === 0) {
    console.warn(`[signupAlerts] no admin to notify (${a.kind})`); // eslint-disable-line no-console
    return;
  }
  const app = (process.env.APP_URL ?? "").replace(/\/$/, "");
  const url = `${app}${a.link}`;
  const lines = a.rows.map(([k, v]) => `${k}: ${v || "—"}`).join("\n");
  const body = `${a.intro}\n\n${lines}\n\n${a.linkLabel}: ${url}\n\n— ICAI Nagpur Branch portal`;
  const html = `<p>${esc(a.intro)}</p>
    <table cellpadding="4" style="border-collapse:collapse">${a.rows.map(([k, v]) => `<tr><td style="color:#64748b">${esc(k)}</td><td><strong>${esc(v || "—")}</strong></td></tr>`).join("")}</table>
    <p><a href="${url}">${esc(a.linkLabel)}</a></p><p style="color:#64748b">— ICAI Nagpur Branch portal</p>`;

  for (const admin of admins) {
    try {
      await db.insert(notifications).values({
        user_id: admin.id, title: a.title, body: a.rows.map(([k, v]) => `${k}: ${v || "—"}`).join(" · "),
        link_url: a.link, metadata: { kind: a.kind, user_id: a.userId },
      });
    } catch (e) { console.warn("[signupAlerts] in-app failed", e); } // eslint-disable-line no-console
    // Email copy is OFF by default — one email per admin per signup was
    // using up the daily email limit meant for users (verification,
    // bookings). Admins still get the bell notification above.
    // Set SIGNUP_ALERT_EMAILS=1 to turn the emails back on.
    if (process.env.SIGNUP_ALERT_EMAILS === "1") {
      try {
        await sendEmail({ to: admin.email, subject: a.title, body, html });
      } catch (e) { console.warn("[signupAlerts] email failed", e); } // eslint-disable-line no-console
    }
  }
}

type Person = { id: string; name: string; email: string; phone?: string | null };

/** Member whose MRN isn't in the ICAI member list. Fire and forget. */
export function alertUnlistedMember(p: Person, mrn: string, how: string) {
  void alertAdmins({
    kind: "member_mrn_not_in_directory",
    userId: p.id,
    title: `New member sign-up — MRN ${mrn} not in the member list`,
    intro: `${p.name} signed up as a member, but membership number ${mrn} is not in the imported ICAI member list. Their account is active — please check the details.`,
    rows: [["Name", p.name], ["Email", p.email], ["Phone", p.phone ?? ""], ["Membership no.", mrn], ["Signed up via", how]],
    link: `/admin/users?q=${encodeURIComponent(p.email)}`,
    linkLabel: "Open the user",
  }).catch((e) => console.warn("[signupAlerts] failed", e)); // eslint-disable-line no-console
}

/** Student waiting for approval. Fire and forget. */
export function alertStudentAwaitingApproval(p: Person, how: string) {
  void alertAdmins({
    kind: "student_awaiting_approval",
    userId: p.id,
    title: `Student sign-up waiting for approval — ${p.name}`,
    intro: `${p.name} signed up as a student. They can't sign in until an admin approves the account.`,
    rows: [["Name", p.name], ["Email", p.email], ["Signed up via", how]],
    link: "/admin/signup-approvals",
    linkLabel: "Open Sign-up approvals",
  }).catch((e) => console.warn("[signupAlerts] failed", e)); // eslint-disable-line no-console
}

// ─── One membership number = one account ──────────────────────────────────
// `taken`: another live account already holds this MRN — linked to it
// (member_profiles) or given on its sign-up form (users.signup_mrn).
// `canLink`: safe to link to `email` without an email code — nobody holds
// it, and the ICAI member list either doesn't have it or lists this email.
// Otherwise the member confirms it later with a code sent to the email in
// the ICAI list (member-verify link flow).
export async function mrnOwnership(mrnRaw: string, email: string, selfUserId?: string | null) {
  const mrn = cleanMrn(mrnRaw);
  const empty = { mrn, taken: false, canLink: false, inDirectory: false, directoryEmail: null as string | null };
  if (!mrn) return empty;
  const self = selfUserId ?? "00000000-0000-0000-0000-000000000000";
  const [linked] = (await db.execute(sql`
    SELECT 1 FROM member_profiles mp JOIN users u ON u.id = mp.user_id
    WHERE ltrim(mp.mrn, '0') = ${mrn} AND mp.deleted_at IS NULL AND u.deleted_at IS NULL
      AND mp.user_id <> ${self}::uuid
    LIMIT 1`)) as unknown as Array<unknown>;
  const [declared] = (await db.execute(sql`
    SELECT 1 FROM users u
    WHERE ltrim(regexp_replace(coalesce(u.signup_mrn, ''), '\\D', '', 'g'), '0') = ${mrn}
      AND u.deleted_at IS NULL AND u.id <> ${self}::uuid
    LIMIT 1`)) as unknown as Array<unknown>;
  const [dir] = await db.select({ email: icaiMemberMaster.email }).from(icaiMemberMaster)
    .where(sql`ltrim(${icaiMemberMaster.mrn}, '0') = ${mrn}`).limit(1);
  const taken = Boolean(linked || declared);
  const directoryEmail = dir?.email?.trim().toLowerCase() || null;
  const canLink = !taken && (!dir || !directoryEmail || directoryEmail === email.trim().toLowerCase());
  return { mrn, taken, canLink, inDirectory: Boolean(dir), directoryEmail };
}

export const MRN_TAKEN_MESSAGE =
  "This membership number is already registered on the portal. Please sign in with that account, " +
  "or contact the branch office (nagpur@icai.org) if you think this is a mistake.";
