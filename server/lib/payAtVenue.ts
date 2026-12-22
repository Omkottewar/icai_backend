// "Pay at venue" for paid events.
//
// When a member's online payment fails or is cancelled, they can still book
// if the event allows it: the seat is confirmed at once and a new payment
// row (provider 'pay_at_venue', status 'pending') records the amount due.
// The treasurer marks it paid at the event (admin payments page).
//
// The per-event switch lives in lib/eventOptions.ts.

import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { events, eventRegistrations, payments, users } from "../../schema/index.js";
import { ApiError } from "./apiError.js";
import { notifyAsync } from "./notify.js";
import { getEventOptions, setEventOptions } from "./eventOptions.js";
import { checkSeatPools } from "./seatPools.js";

export async function getPayAtVenue(eventId: string): Promise<boolean> {
  return (await getEventOptions(eventId)).pay_at_venue;
}

export async function setPayAtVenue(eventId: string, on: boolean): Promise<void> {
  await setEventOptions(eventId, { pay_at_venue: on });
}

// Book the seats of a failed online payment as "pay at venue".
// Returns the new payment row id.
export async function bookPayAtVenue(failedPaymentId: string): Promise<{ payment_id: string; seats: number }> {
  const [failed] = await db.select().from(payments).where(eq(payments.id, failedPaymentId)).limit(1);
  if (!failed || failed.purpose !== "event_registration" || !failed.ref_id) throw new ApiError(404, "Payment not found");
  // A failed "pay online instead" attempt — the seats are already booked
  // (at the venue), so there's nothing new to book.
  if ((failed.metadata as Record<string, unknown> | null)?.settles_venue_payment_id) {
    throw new ApiError(400, "Your seat is still booked — you can pay at the venue, or try paying online again from your dashboard.");
  }
  if (failed.status !== "failed") {
    throw new ApiError(400, failed.status === "success"
      ? "This payment went through — you're already registered."
      : "Pay at venue is only available after an online payment fails or is cancelled.");
  }

  const [event] = await db.select().from(events).where(and(eq(events.id, failed.ref_id), isNull(events.deleted_at))).limit(1);
  if (!event || event.status !== "published") throw new ApiError(404, "Event not found");
  if (event.starts_at <= new Date()) throw new ApiError(400, "Registration is closed for this event");
  if ((await getEventOptions(event.id)).registration_closed) throw new ApiError(400, "Registration for this event has been closed.");
  if (!(await getPayAtVenue(event.id))) throw new ApiError(400, "Pay at venue is not available for this event.");

  const meta = (failed.metadata ?? {}) as Record<string, any>;
  const bookerId = failed.payer_user_id!;
  const attendeeIds: string[] = Array.isArray(meta.attendee_user_ids) ? meta.attendee_user_ids : [];
  const holders = [
    ...(meta.booker_attends === false ? [] : [{ user_id: bookerId, booked_by: null as string | null }]),
    ...attendeeIds.map((u) => ({ user_id: u, booked_by: bookerId as string | null })),
  ];

  const result = await db.transaction(async (tx) => {
    // Lock the event so concurrent bookings can't oversell.
    const [fresh] = await tx.select({ capacity: events.capacity, registered_count: events.registered_count })
      .from(events).where(eq(events.id, event.id)).for("update").limit(1);

    const existing = await tx.select({ user_id: eventRegistrations.user_id }).from(eventRegistrations).where(and(
      eq(eventRegistrations.event_id, event.id),
      inArray(eventRegistrations.user_id, holders.map((h) => h.user_id)),
      isNull(eventRegistrations.deleted_at),
    ));
    if (existing.some((r) => r.user_id === bookerId)) throw new ApiError(409, "You are already registered for this event");
    const already = new Set(existing.map((r) => r.user_id));
    const toCreate = holders.filter((h) => !already.has(h.user_id));
    if (toCreate.length === 0) throw new ApiError(409, "These seats are already booked.");

    const seatsLeft = fresh.capacity !== null ? fresh.capacity - fresh.registered_count : Infinity;
    if (seatsLeft < toCreate.length) {
      throw new ApiError(400, seatsLeft <= 0 ? "Sorry, this event is now full." : `Only ${seatsLeft} seat${seatsLeft === 1 ? "" : "s"} left.`);
    }
    const pool = await checkSeatPools(event.id, toCreate.map((h) => h.user_id), tx);
    if (!pool.ok) throw new ApiError(400, pool.message ?? "Sorry, these seats are full.");

    // Price the seats actually booked (an attendee may have registered
    // separately in the meantime).
    // seat_prices: per-person price (members and non-members can pay
    // different fees in one group booking).
    const perSeat = Number(meta.per_seat_paise) || Math.round(failed.amount_paise / Math.max(1, holders.length));
    const seatPrices = (meta.seat_prices ?? {}) as Record<string, number>;
    const amount = toCreate.reduce((sum, h) => sum + (Number(seatPrices[h.user_id]) || perSeat), 0);

    const [venuePayment] = await tx.insert(payments).values({
      payer_user_id: bookerId,
      amount_paise:  amount,
      currency:      "INR",
      status:        "pending",
      provider:      "pay_at_venue",
      purpose:       "event_registration",
      ref_type:      failed.ref_type,
      ref_id:        event.id,
      metadata: {
        ...meta,
        seat_count:          toCreate.length,
        attendee_user_ids:   toCreate.filter((h) => h.booked_by).map((h) => h.user_id),
        base_paise:          meta.base_paise != null ? Math.round(Number(meta.base_paise) / Math.max(1, holders.length)) * toCreate.length : undefined,
        gst_paise:           meta.gst_paise != null ? Math.round(Number(meta.gst_paise) / Math.max(1, holders.length)) * toCreate.length : undefined,
        pay_at_venue:        true,
        replaces_payment_id: failed.id,
      },
    }).returning();

    const rows = await tx.insert(eventRegistrations).values(toCreate.map((h) => ({
      event_id:          event.id,
      user_id:           h.user_id,
      status:            "registered" as const,
      payment_id:        venuePayment.id,
      booked_by_user_id: h.booked_by,
    }))).returning({ id: eventRegistrations.id, user_id: eventRegistrations.user_id });

    await tx.update(events).set({
      registered_count: sql`${events.registered_count} + ${toCreate.length}`,
      updated_at: new Date(),
    }).where(eq(events.id, event.id));

    return { venuePayment, rows, amount };
  });

  const startsAt = new Date(event.starts_at);
  for (const r of result.rows) {
    notifyAsync({
      user_id: r.user_id,
      template_key: "event_registered",
      vars: {
        event_title: event.title,
        event_slug:  event.slug,
        event_date:  startsAt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium" }),
        event_time:  startsAt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", timeStyle: "short" }),
        event_venue: event.venue || (event.mode === "online" ? "Online" : "TBC"),
        cpe_hours:   event.cpe_hours ?? "",
        calendar_link: `${process.env.APP_URL ?? ""}/events`,
        joining_link_or_directions: `${event.online_url || event.venue || "Details will be shared closer to the date."}\n\nPayment: ₹${(result.amount / 100).toLocaleString("en-IN")} to be paid at the venue.`,
      },
      link_url: "/dashboard",
    });
  }

  return { payment_id: result.venuePayment.id, seats: result.rows.length };
}

