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

-- ════════════════════════════════════════════════════════════════════════
-- PART 2 — hide test accounts EVERYWHERE (dashboard counts, insights,
-- WICASA insights, event seat counts, member/student totals, lists …).
-- Run after part 1. Reversible — see "UNDO PART 2" below. Nothing is
-- removed from the database; rows are only marked deleted_at.
-- ════════════════════════════════════════════════════════════════════════

BEGIN;

-- Remember which registrations we hide, so the undo restores only these.
CREATE TABLE IF NOT EXISTS test_account_hidden_registrations (
  registration_id uuid PRIMARY KEY,
  hidden_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO test_account_hidden_registrations (registration_id)
SELECT r.id FROM event_registrations r
JOIN users u ON u.id = r.user_id
WHERE u.is_test AND r.deleted_at IS NULL
ON CONFLICT DO NOTHING;

-- a. Their event seats (all counts and lists skip deleted registrations).
UPDATE event_registrations r SET deleted_at = now()
FROM users u
WHERE u.id = r.user_id AND u.is_test AND r.deleted_at IS NULL;

-- b. Fix each affected event's seat count.
UPDATE events e SET registered_count = (
  SELECT count(*) FROM event_registrations r
  WHERE r.event_id = e.id AND r.deleted_at IS NULL
    AND r.status NOT IN ('waitlisted', 'cancelled')
)
WHERE e.id IN (
  SELECT r.event_id FROM event_registrations r
  JOIN test_account_hidden_registrations h ON h.registration_id = r.id
);

-- c. The accounts themselves (member/student totals, every user list).
UPDATE users SET deleted_at = now() WHERE is_test AND deleted_at IS NULL;

COMMIT;

-- Check: should return 0 rows.
-- SELECT email FROM users WHERE is_test AND deleted_at IS NULL;

-- ── UNDO PART 2 ───────────────────────────────────────────────────────────
-- BEGIN;
-- UPDATE users SET deleted_at = NULL WHERE is_test;
-- UPDATE event_registrations SET deleted_at = NULL
--   WHERE id IN (SELECT registration_id FROM test_account_hidden_registrations);
-- UPDATE events e SET registered_count = (
--   SELECT count(*) FROM event_registrations r
--   WHERE r.event_id = e.id AND r.deleted_at IS NULL AND r.status NOT IN ('waitlisted', 'cancelled'))
--   WHERE e.id IN (SELECT r.event_id FROM event_registrations r
--                  JOIN test_account_hidden_registrations h ON h.registration_id = r.id);
-- DELETE FROM test_account_hidden_registrations;
-- COMMIT;
