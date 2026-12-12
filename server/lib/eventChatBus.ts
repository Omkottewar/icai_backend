// Cross-machine fan-out for the event chat.
//
// The room manager (eventChatRooms.ts) only knows the sockets on THIS
// machine. On Fly we run several machines behind one URL, so Alice can
// be connected to machine 1 while Bob is on machine 2 — without this
// bus, Bob would never get Alice's message live (only after a reload or
// the 25s safety-net refresh).
//
// We use Postgres LISTEN/NOTIFY (no extra service needed):
//   • broadcast() on any machine → NOTIFY event_chat '<frame>'
//   • every machine LISTENs and delivers frames from OTHER machines to
//     its own local sockets.
//
// LISTEN needs a session connection. Supabase's transaction pooler
// (port 6543) doesn't support it, so we use CHAT_PUBSUB_DATABASE_URL if
// set, otherwise the same URL on port 5432 (Supabase session pooler).
// If the bus can't connect, chat keeps working machine-locally and we
// log one line.
//
// NOTIFY payloads are capped at ~8000 bytes; a 4000-character Marathi
// message can be 12KB, so frames are split into chunks and re-joined on
// the receiving side. All chunks go through one dedicated connection so
// they arrive in order.

import postgres from "postgres";
import { randomUUID } from "node:crypto";

const CHANNEL = "event_chat";
const CHUNK = 7500; // chars per NOTIFY piece (ASCII after escaping) — under the 8000-byte cap
const INSTANCE = process.env.FLY_MACHINE_ID || randomUUID();

type Deliver = (eventId: string, payload: unknown) => void;

let pub: postgres.Sql | null = null;
let ready = false;
let status = "not started";

// Shown on /api/health so you can check the bus without digging in logs.
export function chatBusStatus(): string { return status; }
let deliver: Deliver | null = null;
const partial = new Map<string, { parts: string[]; got: number; at: number }>();

function busUrl(): string | null {
  if (process.env.CHAT_PUBSUB_DATABASE_URL) return process.env.CHAT_PUBSUB_DATABASE_URL;
  const url = process.env.DATABASE_URL ?? process.env.SUPABASE_URL;
  if (!url) return null;
  return url.replace(/:6543\//, ":5432/").replace(/([?&])pgbouncer=true&?/, "$1");
}

export async function startEventChatBus(onRemote: Deliver): Promise<void> {
  deliver = onRemote;
  const url = busUrl();
  if (!url) { status = "off: no database URL"; return; }
  status = "connecting";
  try {
    const listener = postgres(url, { max: 1, prepare: false, connect_timeout: 10, idle_timeout: 0, onnotice: () => {} });
    pub = postgres(url, { max: 1, prepare: false, connect_timeout: 10, idle_timeout: 0, onnotice: () => {} });
    await listener.listen(CHANNEL, onNotify, () => { ready = true; status = "on"; });
    status = "on";
    // eslint-disable-next-line no-console
    console.log(`[chat-bus] cross-machine chat delivery on (instance ${INSTANCE.slice(0, 8)})`);
  } catch (err) {
    ready = false;
    status = "failed (see [chat-bus] in logs)"; // public endpoint — keep DB details out
    // eslint-disable-next-line no-console
    console.warn("[chat-bus] could not start — chat will only reach users on this machine:", (err as Error).message);
  }
}

// Send a frame to the other machines. Fire-and-forget.
export function publishEventChat(eventId: string, payload: unknown): void {
  if (!pub || !ready) return;
  // Escape non-ASCII so 1 char == 1 byte, then cut into fixed-size pieces.
  const json = JSON.stringify({ e: eventId, p: payload })
    .replace(/[\u0080-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  const id = randomUUID().slice(0, 8);
  const n = Math.ceil(json.length / CHUNK);
  const sql = pub;
  void (async () => {
    try {
      for (let i = 0; i < n; i += 1) {
        // "<instance>|<id>|<i>|<n>|<piece>"
        await sql.notify(CHANNEL, `${INSTANCE}|${id}|${i}|${n}|${json.slice(i * CHUNK, (i + 1) * CHUNK)}`);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn("[chat-bus] publish failed:", (err as Error).message);
    }
  })();
}

function onNotify(raw: string): void {
  try {
    const parts = raw.split("|");
    if (parts.length < 5) return;
    const m = { o: parts[0], id: parts[1], i: Number(parts[2]), n: Number(parts[3]), d: parts.slice(4).join("|") };
    let json: string;
    if (m.n === 1) {
      json = m.d;
    } else {
      const key = `${m.o}:${m.id}`;
      const slot = partial.get(key) ?? { parts: new Array(m.n).fill(""), got: 0, at: Date.now() };
      if (!slot.parts[m.i]) { slot.parts[m.i] = m.d; slot.got += 1; }
      partial.set(key, slot);
      if (slot.got < m.n) return;
      partial.delete(key);
      json = slot.parts.join("");
    }
    const { e, p } = JSON.parse(json);
    deliver?.(e, p);
  } catch { /* malformed — ignore */ }
  // Drop half-received frames older than a minute.
  if (partial.size) {
    const cutoff = Date.now() - 60_000;
    for (const [k, v] of partial) if (v.at < cutoff) partial.delete(k);
  }
}