// If an online payment the member thought had failed later succeeds, the
// seats booked as "pay at venue" are moved onto it and the venue dues are
// cancelled. Called from confirmPaymentAndFulfil after a success.
export async function settleVenueBookingPaidOnline(onlinePaymentId: string): Promise<void> {
  const venue = (await db.execute(sql`
    SELECT id FROM payments
    WHERE provider = 'pay_at_venue' AND status = 'pending'
      AND metadata->>'replaces_payment_id' = ${onlinePaymentId}`)) as unknown as Array<{ id: string }>;
  if (venue.length === 0) return;
  const ids = venue.map((v) => v.id);
  await db.update(eventRegistrations).set({ payment_id: onlinePaymentId }).where(inArray(eventRegistrations.payment_id, ids));
  await db.update(payments).set({
    status: "failed",
    rejected_reason: "Not needed — the online payment went through",
    updated_at: new Date(),
  }).where(inArray(payments.id, ids));
}

// Record a "pay at venue" amount as received at the event — shared by the
// Payments page (POST /admin/payments/:id/collect) and the event-day
// Registrations page (POST /admin/registrations/:id/collect).
// One payment row covers every seat of that booking.
export const COLLECT_MODES = ["cash", "upi", "bank", "card", "cheque"] as const;
// Modes where money reached the institute's account — a UTR is required so
// the treasurer can match it against the bank statement.
export const REF_REQUIRED_MODES = ["upi", "bank"] as const;

export function cleanCollectReference(raw: unknown): string | null {
  const s = String(raw ?? "").trim().replace(/\s+/g, " ").slice(0, 60);
  return s || null;
}

