// Speaker chat access, driven by the speakers in the event form.
//
// Every speaker on an event (the main speaker + extra speakers) may have an
// email. Each email gets a portal account (an existing one, or a new guest
// account) linked through event_speakers, which lets them post in the
// event's chat (routes/eventChat.ts). Speakers removed from the form, or
// whose email is cleared, lose chat access for that event. The first time
// someone is linked they get an invite email.
//
// Emails are kept per speaker slot in event_speaker_emails
// (slot 0 = main speaker, 1.. = extra speakers in order) so the form can
// show them again on edit. Created on first use (also migration 0113).

import { and, eq, isNull, notInArray, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { eventSpeakers, events, users } from "../../schema/index.js";
import { ApiError } from "./apiError.js";
import { sendEmail } from "./email.js";

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

let ready: Promise<void> | null = null;
export function ensureSpeakerEmailsTable(): Promise<void> {
  ready ??= db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS "event_speaker_emails" (
      "event_id" uuid NOT NULL REFERENCES "events"("id") ON DELETE CASCADE,
      "slot" integer NOT NULL,
      "email" text NOT NULL,
      PRIMARY KEY ("event_id", "slot")
    );
  `)).then(() => undefined).catch((e) => { ready = null; throw e; });
  return ready;
}

export function cleanSpeakerEmail(v: unknown): string | null {
  const e = String(v ?? "").trim().toLowerCase();
  if (!e) return null;
  if (!EMAIL_RE.test(e)) throw new ApiError(400, `Speaker email "${e}" is not valid`);
  return e;
}

export async function getSpeakerEmails(eventId: string): Promise<Map<number, string>> {
  await ensureSpeakerEmailsTable();
  const rows = (await db.execute(sql`
    SELECT slot, email FROM event_speaker_emails WHERE event_id = ${eventId}::uuid`)) as unknown as Array<{ slot: number; email: string }>;
  return new Map(rows.map((r) => [Number(r.slot), r.email]));
}

// Who currently has chat access for this event.
export async function getSpeakerAccess(eventId: string) {
  return db
    .select({ user_id: users.id, name: users.name, email: users.email, last_login_at: users.last_login_at })
    .from(eventSpeakers)
    .innerJoin(users, eq(users.id, eventSpeakers.user_id))
    .where(eq(eventSpeakers.event_id, eventId));
}

type SlotSpeaker = { slot: number; name: string; email: string | null };

// Saves the emails and makes event_speakers match them exactly.
export async function syncSpeakerAccess(eventId: string, speakers: SlotSpeaker[], addedBy: string | null) {
  await ensureSpeakerEmailsTable();

  const withEmail = speakers.filter((s) => s.email);
  await db.transaction(async (tx) => {
    await tx.execute(sql`DELETE FROM event_speaker_emails WHERE event_id = ${eventId}::uuid`);
    for (const s of withEmail) {
      await tx.execute(sql`
        INSERT INTO event_speaker_emails (event_id, slot, email)
        VALUES (${eventId}::uuid, ${s.slot}, ${s.email})
        ON CONFLICT (event_id, slot) DO UPDATE SET email = EXCLUDED.email`);
    }
  });

  // Find or create an account per email.
  const userIds: string[] = [];
  const newlyLinked: Array<{ id: string; name: string; email: string; created: boolean }> = [];
  for (const s of withEmail) {
    const email = s.email!;
    let [u] = await db.select({ id: users.id, name: users.name, email: users.email }).from(users)
      .where(and(eq(users.email, email), isNull(users.deleted_at))).limit(1);
    let created = false;
    if (!u) {
      [u] = await db.insert(users).values({
        name: s.name || email, email, primary_role: "guest", status: "active",
      }).returning({ id: users.id, name: users.name, email: users.email });
      created = true;
    }
    if (userIds.includes(u.id)) continue;
    userIds.push(u.id);
    const inserted = await db.insert(eventSpeakers)
      .values({ event_id: eventId, user_id: u.id, added_by: addedBy })
      .onConflictDoNothing()
      .returning({ id: eventSpeakers.id });
    if (inserted.length > 0) newlyLinked.push({ ...u, created });
  }

  // Remove access for anyone no longer on the speaker list.
  await db.delete(eventSpeakers).where(and(
    eq(eventSpeakers.event_id, eventId),
    ...(userIds.length ? [notInArray(eventSpeakers.user_id, userIds)] : []),
  ));

  if (newlyLinked.length > 0) {
    const [event] = await db.select({ title: events.title, slug: events.slug, starts_at: events.starts_at, venue: events.venue })
      .from(events).where(eq(events.id, eventId)).limit(1);
    if (event) for (const u of newlyLinked) void sendSpeakerInvite(u, event, u.created);
  }

  return getSpeakerAccess(eventId);
}

// Same wording as the old "Guest speakers" invite.
async function sendSpeakerInvite(
  user: { name: string; email: string },
  event: { title: string; slug: string; starts_at: Date; venue: string | null },
  createdNewUser: boolean,
) {
  const app = process.env.APP_URL ?? "";
  const loginUrl = `${app}/login`;
  const chatUrl = `${app}/events?event=${encodeURIComponent(event.slug)}&chat=1`;
  const when = event.starts_at.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" });
  const where = event.venue ? ` (${event.venue})` : "";
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
  const body = createdNewUser
    ? `Hi ${user.name},\n\nYou've been added as a speaker for "${event.title}" at ICAI Nagpur Branch on ${when}${where}.\n\nAn account has been created for you at ${user.email}. To activate it:\n  1. Open ${loginUrl}\n  2. Click "Sign up" and use this same email — you'll set your password there.\n  3. Once signed in, open ${chatUrl} to post updates, answer questions, and interact with attendees.\n\nThank you for taking the time to speak.\n— ICAI Nagpur Branch`
    : `Hi ${user.name},\n\nYou've been added as a speaker for "${event.title}" at ICAI Nagpur Branch on ${when}${where}.\n\nSign in with your existing account at ${loginUrl} and open ${chatUrl} to post updates and answer attendee questions.\n\nThank you for taking the time to speak.\n— ICAI Nagpur Branch`;
  const html = `<p>Hi ${esc(user.name)},</p>
    <p>You've been added as a <strong>speaker</strong> for <strong>${esc(event.title)}</strong> at ICAI Nagpur Branch on ${when}${esc(where)}.</p>
    ${createdNewUser
      ? `<p>An account has been created for you at <strong>${esc(user.email)}</strong>. To activate it:</p>
         <ol><li>Open <a href="${loginUrl}">${loginUrl}</a></li>
         <li>Click <em>Sign up</em> and use this same email address — you'll set your password there.</li>
         <li>Once signed in, go to <a href="${chatUrl}">the event's chat</a> to post updates, answer questions, and interact with attendees.</li></ol>`
      : `<p>Sign in with your existing account at <a href="${loginUrl}">${loginUrl}</a> and open <a href="${chatUrl}">the event's chat</a> to post updates and answer attendee questions.</p>`}
    <p>Thank you for taking the time to speak.<br/>— ICAI Nagpur Branch</p>`;
  try {
    const r = await sendEmail({ to: user.email, subject: `You're speaking at ${event.title}`, body, html });
    console.log(`[speakerAccess] invite to ${user.email} → ${r.status}`); // eslint-disable-line no-console
  } catch (e) {
    console.warn("[speakerAccess] invite failed", e); // eslint-disable-line no-console
  }
}
