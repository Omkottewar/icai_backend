// One-click "Pay now" links for pay-at-venue bookings.
//
// Members who chose "Pay at venue" (most without a login) get an email with
// a personal link: /pay/venue?t=<token>. The token names one pay-at-venue
// payment row, so the link only ever shows and pays that booking. No login
// needed. Paying it settles the booking exactly like the dashboard's
// "Pay now" (see createVenueOnlinePayment / settleVenueDueInTx).

import { createHash } from "node:crypto";
import jwt from "jsonwebtoken";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../../db/client.js";
import { events, payments, users } from "../../schema/index.js";
import { activeVenueSeats, amountForSeats } from "./payAtVenue.js";

const TTL_SECONDS = 10 * 24 * 60 * 60;

function secret(): string {
  const base = process.env.JWT_SECRET;
  if (!base || base.length < 32) throw new Error("JWT_SECRET is missing or too short (need ≥ 32 chars).");
  return createHash("sha256").update(`${base}:venue-pay-link`).digest("hex");
}

export function signVenuePayToken(venuePaymentId: string): string {
  return jwt.sign({ typ: "venuepay" }, secret(), { subject: venuePaymentId, expiresIn: TTL_SECONDS });
}

export function verifyVenuePayToken(token: string): string | null {
  try {
    const c = jwt.verify(token, secret()) as jwt.JwtPayload;
    return c.typ === "venuepay" && typeof c.sub === "string" ? c.sub : null;
  } catch {
    return null;
  }
}

export type VenueLinkState = "due" | "paid_online" | "collected" | "closed";

/** What the /pay/venue page shows for a link. */
export async function venueLinkDetails(venuePaymentId: string) {
  const [p] = await db.select().from(payments).where(eq(payments.id, venuePaymentId)).limit(1);
  if (!p || p.provider !== "pay_at_venue" || !p.ref_id) return null;
  const [e] = await db.select({ title: events.title, slug: events.slug, starts_at: events.starts_at, venue: events.venue, status: events.status })
    .from(events).where(and(eq(events.id, p.ref_id), isNull(events.deleted_at))).limit(1);
  const [u] = p.payer_user_id
    ? await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, p.payer_user_id)).limit(1)
    : [];
  const seats = await activeVenueSeats(p.id);
  const meta = (p.metadata ?? {}) as Record<string, unknown>;
  let state: VenueLinkState = "closed";
  if (p.status === "pending") state = e && e.status === "published" && new Date(e.starts_at) > new Date() && seats.length > 0 ? "due" : "closed";
  else if (p.status === "success") state = "collected";
  else if (meta.paid_online_payment_id) state = "paid_online";
  return {
    state,
    // What paying online now would charge (seats cancelled since aren't).
    amount_paise: seats.length ? amountForSeats(p, seats) : p.amount_paise,
    seats: seats.length,
    payer: { name: u?.name ?? null, email: u?.email ?? null },
    event: e ? { title: e.title, slug: e.slug, starts_at: e.starts_at, venue: e.venue } : null,
    payer_user_id: p.payer_user_id,
  };
}