export async function collectVenuePayment(paymentId: string, mode: string, reference: string | null, byUserId: string) {
  if (!(COLLECT_MODES as readonly string[]).includes(mode)) throw new ApiError(400, "Choose how the amount was paid: cash, UPI, bank transfer, card or cheque.");
  reference = cleanCollectReference(reference);
  if ((REF_REQUIRED_MODES as readonly string[]).includes(mode)) {
    if (!reference) throw new ApiError(400, "Enter the UTR / transaction reference for this payment.");
    if (!/^[A-Za-z0-9][A-Za-z0-9 /-]{5,59}$/.test(reference)) throw new ApiError(400, "That UTR doesn't look right. Use letters and numbers only (at least 6).");
  }
  const [payment] = await db.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
  if (!payment) throw new ApiError(404, "Payment not found");
  if (payment.provider !== "pay_at_venue") throw new ApiError(400, "Only pay-at-venue payments can be marked as collected.");
  if (payment.status !== "pending") throw new ApiError(400, payment.status === "success" ? "Already collected." : `This payment is already '${payment.status}'.`);
  // The same UTR can't settle two different bookings.
  if (reference && mode !== "cash") {
    const [dup] = await db.select({ id: payments.id, payer_name: users.name }).from(payments)
      .leftJoin(users, eq(users.id, payments.payer_user_id))
      .where(and(
        eq(payments.status, "success"),
        sql`${payments.id} <> ${paymentId}`,
        sql`(upper(replace(${payments.metadata} ->> 'collected_reference', ' ', '')) = upper(replace(${reference}, ' ', ''))
             OR upper(replace(${payments.upi_utr}, ' ', '')) = upper(replace(${reference}, ' ', '')))`,
      )).limit(1);
    if (dup) throw new ApiError(409, `This UTR is already recorded for another booking${dup.payer_name ? ` (${dup.payer_name})` : ""}. Check the number.`);
  }
  const [row] = await db.update(payments).set({
    status: "success",
    verified_by: byUserId,
    verified_at: new Date(),
    metadata: { ...(payment.metadata as Record<string, unknown> ?? {}), collected_mode: mode, collected_reference: reference },
    updated_at: new Date(),
  }).where(and(eq(payments.id, paymentId), eq(payments.status, "pending"))).returning();
  if (!row) throw new ApiError(409, "This payment was just updated. Refresh and try again.");
  return row;
}

// ─── Pay online instead of at the venue ──────────────────────────────────
// A member who chose "pay at venue" can still pay online any time before
// the event. The online payment carries settles_venue_payment_id; when it
// succeeds, confirm.ts moves the seats onto it and closes the venue due
// (see settleVenueDueInTx). Seats stay booked whether or not they pay.

type ActiveSeat = { id: string; user_id: string };

export async function activeVenueSeats(venuePaymentId: string): Promise<ActiveSeat[]> {
  return db.select({ id: eventRegistrations.id, user_id: eventRegistrations.user_id })
    .from(eventRegistrations)
    .where(and(
      eq(eventRegistrations.payment_id, venuePaymentId),
      isNull(eventRegistrations.deleted_at),
      inArray(eventRegistrations.status, ["registered", "waitlisted", "attended"]),
    ));
}

// Amount still due for the seats that are active (a seat cancelled since
// booking isn't charged).
export function amountForSeats(venue: typeof payments.$inferSelect, seats: ActiveSeat[]): number {
  const meta = (venue.metadata ?? {}) as Record<string, any>;
  const booked = Number(meta.seat_count) || seats.length;
  if (seats.length >= booked) return venue.amount_paise;
  const perSeat = Number(meta.per_seat_paise) || Math.round(venue.amount_paise / Math.max(1, booked));
  const prices = (meta.seat_prices ?? {}) as Record<string, number>;
  return seats.reduce((sum, s) => sum + (Number(prices[s.user_id]) || perSeat), 0);
}

/** The member's pay-at-venue bookings for upcoming events that are still due. */
export async function listVenueDues(userId: string) {
  const rows = await db.select({
    payment_id:   payments.id,
    payment:      payments,
    event_title:  events.title,
    event_slug:   events.slug,
    starts_at:    events.starts_at,
    venue:        events.venue,
  })
    .from(payments)
    .innerJoin(events, eq(events.id, payments.ref_id))
    .where(and(
      eq(payments.payer_user_id, userId),
      eq(payments.provider, "pay_at_venue"),
      eq(payments.status, "pending"),
      isNull(payments.deleted_at),
      isNull(events.deleted_at),
      eq(events.status, "published"),
      sql`${events.starts_at} > now()`,
    ))
    .orderBy(events.starts_at);
  const out = [];
  for (const r of rows) {
    const seats = await activeVenueSeats(r.payment_id);
    if (seats.length === 0) continue;
    out.push({
      payment_id:   r.payment_id,
      amount_paise: amountForSeats(r.payment, seats),
      seats:        seats.length,
      event: { title: r.event_title, slug: r.event_slug, starts_at: r.starts_at, venue: r.venue },
    });
  }
  return out;
}

