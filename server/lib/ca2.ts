// CA 2.0 — the branch's activities programme (sports, music, wellness …),
// run by the Fellowship Committee. Everything for the /ca2-vision page:
//
//   • event_activities   event_id → activity group (set on the event form;
//                        guessed from the title when not set)
//   • ca2_interests      which activity groups a member wants alerts for
//   • ca2_event_alerts   events already announced to interested members
//
// Tables are created at boot (same pattern as eventOptions.ts) and read with
// raw SQL, so nothing breaks on a database that doesn't have them yet.

import { sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { sendEmail } from "./email.js";
import { storage } from "./storage.js";

export const CA2_COMMITTEE_CODE = "FELLOWSHIP";
// Gallery albums are tagged with a free-text committee name.
const ALBUM_TAGS = ["fellowship", "ca 2.0", "ca2", "fellowship committee"];

export const ACTIVITIES = [
  { key: "sports",   label: "Sports",                  hint: "Cricket, badminton, running, indoor games" },
  { key: "music",    label: "Music & Jamming",         hint: "Baithak, jamming, karaoke, concerts" },
  { key: "wellness", label: "Wellness",                hint: "Yoga, fitness, health camps" },
  { key: "arts",     label: "Arts & Culture",          hint: "Drama, dance, photography, quizzes" },
  { key: "outdoors", label: "Outdoors",                hint: "Treks, cycling, picnics, trips" },
  { key: "social",   label: "Social & Get-togethers",  hint: "Meet-ups, celebrations, festivals" },
] as const;
export type ActivityKey = typeof ACTIVITIES[number]["key"];
const KEYS = new Set<string>(ACTIVITIES.map((a) => a.key));

export function cleanActivity(v: unknown): ActivityKey | null {
  const s = String(v ?? "").trim().toLowerCase();
  return KEYS.has(s) ? (s as ActivityKey) : null;
}

// Best guess from the title/description when the admin hasn't picked one.
const GUESS: Array<[ActivityKey, RegExp]> = [
  ["sports",   /\b(cricket|capl|badminton|football|volleyball|tennis|table tennis|kabaddi|chess|carrom|marathon|run|running|sports?|tournament|athletics|swimming|box cricket|pickleball)\b/i],
  ["music",    /\b(music|jamming|baithak|singing|karaoke|concert|band|antakshari|musical|gaana|sur)\b/i],
  ["wellness", /\b(yoga|fitness|health|meditation|wellness|zumba|walkathon|wellbeing|well-being|diet|mindfulness)\b/i],
  ["outdoors", /\b(trek|trekking|hike|hiking|cycling|cyclothon|trip|picnic|tour|camp|camping|safari|excursion)\b/i],
  ["arts",     /\b(drama|theatre|theater|art|arts|painting|photography|dance|cultural|poetry|quiz|talent|standup|stand-up|movie|film)\b/i],
];
export function guessActivity(title: string, description?: string | null): ActivityKey {
  const text = `${title} ${description ?? ""}`;
  for (const [k, re] of GUESS) if (re.test(title)) return k;
  for (const [k, re] of GUESS) if (re.test(text)) return k;
  return "social";
}

let ensured: Promise<void> | null = null;
export function ensureCa2Tables(): Promise<void> {
  if (!ensured) {
    ensured = (async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS event_activities (
          event_id   uuid PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
          activity   text NOT NULL,
          updated_at timestamptz NOT NULL DEFAULT now()
        )`);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS ca2_interests (
          user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          activity   text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (user_id, activity)
        )`);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS ca2_state (
          key   text PRIMARY KEY,
          value text,
          updated_at timestamptz NOT NULL DEFAULT now()
        )`);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS ca2_event_alerts (
          event_id   uuid PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
          sent_at    timestamptz NOT NULL DEFAULT now(),
          recipients int NOT NULL DEFAULT 0
        )`);
    })().catch((e) => { ensured = null; throw e; });
  }
  return ensured;
}

// ─── Activity on an event (admin form) ───────────────────────────────────
export async function getEventActivity(eventId: string): Promise<ActivityKey | null> {
  await ensureCa2Tables();
  const [r] = (await db.execute(sql`SELECT activity FROM event_activities WHERE event_id = ${eventId}::uuid`)) as unknown as Array<{ activity: string }>;
  return cleanActivity(r?.activity);
}

/** undefined = leave as is, null/"" = clear, key = set. */
export async function setEventActivity(eventId: string, raw: unknown): Promise<ActivityKey | null> {
  await ensureCa2Tables();
  if (raw === undefined) return getEventActivity(eventId);
  const a = cleanActivity(raw);
  if (!a) {
    await db.execute(sql`DELETE FROM event_activities WHERE event_id = ${eventId}::uuid`);
    return null;
  }
  await db.execute(sql`
    INSERT INTO event_activities (event_id, activity) VALUES (${eventId}::uuid, ${a})
    ON CONFLICT (event_id) DO UPDATE SET activity = EXCLUDED.activity, updated_at = now()`);
  return a;
}

// ─── Page data ───────────────────────────────────────────────────────────
type EvRow = { id: string; slug: string; title: string; description: string | null; starts_at: Date; ends_at: Date | null; activity: string | null };

