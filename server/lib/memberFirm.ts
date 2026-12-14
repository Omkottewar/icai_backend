// Optional firm details on a member's profile: firm name and the firm's
// GSTIN (GST number). Stored on member_profiles (firm_name, firm_gstin).
// Read/written with raw SQL (not in the Drizzle schema) so no query breaks
// on a machine that boots before the columns exist.

import { sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { ApiError } from "./apiError.js";

let ensured: Promise<void> | null = null;
export function ensureMemberFirmColumns(): Promise<void> {
  ensured ??= (async () => {
    await db.execute(sql.raw(`ALTER TABLE member_profiles
      ADD COLUMN IF NOT EXISTS firm_name text,
      ADD COLUMN IF NOT EXISTS firm_gstin text`));
    // Firm details typed at sign-up before the member profile exists
    // (it's linked a little later). Keyed by email; moved onto the profile
    // the first time it's read once the profile is there.
    await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS member_firm_pending (
      email      text PRIMARY KEY,
      firm_name  text,
      firm_gstin text,
      created_at timestamptz NOT NULL DEFAULT now())`));
  })().catch((e) => { ensured = null; throw e; });
  return ensured;
}

/** Sign-up: remember the firm details by email until the profile exists. */
export async function stashMemberFirm(email: string, f: { firm_name?: string | null; firm_gstin?: string | null }) {
  if (!f.firm_name && !f.firm_gstin) return;
  try {
    await ensureMemberFirmColumns();
    await db.execute(sql`
      INSERT INTO member_firm_pending (email, firm_name, firm_gstin)
      VALUES (lower(${email.trim()}), ${f.firm_name ?? null}, ${f.firm_gstin ?? null})
      ON CONFLICT (email) DO UPDATE SET firm_name = EXCLUDED.firm_name, firm_gstin = EXCLUDED.firm_gstin, created_at = now()`);
  } catch (e) {
    console.error("[memberFirm] could not save sign-up firm details:", e instanceof Error ? e.message : e); // eslint-disable-line no-console
  }
}

// GSTIN: 2-digit state code + 10-character PAN + entity number + "Z" + check
// character, e.g. 27ABCDE1234F1Z5.
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** Validate the firm fields present in a request body. Only keys sent are returned. */
export function readMemberFirm(body: Record<string, unknown>): { firm_name?: string | null; firm_gstin?: string | null } {
  const out: { firm_name?: string | null; firm_gstin?: string | null } = {};
  if ("firm_name" in body) {
    const v = String(body.firm_name ?? "").replace(/\s+/g, " ").trim().slice(0, 150);
    out.firm_name = v || null;
  }
  if ("firm_gstin" in body) {
    const v = String(body.firm_gstin ?? "").replace(/\s+/g, "").toUpperCase();
    if (v && !GSTIN_RE.test(v)) {
      throw new ApiError(400, "GSTIN doesn't look right — it should be 15 characters, e.g. 27ABCDE1234F1Z5.");
    }
    out.firm_gstin = v || null;
  }
  return out;
}

export async function saveMemberFirm(userId: string, f: { firm_name?: string | null; firm_gstin?: string | null }): Promise<boolean> {
  if (!("firm_name" in f) && !("firm_gstin" in f)) return false;
  await ensureMemberFirmColumns();
  const updated = (await db.execute(sql`
    UPDATE member_profiles SET
      firm_name  = CASE WHEN ${"firm_name" in f} THEN ${f.firm_name ?? null} ELSE firm_name END,
      firm_gstin = CASE WHEN ${"firm_gstin" in f} THEN ${f.firm_gstin ?? null} ELSE firm_gstin END
    WHERE user_id = ${userId}::uuid AND deleted_at IS NULL
    RETURNING user_id`)) as unknown as unknown[];
  if (!updated.length) return false; // no profile yet
  // Profile now holds the member's own choice — drop any sign-up leftover.
  await db.execute(sql`DELETE FROM member_firm_pending WHERE email = (SELECT lower(email) FROM users WHERE id = ${userId}::uuid)`);
  return true;
}

export async function getMemberFirm(userId: string): Promise<{ firm_name: string | null; firm_gstin: string | null }> {
  try {
    await ensureMemberFirmColumns();
    const [r] = (await db.execute(sql`
      SELECT mp.firm_name, mp.firm_gstin, u.email FROM member_profiles mp JOIN users u ON u.id = mp.user_id
      WHERE mp.user_id = ${userId}::uuid AND mp.deleted_at IS NULL LIMIT 1`)) as unknown as Array<{ firm_name: string | null; firm_gstin: string | null; email: string }>;
    if (r && !r.firm_name && !r.firm_gstin && r.email) {
      // Details typed at sign-up, waiting for the profile → move them over.
      const [p] = (await db.execute(sql`
        DELETE FROM member_firm_pending WHERE email = lower(${r.email}) RETURNING firm_name, firm_gstin`)) as unknown as Array<{ firm_name: string | null; firm_gstin: string | null }>;
      if (p) {
        await saveMemberFirm(userId, { firm_name: p.firm_name, firm_gstin: p.firm_gstin });
        return { firm_name: p.firm_name, firm_gstin: p.firm_gstin };
      }
    }
    return { firm_name: r?.firm_name ?? null, firm_gstin: r?.firm_gstin ?? null };
  } catch {
    return { firm_name: null, firm_gstin: null };
  }
}
