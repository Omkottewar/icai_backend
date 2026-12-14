// Who may open an event's chat (REST + WebSocket):
//   • registered attendees (a confirmed seat — not waitlisted or cancelled),
//   • the event's speakers (event_speakers — added from the speaker emails
//     in the event form), even if they never registered,
//   • admins and MCM members — every event's chat,
//   • the branch chairman and the chairman of the event's committee —
//     so organisers can watch and moderate without booking a seat.
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../../db/client.js";
import { eventRegistrations, eventSpeakers, events, users } from "../../schema/index.js";
import { loadUserPermissions } from "../auth/permissions.js";

export async function canAccessEventChat(userId: string, eventId: string): Promise<boolean> {
  const [reg] = await db.select({ id: eventRegistrations.id }).from(eventRegistrations)
    .where(and(
      eq(eventRegistrations.user_id, userId),
      eq(eventRegistrations.event_id, eventId),
      isNull(eventRegistrations.deleted_at),
      inArray(eventRegistrations.status, ["registered", "attended"]),
    )).limit(1);
  if (reg) return true;

  const [speaker] = await db.select({ id: eventSpeakers.id }).from(eventSpeakers)
    .where(and(eq(eventSpeakers.event_id, eventId), eq(eventSpeakers.user_id, userId))).limit(1);
  if (speaker) return true;

  // Main account type admin / MCM (even without a role assignment).
  const [u] = await db.select({ primary_role: users.primary_role }).from(users)
    .where(eq(users.id, userId)).limit(1);
  if (u?.primary_role === "admin" || u?.primary_role === "mcm") return true;

  const perms = await loadUserPermissions(userId);
  if (perms.isAdmin || perms.isMcm || perms.isBranchChairman) return true;
  if (perms.committeeChairmanOf.length > 0) {
    const [ev] = await db.select({ committee_id: events.committee_id }).from(events)
      .where(eq(events.id, eventId)).limit(1);
    if (ev?.committee_id && perms.committeeChairmanOf.includes(ev.committee_id)) return true;
  }
  return false;
}