const fileUrl = (p: string | null) => (p ? storage().url(p) : null);

/** Everything the CA 2.0 page needs besides the event list itself. */
export async function ca2Overview(loggedIn: boolean) {
  await ensureCa2Tables();

  // All Fellowship events (published or done), newest first.
  const evs = (await db.execute(sql`
    SELECT e.id, e.slug, e.title, e.description, e.starts_at, e.ends_at, ea.activity
    FROM events e
    JOIN committees c ON c.id = e.committee_id
    LEFT JOIN event_activities ea ON ea.event_id = e.id
    WHERE c.code = ${CA2_COMMITTEE_CODE} AND e.deleted_at IS NULL
      AND e.status IN ('published', 'completed')
    ORDER BY e.starts_at DESC`)) as unknown as EvRow[];

  const activityByEvent: Record<string, ActivityKey> = {};
  for (const e of evs) activityByEvent[e.id] = cleanActivity(e.activity) ?? guessActivity(e.title, e.description);

  // Numbers strip — this financial year (Apr–Mar, IST).
  const now = new Date();
  const ist = new Date(now.getTime() + 5.5 * 3600_000);
  const fyStartYear = ist.getUTCMonth() >= 3 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
  const fyStart = new Date(Date.UTC(fyStartYear, 3, 1) - 5.5 * 3600_000);
  const fyEvents = evs.filter((e) => new Date(e.starts_at) >= fyStart);
  const [part] = (await db.execute(sql`
    SELECT count(DISTINCT r.user_id)::int AS people,
           count(*) FILTER (WHERE r.status = 'attended')::int AS checkins
    FROM event_registrations r
    JOIN events e ON e.id = r.event_id
    JOIN committees c ON c.id = e.committee_id
    WHERE c.code = ${CA2_COMMITTEE_CODE} AND e.deleted_at IS NULL AND r.deleted_at IS NULL
      AND r.status IN ('registered', 'attended')
      AND e.starts_at >= ${fyStart.toISOString()}::timestamptz`)) as unknown as Array<{ people: number; checkins: number }>;
  const [interested] = (await db.execute(sql`SELECT count(DISTINCT user_id)::int AS n FROM ca2_interests`)) as unknown as Array<{ n: number }>;
  const stats = {
    fy_label: `${fyStartYear}-${String((fyStartYear + 1) % 100).padStart(2, "0")}`,
    events_this_year: fyEvents.length,
    participants_this_year: part?.people ?? 0,
    activity_groups: new Set(Object.values(activityByEvent)).size,
    members_interested: interested?.n ?? 0,
  };

  // Highlights — gallery albums tagged Fellowship / CA 2.0, or linked to a
  // Fellowship event. Visibility rules as on the public gallery.
  const vis = loggedIn ? sql`('public','members')` : sql`('public')`;
  const albums = (await db.execute(sql`
    SELECT a.id, a.title, a.occurred_on, a.event_id,
           f.storage_path AS cover_path, f.medium_path AS cover_medium_path,
           (SELECT count(*)::int FROM gallery_photos p WHERE p.album_id = a.id) AS photo_count
    FROM gallery_albums a
    LEFT JOIN files f ON f.id = a.cover_file_id
    WHERE a.hidden = false AND a.visibility IN ${vis}
      AND (lower(coalesce(a.committee_tag, '')) IN (${sql.join(ALBUM_TAGS.map((t) => sql`${t}`), sql`, `)})
           OR a.event_id IN (SELECT e.id FROM events e JOIN committees c ON c.id = e.committee_id WHERE c.code = ${CA2_COMMITTEE_CODE}))
    ORDER BY a.occurred_on DESC NULLS LAST, a.created_at DESC
    LIMIT 8`)) as unknown as Array<{ id: string; title: string; occurred_on: string | null; event_id: string | null; cover_path: string | null; cover_medium_path: string | null; photo_count: number }>;
  const highlights = albums.map((a) => ({
    id: a.id,
    title: a.title,
    occurred_on: a.occurred_on,
    event_id: a.event_id,
    photo_count: a.photo_count,
    cover_url: fileUrl(a.cover_medium_path) ?? fileUrl(a.cover_path),
  }));

  return {
    activities: ACTIVITIES,
    activity_by_event: activityByEvent,
    stats,
    highlights,
  };
}

// ─── Member interests ────────────────────────────────────────────────────
export async function getInterests(userId: string): Promise<ActivityKey[]> {
  await ensureCa2Tables();
  const rows = (await db.execute(sql`SELECT activity FROM ca2_interests WHERE user_id = ${userId}::uuid`)) as unknown as Array<{ activity: string }>;
  return rows.map((r) => cleanActivity(r.activity)).filter((a): a is ActivityKey => !!a);
}

