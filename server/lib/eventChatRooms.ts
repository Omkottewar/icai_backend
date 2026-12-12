// In-memory room manager for the event chat WebSocket fan-out.
//
// Tracks every live WebSocket grouped by event_id PLUS the userId behind
// each socket. REST and WS both push messages through `broadcast(eventId,
// payload)` — REST writes hit the DB first, then call this so other
// clients see the new row without polling.
//
// Memory only — surviving a restart is not required: clients reconnect
// and re-fetch the last N messages over REST on reload.
//
// Multiple machines: broadcast() also publishes through eventChatBus
// (Postgres LISTEN/NOTIFY) so users on other Fly machines get the frame.

import type { WebSocket } from "ws";
import { publishEventChat } from "./eventChatBus.js";

type EventId = string;
interface Member { ws: WebSocket; userId: string; }

const ROOMS = new Map<EventId, Set<Member>>();

export function joinRoom(eventId: EventId, ws: WebSocket, userId: string): void {
  let room = ROOMS.get(eventId);
  if (!room) {
    room = new Set();
    ROOMS.set(eventId, room);
  }
  // A user reconnecting before their old socket's 'close' fires would
  // otherwise leave the stale member in the room. Drop any prior
  // entries for this userId whose socket is already CLOSED/CLOSING —
  // active duplicates (genuine multi-tab) are kept. Both presence
  // (roomSize) and getOnlineUserIds rely on this to avoid double-counts.
  for (const m of room) {
    if (m.userId === userId && (m.ws.readyState === 2 /* CLOSING */ || m.ws.readyState === 3 /* CLOSED */)) {
      room.delete(m);
    }
  }
  room.add({ ws, userId });
}

export function leaveRoom(eventId: EventId, ws: WebSocket): void {
  const room = ROOMS.get(eventId);
  if (!room) return;
  for (const m of room) {
    if (m.ws === ws) { room.delete(m); break; }
  }
  if (room.size === 0) ROOMS.delete(eventId);
}

// Deliver to this machine's sockets AND (via eventChatBus) to every other
// machine's sockets. Presence frames stay local — each machine only knows
// its own count, so forwarding them would make the "online" pill jump.
export function broadcast(eventId: EventId, payload: unknown): void {
  const type = (payload as { type?: string } | null)?.type;
  if (type !== "presence" && type !== "hello") publishEventChat(eventId, payload);
  broadcastLocal(eventId, payload);
}

// Local-only delivery — also used for frames arriving from other machines.
export function broadcastLocal(eventId: EventId, payload: unknown): void {
  const room = ROOMS.get(eventId);
  if (!room) return;
  const text = JSON.stringify(payload);
  for (const m of room) {
    // OPEN === 1. Skip CONNECTING / CLOSING / CLOSED to avoid throws.
    if (m.ws.readyState === 1) {
      try { m.ws.send(text); } catch { /* drop on the floor — the close handler will sweep it */ }
    }
  }
}

export function roomSize(eventId: EventId): number {
  return ROOMS.get(eventId)?.size ?? 0;
}

// Distinct userIds currently connected to the room. Used by @here to
// scope a fan-out mention to "everyone with the tab open right now"
// instead of every registered attendee.
export function getOnlineUserIds(eventId: EventId): string[] {
  const room = ROOMS.get(eventId);
  if (!room) return [];
  const set = new Set<string>();
  for (const m of room) set.add(m.userId);
  return Array.from(set);
}
