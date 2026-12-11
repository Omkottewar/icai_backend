-- Test (dummy) accounts: hidden from payments/finance reports and blocked
-- from signing in. See server/lib/testAccounts.ts.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "is_test" boolean NOT NULL DEFAULT false;
