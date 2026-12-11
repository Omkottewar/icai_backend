// Test (dummy) accounts.
//
// Accounts are marked as test accounts in the database only — there is no
// switch in the website (see scripts/mark-test-accounts.sql). A test
// account is set to status 'inactive' so it can't sign in, and everything
// it paid for is left out of the Payments page, its totals, the finance
// reports and the Excel exports, so test bookings don't distort the
// branch's numbers.
//
// The flag is users.is_test (migration 0115), added on boot too so the
// filters below never run before the column exists.

import { sql, type SQL } from "drizzle-orm";
import { db } from "../../db/client.js";
import { payments } from "../../schema/index.js";

let ready: Promise<void> | null = null;
export function ensureTestAccountsColumn(): Promise<void> {
  ready ??= db.execute(sql.raw(
    `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "is_test" boolean NOT NULL DEFAULT false`,
  )).then(() => undefined).catch((e) => { ready = null; throw e; });
  return ready;
}

/** True unless the user in `idColumn` is a test account (null → true). */
export function notTestUser(idColumn: unknown): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM users tu WHERE tu.id = ${idColumn} AND tu.is_test)`;
}

/** For queries built on the `payments` table. */
export function realPayer(): SQL {
  return notTestUser(payments.payer_user_id);
}

/** For raw SQL that aliases payments as `p`. */
export const REAL_PAYER_P = sql.raw(`NOT EXISTS (SELECT 1 FROM users tu WHERE tu.id = p.payer_user_id AND tu.is_test)`);
