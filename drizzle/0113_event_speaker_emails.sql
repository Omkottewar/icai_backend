-- Speaker emails per speaker slot (0 = main speaker, 1.. = extra speakers).
-- Each email gets chat access to the event via event_speakers.
-- Also created on first use by server/lib/eventSpeakerAccess.ts.
CREATE TABLE IF NOT EXISTS "event_speaker_emails" (
  "event_id" uuid NOT NULL REFERENCES "events"("id") ON DELETE CASCADE,
  "slot" integer NOT NULL,
  "email" text NOT NULL,
  PRIMARY KEY ("event_id", "slot")
);