export async function setInterests(userId: string, raw: unknown): Promise<ActivityKey[]> {
  await ensureCa2Tables();
  const list = Array.isArray(raw) ? Array.from(new Set(raw.map(cleanActivity).filter((a): a is ActivityKey => !!a))) : [];
  await db.transaction(async (tx) => {
    await tx.execute(sql`DELETE FROM ca2_interests WHERE user_id = ${userId}::uuid`);
    for (const a of list) {
      await tx.execute(sql`INSERT INTO ca2_interests (user_id, activity) VALUES (${userId}::uuid, ${a}) ON CONFLICT DO NOTHING`);
    }
  });
  return list;
}

// ─── New-event alerts ────────────────────────────────────────────────────
// Every 15 minutes: any newly published, upcoming Fellowship event that
// hasn't been announced yet → email the members interested in its
// activity group. Each event is "claimed" with an insert before sending, so
// two machines can never announce the same event. The very first run only
// marks the events already live as announced, so turning this on doesn't
// email about old events.

const appUrl = () => (process.env.APP_URL ?? "http://localhost:5173").replace(/\/$/, "");

function fmtWhen(d: Date) {
  return new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
}

export async function sendCa2Alerts(): Promise<{ events: number; emails: number }> {
  await ensureCa2Tables();
  {
    const [started] = (await db.execute(sql`SELECT 1 AS ok FROM ca2_state WHERE key = 'alerts_started'`)) as unknown as unknown[];
    const fresh = (await db.execute(sql`
      SELECT e.id, e.slug, e.title, e.description, e.starts_at, e.venue, e.mode, ea.activity
      FROM events e
      JOIN committees c ON c.id = e.committee_id
      LEFT JOIN event_activities ea ON ea.event_id = e.id
      WHERE c.code = ${CA2_COMMITTEE_CODE} AND e.deleted_at IS NULL
        AND e.status = 'published' AND e.starts_at > now()
        AND NOT EXISTS (SELECT 1 FROM ca2_event_alerts x WHERE x.event_id = e.id)
      ORDER BY e.starts_at ASC`)) as unknown as Array<EvRow & { venue: string | null; mode: string }>;

    if (!started) {
      // First run: everything live now counts as already announced.
      for (const e of fresh) await db.execute(sql`INSERT INTO ca2_event_alerts (event_id, recipients) VALUES (${e.id}::uuid, 0) ON CONFLICT DO NOTHING`);
      await db.execute(sql`INSERT INTO ca2_state (key, value) VALUES ('alerts_started', now()::text) ON CONFLICT DO NOTHING`);
      return { events: 0, emails: 0 };
    }

    let emails = 0;
    for (const e of fresh) {
      const activity = cleanActivity(e.activity) ?? guessActivity(e.title, e.description);
      const label = ACTIVITIES.find((a) => a.key === activity)?.label ?? "CA 2.0";
      // Claim the event first so a crash never sends twice.
      const claimed = (await db.execute(sql`INSERT INTO ca2_event_alerts (event_id) VALUES (${e.id}::uuid) ON CONFLICT DO NOTHING RETURNING event_id`)) as unknown as unknown[];
      if (!claimed.length) continue;
      const people = (await db.execute(sql`
        SELECT u.email, u.name FROM ca2_interests i
        JOIN users u ON u.id = i.user_id
        WHERE i.activity = ${activity} AND u.deleted_at IS NULL AND u.status = 'active'
          AND u.notify_email IS NOT FALSE AND coalesce(u.email, '') <> ''`)) as unknown as Array<{ email: string; name: string | null }>;
      const link = `${appUrl()}/events?event=${encodeURIComponent(e.slug)}`;
      const where = e.mode === "online" ? "Online" : (e.venue || "");
      let sent = 0;
      for (const p of people) {
        const name = (p.name || "Member").replace(/^CA\.?\s+/i, "").replace(/[<>&]/g, "");
        const r = await sendEmail({
          to: p.email,
          subject: `CA 2.0 · ${label}: ${e.title}`,
          body:
            `Dear ${name},\n\nA new CA 2.0 ${label.toLowerCase()} event is open:\n\n` +
            `${e.title}\n${fmtWhen(e.starts_at)}${where ? ` · ${where}` : ""}\n\n` +
            `Details and registration: ${link}\n\n` +
            `You're getting this because you chose "${label}" on the CA 2.0 page. ` +
            `To change what you hear about, visit ${appUrl()}/ca2-vision\n\nFellowship Committee, ICAI Nagpur Branch`,
        }).catch(() => ({ status: "failed" as const }));
        if (r.status === "sent") sent++;
      }
      emails += sent;
      await db.execute(sql`UPDATE ca2_event_alerts SET recipients = ${sent}, sent_at = now() WHERE event_id = ${e.id}::uuid`);
    }
    return { events: fresh.length, emails };
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
export function startCa2AlertsCron() {
  if (timer || (process.env.CA2_ALERTS ?? "").trim() === "0") return;
  const run = () => sendCa2Alerts()
    .then((r) => { if (r.emails) console.log(`[ca2Alerts] ${r.events} event(s), ${r.emails} email(s)`); }) // eslint-disable-line no-console
    .catch((e) => console.error("[ca2Alerts] failed:", e instanceof Error ? e.message : e)); // eslint-disable-line no-console
  setTimeout(run, 60_000);
  timer = setInterval(run, 15 * 60_000);
}
