-- Mark dummy/test accounts. Run in the Supabase SQL editor (production DB).
-- Safe to run more than once. Nothing is deleted.
--
-- Effect: the account can't sign in (status inactive) and its payments are
-- left out of the Payments page, totals, finance reports and Excel exports
-- (server/lib/testAccounts.ts).

-- 1. The flag (the server also adds it on start-up; harmless if it exists).
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;

-- 2. Preview — check this list before step 3.
SELECT name, email, primary_role, status, is_test
FROM users
WHERE lower(email) IN (
  'kathaneparth607@gmail.com',
  'mankars081@gmail.com',
  'sahilmankar08@gmail.com',
  'sahilmankar082@gmail.com',
  'lucifer1092001@gmail.com',
  'triptikottewar75@gmail.com',
  'omkottewar19@gmail.com',
  'omkottewar19.02@gmail.com',
  'omkottewar19.2002@gmail.com'
);

-- 3. Mark them.
UPDATE users
SET is_test = true, status = 'inactive', updated_at = now()
WHERE lower(email) IN (
  'kathaneparth607@gmail.com',
  'mankars081@gmail.com',
  'sahilmankar08@gmail.com',
  'sahilmankar082@gmail.com',
  'lucifer1092001@gmail.com',
  'triptikottewar75@gmail.com',
  'omkottewar19@gmail.com',
  'omkottewar19.02@gmail.com',
  'omkottewar19.2002@gmail.com'
);

-- To undo for one account:
-- UPDATE users SET is_test = false, status = 'active', updated_at = now() WHERE lower(email) = 'someone@example.com';

-- See all test accounts:
-- SELECT name, email, status FROM users WHERE is_test ORDER BY name;
