-- CA Benevolent Fund contributions (online via SabPaisa, or recorded by the
-- treasurer). Paid rows with show_publicly and not hidden appear on the
-- public contributors list. Also created on first use by
-- server/routes/cabfContributions.ts.
CREATE TABLE IF NOT EXISTS "cabf_contributions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "payment_id" uuid REFERENCES "payments"("id") ON DELETE SET NULL,
  "name" text NOT NULL,
  "email" text,
  "phone" text,
  "mrn" text,
  "amount_paise" integer NOT NULL CHECK ("amount_paise" > 0),
  "show_publicly" boolean NOT NULL DEFAULT true,
  "hidden" boolean NOT NULL DEFAULT false,
  "status" text NOT NULL DEFAULT 'pending',
  "source" text NOT NULL DEFAULT 'online',
  "note" text,
  "paid_at" timestamptz,
  "created_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "cabf_contributions_public_idx"
  ON "cabf_contributions" ("status", "paid_at" DESC);
