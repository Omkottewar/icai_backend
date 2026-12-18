// Separate seat limits for members and non-members (event_payment_options
// member_capacity / non_member_capacity). Either can be null = no separate
// limit; the event's overall `capacity` still applies on top.
//
// "Non-member" = the same rule the fee uses (lib/memberStatus.ts): no ICAI
// membership number on file AND a guest / employer / employee account.
// Everyone else counts against the member pool.
//
// Callers pass the transaction they already hold (with the event row
// locked FOR UPDATE where they lock it), so two bookings can't both take
// the last member seat.
import { sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { getEventOptions } from "./eventOptions.js";

type Exec = { execute: (q: any) => Promise<any> };

export interface SeatPools {
  memberCapacity: number | null;
  nonMemberCapacity: number | null;
  members: number;        // seats taken by members now
  nonMembers: number;     // seats taken by everyone else now
  memberLeft: number | null;
  nonMemberLeft: number | null;
}

export interface PoolCheck {
  ok: boolean;
  code?: "member_seats_full" | "non_member_seats_full";
  message?: string;
  pools: SeatPools | null;
}

const ACTIVE = sql`('registered','attended','no_show')`;
// Row is a non-member: no membership number and a non-member account type.
const NON_MEMBER_SQL = sql`(mp.user_id IS NULL AND u.primary_role IN ('guest','employer','employee','non_member'))`;

/** Current pool usage for one event; null when the event has no separate limits. */
export async function seatPools(eventId: string, ex: Exec = db): Promise<SeatPools | null> {
  const o = await getEventOptions(eventId);
  if (o.member_capacity == null && o.non_member_capacity == null) return null;
  const [r] = (await ex.execute(sql`
    SELECT
      count(*) FILTER (WHERE NOT (${NON_MEMBER_SQL}))::int AS members,
      count(*) FILTER (WHERE ${NON_MEMBER_SQL})::int       AS non_members
    FROM event_registrations er
    JOIN users u ON u.id = er.user_id
    LEFT JOIN member_profiles mp ON mp.user_id = er.user_id AND mp.deleted_at IS NULL
    WHERE er.event_id = ${eventId}::uuid AND er.deleted_at IS NULL AND er.status IN ${ACTIVE}`)) as unknown as Array<{ members: number; non_members: number }>;
  const members = Number(r?.members ?? 0);
  const nonMembers = Number(r?.non_members ?? 0);
  return {
    memberCapacity: o.member_capacity,
    nonMemberCapacity: o.non_member_capacity,
    members, nonMembers,
    memberLeft: o.member_capacity == null ? null : Math.max(0, o.member_capacity - members),
    nonMemberLeft: o.non_member_capacity == null ? null : Math.max(0, o.non_member_capacity - nonMembers),
  };
}

/** Split user ids into members and non-members (same rule as the fee). */
export async function splitByMembership(userIds: string[], ex: Exec = db): Promise<{ members: number; nonMembers: number }> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return { members: 0, nonMembers: 0 };
  const [r] = (await ex.execute(sql`
    SELECT count(*) FILTER (WHERE ${NON_MEMBER_SQL})::int AS n
    FROM users u
    LEFT JOIN member_profiles mp ON mp.user_id = u.id AND mp.deleted_at IS NULL
    WHERE u.id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`)) as unknown as Array<{ n: number }>;
  const nonMembers = Number(r?.n ?? 0);
  return { members: ids.length - nonMembers, nonMembers };
}

/** Would booking these seat holders go over the member / non-member limit? */
export async function checkSeatPools(eventId: string, holderIds: string[], ex: Exec = db): Promise<PoolCheck> {
  const pools = await seatPools(eventId, ex);
  if (!pools) return { ok: true, pools: null };
  const want = await splitByMembership(holderIds, ex);
  if (pools.memberLeft != null && want.members > pools.memberLeft) {
    return {
      ok: false, code: "member_seats_full", pools,
      message: pools.memberLeft <= 0
        ? `All ${pools.memberCapacity} member seats are booked. Use 'Join waitlist' instead.`
        : `Only ${pools.memberLeft} member seat${pools.memberLeft === 1 ? "" : "s"} left.`,
    };
  }
  if (pools.nonMemberLeft != null && want.nonMembers > pools.nonMemberLeft) {
    return {
      ok: false, code: "non_member_seats_full", pools,
      message: pools.nonMemberLeft <= 0
        ? `All ${pools.nonMemberCapacity} non-member seats are booked. Use 'Join waitlist' instead.`
        : `Only ${pools.nonMemberLeft} non-member seat${pools.nonMemberLeft === 1 ? "" : "s"} left.`,
    };
  }
  return { ok: true, pools };
}
