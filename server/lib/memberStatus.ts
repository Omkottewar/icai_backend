import { sql } from "drizzle-orm";
import { db } from "../../db/client.js";

// Who counts as a non-member for event pricing and the "members only" rule.
//
// A member is anyone with a verified membership number (member_profiles).
// Without one, these account types are non-members: 'guest' (the non-member
// registration flow creates these), and external employer accounts.
// Branch roles (admin, staff, MCM, chairman), legacy 'member' accounts and
// students keep the member fee so existing flows are unchanged.
const NON_MEMBER_ROLES = new Set(["guest", "employer", "employee", "non_member"]);

// The 'non_member' account type (self sign-up for non-members) needs the
// enum value; added once at boot (ALTER TYPE can't run inside a transaction).
export async function ensureNonMemberRole(): Promise<void> {
  await db.execute(sql`ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'non_member'`);
}

export function isNonMemberRole(role: string | null | undefined): boolean {
  return NON_MEMBER_ROLES.has(String(role ?? ""));
}
