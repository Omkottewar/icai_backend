-- Reading room redesign: online deposit link, gate attendance, guard role.
-- Also applied on first use by server/lib/readingRoom.ts (ensureReadingRoomExtras).
ALTER TABLE "reading_room_deposits" ADD COLUMN IF NOT EXISTS "payment_id" uuid;

CREATE TABLE IF NOT EXISTS "reading_room_attendance" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "booking_id" uuid REFERENCES "reading_room_bookings"("id") ON DELETE SET NULL,
  "room_id" uuid REFERENCES "reading_rooms"("id") ON DELETE SET NULL,
  "visit_date" date NOT NULL,
  "entered_at" timestamptz NOT NULL DEFAULT now(),
  "marked_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "without_pass" boolean NOT NULL DEFAULT false,
  "note" text
);
CREATE UNIQUE INDEX IF NOT EXISTS "reading_room_attendance_user_day_uq"
  ON "reading_room_attendance" ("user_id", "visit_date");
CREATE INDEX IF NOT EXISTS "reading_room_attendance_day_idx"
  ON "reading_room_attendance" ("visit_date", "entered_at" DESC);

INSERT INTO "roles" ("code", "name", "scope", "singleton_per_scope", "description")
VALUES ('reading_room_guard', 'Reading room gate staff', 'global', false,
        'Marks student entry at the reading room gate (/reading-room/gate).')
ON CONFLICT ("code") DO NOTHING;