/** Create the online (SabPaisa) payment row that will settle a venue due. */
export async function createVenueOnlinePayment(venuePaymentId: string, userId: string, payer: { name: string; email: string; phone: string }) {
  const [venue] = await db.select().from(payments).where(eq(payments.id, venuePaymentId)).limit(1);
  if (!venue || venue.payer_user_id !== userId || venue.provider !== "pay_at_venue") throw new ApiError(404, "Booking not found");
  if (venue.status === "success") throw new ApiError(400, "This booking is already paid.");
  if (venue.status !== "pending") throw new ApiError(400, "Nothing is due on this booking.");
  const [event] = await db.select().from(events).where(and(eq(events.id, venue.ref_id!), isNull(events.deleted_at))).limit(1);
  if (!event || event.status !== "published") throw new ApiError(404, "Event not found");
  if (event.starts_at <= new Date()) throw new ApiError(400, "The event has started — please pay at the venue.");
  const seats = await activeVenueSeats(venue.id);
  if (seats.length === 0) throw new ApiError(400, "No active seats on this booking.");

  const amount = amountForSeats(venue, seats);
  const meta = (venue.metadata ?? {}) as Record<string, any>;
  const scale = venue.amount_paise > 0 ? amount / venue.amount_paise : 1;
  const bookerSeat = seats.some((s) => s.user_id === userId);
  const { replaces_payment_id: _r, pay_at_venue: _p, collected_mode: _m, collected_reference: _c, ...keep } = meta;

  const [row] = await db.insert(payments).values({
    payer_user_id: userId,
    amount_paise:  amount,
    currency:      "INR",
    status:        "pending",
    provider:      "sabpaisa",
    purpose:       "event_registration",
    ref_type:      venue.ref_type,
    ref_id:        event.id,
    metadata: {
      ...keep,
      event_slug:  event.slug,
      event_title: event.title,
      seat_count:  seats.length,
      attendee_user_ids: seats.filter((s) => s.user_id !== userId).map((s) => s.user_id),
      booker_attends: bookerSeat,
      base_paise: meta.base_paise != null ? Math.round(Number(meta.base_paise) * scale) : undefined,
      gst_paise:  meta.gst_paise  != null ? Math.round(Number(meta.gst_paise)  * scale) : undefined,
      payer_name:  payer.name,
      payer_email: payer.email,
      payer_phone: payer.phone,
      settles_venue_payment_id: venue.id,
    },
  }).returning();
  return { payment: row, event, seats: seats.length };
}

/**
 * Inside confirmPaymentAndFulfil's transaction: an online payment that
 * settles a pay-at-venue booking. Moves the active seats onto the online
 * payment and closes the venue due. If the venue amount was already
 * collected (or the booking cancelled) meanwhile, the online payment is
 * kept but flagged for refund.
 */
export async function settleVenueDueInTx(
  tx: any,
  online: typeof payments.$inferSelect,
): Promise<{ needsRefund: string | null }> {
  const venueId = String((online.metadata as Record<string, unknown>).settles_venue_payment_id);
  const [venue] = await tx.select().from(payments).where(eq(payments.id, venueId)).for("update").limit(1);
  let needsRefund: string | null = null;
  if (venue && venue.provider === "pay_at_venue" && venue.status === "pending") {
    const moved = await tx.update(eventRegistrations).set({ payment_id: online.id })
      .where(and(
        eq(eventRegistrations.payment_id, venue.id),
        isNull(eventRegistrations.deleted_at),
        inArray(eventRegistrations.status, ["registered", "waitlisted", "attended"]),
      )).returning({ id: eventRegistrations.id });
    await tx.update(payments).set({
      status: "failed",
      rejected_reason: "Paid online instead",
      metadata: { ...((venue.metadata ?? {}) as object), paid_online_payment_id: online.id },
      updated_at: new Date(),
    }).where(eq(payments.id, venue.id));
    if (moved.length === 0) needsRefund = "venue_booking_cancelled_before_payment";
  } else {
    needsRefund = venue?.status === "success" ? "venue_already_collected" : "venue_booking_no_longer_due";
  }
  await tx.update(payments).set({
    status: "success",
    metadata: needsRefund ? { ...((online.metadata ?? {}) as object), needs_refund: needsRefund } : online.metadata,
    updated_at: new Date(),
  }).where(eq(payments.id, online.id));
  return { needsRefund };
}
