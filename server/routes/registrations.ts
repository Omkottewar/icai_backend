import { Router } from "express";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { events, eventRegistrations, users, payments, roles, userRoleAssignments, eventSpeakers } from "../../schema/index.js";
import { loadUserPermissions } from "../auth/permissions.js";
import { ApiError, handleApiError, need, trim } from "../lib/apiError.js";
import { optionalUser, requireUser, type AuthedRequest } from "../middleware/requireUser.js";
import { requireUserOrGuest, signPaymentViewToken, type GuestAwareRequest } from "../lib/memberGuest.js";
import { bookingWriteLimiter } from "../middleware/rateLimit.js";
import { notifyAsync } from "../lib/notify.js";
import { streamCertificate } from "../lib/certificates.js";
import { buildCalendar } from "../lib/ical.js";
import { buildInitRedirect as buildSabpaisaInit, paiseToRupees as spPaiseToRupees } from "../lib/sabpaisa/client.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import { memberProfiles } from "../../schema/index.js";
import { getEventOptions } from "../lib/eventOptions.js";
import { checkSeatPools } from "../lib/seatPools.js";
import { isNonMemberRole } from "../lib/memberStatus.js";
import { alertUnlistedMember, cleanMrn, mrnInDirectory } from "../lib/signupAlerts.js";
import { activeVenueSeats, amountForSeats, createVenueOnlinePayment } from "../lib/payAtVenue.js";
import { applyNameParts, readNameParts, type NameParts } from "../lib/nameParts.js";
import { ensureInvoiceTables, getInvoice, invoiceToken, streamInvoicePdf } from "../lib/invoices.js";

// IST formatter used in notification copy. The events themselves store UTC;
// users expect to see local time.
const IST = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short",
});
const IST_DATE = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata", dateStyle: "medium",
});
const IST_TIME = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata", timeStyle: "short",
});

function eventNotifyVars(event: { title: string; slug: string; venue: string | null; online_url: string | null; starts_at: Date; cpe_hours?: string | number | null; mode: string }) {
  const startsAt = event.starts_at instanceof Date ? event.starts_at : new Date(event.starts_at);
  return {
    event_title:  event.title,
    event_slug:   event.slug,
    event_date:   IST_DATE.format(startsAt),
    event_time:   IST_TIME.format(startsAt),
    event_venue:  event.venue || (event.mode === "online" ? "Online" : "TBC"),
    cpe_hours:    event.cpe_hours ?? "",
    calendar_link: `${process.env.APP_URL ?? ""}/events`,
    joining_link_or_directions: event.online_url || event.venue || "Details will be shared closer to the date.",
  };
}

export const registrationsRouter = Router();

// ─── Booking seats for people without a portal account ─────────────────────
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
type NewAttendee = { name: string; email: string; phone: string | null; mrn: string | null; name_parts: NameParts | null };

function readNewAttendees(raw: unknown): NewAttendee[] {
  if (!Array.isArray(raw)) return [];
  const out: NewAttendee[] = [];
  const emails = new Set<string>();
  for (const a of raw.slice(0, 20)) {
    const name = trim((a as any)?.name).slice(0, 120);
    const email = trim((a as any)?.email).toLowerCase();
    const phone = trim((a as any)?.phone).replace(/[^\d+ ]/g, "").slice(0, 20) || null;
    const mrnRaw = trim((a as any)?.mrn);
    if (!name) throw new ApiError(400, "Please enter a name for each extra attendee.");
    if (!EMAIL_RE.test(email)) throw new ApiError(400, `Please enter a valid email for ${name}.`);
    const mrnDigits = mrnRaw.replace(/\D/g, "");
    if (mrnRaw && (mrnDigits.length < 4 || mrnDigits.length > 8)) throw new ApiError(400, `Membership number for ${name} doesn't look right.`);
    if (emails.has(email)) continue;
    emails.add(email);
    out.push({ name, email, phone, mrn: mrnDigits || null, name_parts: readNameParts((a as any)?.name_parts) });
  }
  return out;
}

// Returns a user id per attendee. Match order: membership number → email →
// create a new account (member if an MRN was given, otherwise guest).
// New members whose MRN isn't in the ICAI list trigger the admin alert.
async function resolveNewAttendees(list: NewAttendee[], how: string): Promise<string[]> {
  const ids: string[] = [];
  for (const a of list) {
    if (a.mrn) {
      const [byMrn] = await db.select({ id: users.id }).from(memberProfiles)
        .innerJoin(users, eq(users.id, memberProfiles.user_id))
        .where(and(sql`ltrim(${memberProfiles.mrn}, '0') = ${cleanMrn(a.mrn)}`, isNull(memberProfiles.deleted_at), isNull(users.deleted_at)))
        .limit(1);
      if (byMrn) { ids.push(byMrn.id); continue; }
      // Another account gave this number at sign-up but hasn't linked it yet:
      // don't create a second account for the same member.
      const [declared] = (await db.execute(sql`
        SELECT id FROM users
        WHERE ltrim(regexp_replace(coalesce(signup_mrn, ''), '\D', '', 'g'), '0') = ${cleanMrn(a.mrn)}
          AND deleted_at IS NULL AND lower(email) <> ${a.email}
        LIMIT 1`)) as unknown as Array<{ id: string }>;
      if (declared) throw new ApiError(409, `Membership number ${a.mrn} is already registered on the portal. Search for ${a.name} by name or email instead.`);
    }
    const [byEmail] = await db.select().from(users).where(sql`lower(${users.email}) = ${a.email}`).limit(1);
    if (byEmail?.deleted_at) throw new ApiError(409, `${a.email} belongs to a closed account. Please contact the branch office.`);
    if (byEmail) {
      if (a.mrn) {
        const [mp] = await db.select({ mrn: memberProfiles.mrn }).from(memberProfiles)
          .where(and(eq(memberProfiles.user_id, byEmail.id), isNull(memberProfiles.deleted_at))).limit(1);
        if (mp && cleanMrn(mp.mrn) !== cleanMrn(a.mrn)) {
          throw new ApiError(409, `${a.email} is already linked to a different membership number.`);
        }
        if (!mp) {
          const inDir = await mrnInDirectory(a.mrn);
          await db.insert(memberProfiles).values({ user_id: byEmail.id, mrn: a.mrn });
          await db.update(users).set({ signup_mrn: a.mrn, signup_mrn_in_directory: inDir, updated_at: new Date() }).where(eq(users.id, byEmail.id));
          if (!inDir) alertUnlistedMember(byEmail, a.mrn, how);
        }
      }
      ids.push(byEmail.id);
      continue;
    }
    const inDir = a.mrn ? await mrnInDirectory(a.mrn) : null;
    const created = await db.transaction(async (tx) => {
      const [u] = await tx.insert(users).values({
        name: a.name, email: a.email, phone: a.phone,
        primary_role: a.mrn ? "member" : "guest", status: "active",
        ...(a.mrn ? { signup_mrn: a.mrn, signup_mrn_in_directory: inDir } : {}),
      }).returning();
      if (a.mrn) await tx.insert(memberProfiles).values({ user_id: u.id, mrn: a.mrn });
      return u;
    }).catch((e) => {
      if (String((e as any)?.code) === "23505") throw new ApiError(409, `${a.name}'s details clash with an existing account. Please search for them instead.`);
      throw e;
    });
    if (a.mrn && inDir === false) alertUnlistedMember(created, a.mrn, how);
    await applyNameParts("users", created.id, a.name_parts);
    ids.push(created.id);
  }
  return ids;
}

// â”€â”€â”€ GET /api/events/my-registrations â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Returns just the event IDs the current user is registered for (active /
// non-deleted rows only). EventsPage uses this to flip the Register button
// to a "Registered âœ“" badge. Kept separate from the public /api/events
// listing so that listing stays cacheable and anonymous.
registrationsRouter.get("/my-registrations", requireUser, async (req: AuthedRequest, res, next) => {
  try {
    // venue_due: seat booked with "pay at venue" and not paid yet.
    // payer_is_me: this user made the booking (and can pay it online);
    // due_paise is the booking's total.
    const rows = await db
      .select({
        event_id: eventRegistrations.event_id,
        status: eventRegistrations.status,
        venue_due: sql<boolean>`(${payments.provider} = 'pay_at_venue' AND ${payments.status} = 'pending')`,
        payer_is_me: sql<boolean>`(${payments.payer_user_id} = ${req.user!.id})`,
        due_paise: sql<number | null>`CASE WHEN ${payments.provider} = 'pay_at_venue' AND ${payments.status} = 'pending' THEN ${payments.amount_paise} END`,
      })
      .from(eventRegistrations)
      .leftJoin(payments, eq(payments.id, eventRegistrations.payment_id))
      .where(and(
        eq(eventRegistrations.user_id, req.user!.id),
        isNull(eventRegistrations.deleted_at),
      ));
    // Events whose chat this user can open without a seat: the ones they
    // speak at, and (committee chairmen) their committee's events. Same
    // rules as lib/eventChatAccess.ts, so the "Open chat" button shows.
    const userId = req.user!.id;
    const speaking = await db.select({ event_id: eventSpeakers.event_id }).from(eventSpeakers)
      .where(eq(eventSpeakers.user_id, userId));
    let chaired: Array<{ id: string }> = [];
    const perms = await loadUserPermissions(userId).catch(() => null);
    if (perms?.committeeChairmanOf?.length) {
      chaired = await db.select({ id: events.id }).from(events)
        .where(and(inArray(events.committee_id, perms.committeeChairmanOf), isNull(events.deleted_at)));
    }
    res.json({
      rows: rows.map((r) => ({ ...r, venue_due: Boolean(r.venue_due), payer_is_me: Boolean(r.payer_is_me) })),
      speaker_event_ids: speaking.map((s) => s.event_id),
      chat_event_ids: Array.from(new Set([...speaking.map((s) => s.event_id), ...chaired.map((c) => c.id)])),
    });
  } catch (err) { handleApiError(err, res, next); }
});

// â”€â”€â”€ POST /api/events/:slug/register â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Self-service registration. Two paths depending on the event fee:
//   fee_paise = 0 → create the registration immediately, return paid=false.
//   fee_paise > 0 → create a `payments` row in status "pending" and return
//                   a `sabpaisa` block { action, clientCode, encData } the
//                   browser POSTs to SabPaisa. The event_registrations row
//                   is created later by payments/confirm.ts once SabPaisa
//                   confirms via the callback / Transaction Enquiry.
// The waitlist has been removed. Anyone still holding an old waitlist entry
// is treated as having no booking: the entry is closed when they book, so
// the normal "already registered" checks and the payment step don't trip
// over it.
async function clearOldWaitlist(eventId: string, userIds: string[]) {
  if (userIds.length === 0) return;
  await db.update(eventRegistrations).set({ status: "cancelled", deleted_at: new Date() })
    .where(and(
      eq(eventRegistrations.event_id, eventId),
      inArray(eventRegistrations.user_id, userIds),
      eq(eventRegistrations.status, "waitlisted"),
      isNull(eventRegistrations.deleted_at),
    ));
}

// ─── GST invoices (member side) ──────────────────────────────────────────
// GET /api/events/my-invoices — invoices for bookings this member paid for.
registrationsRouter.get("/my-invoices", requireUser, async (req: AuthedRequest, res, next) => {
  try {
    await ensureInvoiceTables();
    const rows = (await db.execute(sql`
      SELECT i.payment_id, i.invoice_no, i.invoice_date::text AS invoice_date,
             i.data->>'title' AS title, i.data->'event'->>'title' AS event_title,
             (i.data->>'total_paise')::bigint AS total_paise
      FROM event_invoices i JOIN payments p ON p.id = i.payment_id
      WHERE p.payer_user_id = ${req.user!.id}::uuid
      ORDER BY i.invoice_date DESC, i.seq DESC LIMIT 50`)) as unknown as Array<Record<string, any>>;
    res.set("cache-control", "no-store");
    res.json({ rows: rows.map((r) => ({ ...r, total_paise: Number(r.total_paise) })) });
  } catch (err) { handleApiError(err, res, next); }
});

// GET /api/events/invoices/:paymentId.pdf — the payer (signed in), an admin
// opening it from the email, or anyone holding the signed link in the email.
registrationsRouter.get("/invoices/:paymentId.pdf", optionalUser, async (req: AuthedRequest, res, next) => {
  try {
    const id = trim(req.params.paymentId);
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(400, "Invalid invoice link");
    const inv = await getInvoice(id);
    if (!inv) throw new ApiError(404, "Invoice not found");
    const t = trim(req.query.t);
    const want = invoiceToken(id);
    const linkOk = t.length === want.length && timingSafeEqual(Buffer.from(t), Buffer.from(want));
    if (!linkOk && (!req.user || req.user.id !== inv.payer_user_id)) {
      throw new ApiError(req.user ? 403 : 401, req.user ? "This invoice belongs to another account." : "Please sign in to download this invoice.");
    }
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${inv.invoice_no.replace(/\//g, "-")}.pdf"`);
    res.setHeader("Cache-Control", "private, no-store");
    streamInvoicePdf(res, inv);
  } catch (err) { handleApiError(err, res, next); }
});

// ─── Already booked? (for the booking popup) ────────────────────────────
// After a member verifies (login or membership-number code), the popup asks
// whether they already have a seat. A seat booked with "Pay at venue" that
// is still unpaid can be paid online right there — no email, no login.
async function myBookingFor(userId: string, slug: string) {
  const [event] = await db.select({ id: events.id, starts_at: events.starts_at, status: events.status })
    .from(events).where(and(eq(events.slug, slug), isNull(events.deleted_at))).limit(1);
  if (!event) throw new ApiError(404, "Event not found");
  const [reg] = await db.select({
    status: eventRegistrations.status,
    payment_id: eventRegistrations.payment_id,
    booked_by_user_id: eventRegistrations.booked_by_user_id,
  }).from(eventRegistrations)
    .where(and(
      eq(eventRegistrations.event_id, event.id),
      eq(eventRegistrations.user_id, userId),
      isNull(eventRegistrations.deleted_at),
      inArray(eventRegistrations.status, ["registered", "attended"]),
    )).limit(1);
  if (!reg) return { event, booking: null };
  const [p] = reg.payment_id ? await db.select().from(payments).where(eq(payments.id, reg.payment_id)).limit(1) : [];
  const [booker] = reg.booked_by_user_id
    ? await db.select({ name: users.name }).from(users).where(eq(users.id, reg.booked_by_user_id)).limit(1)
    : [];
  let payment: "free" | "paid" | "venue_due" | "pending" = "free";
  let venue: { payment_id: string; amount_paise: number; seats: number; payer_is_me: boolean } | null = null;
  if (p) {
    if (p.provider === "pay_at_venue" && p.status === "pending") {
      const seats = await activeVenueSeats(p.id);
      payment = "venue_due";
      venue = { payment_id: p.id, amount_paise: seats.length ? amountForSeats(p, seats) : p.amount_paise, seats: seats.length, payer_is_me: p.payer_user_id === userId };
    } else if (p.status === "success") payment = "paid";
    else payment = "pending";
  }
  return {
    event,
    booking: {
      status: reg.status,
      payment,
      booked_by_name: booker?.name ?? null,
      venue_due: venue,
      can_pay_online: Boolean(venue?.payer_is_me) && event.status === "published" && event.starts_at > new Date(),
    },
  };
}

registrationsRouter.get("/:slug/my-booking", requireUserOrGuest, async (req: GuestAwareRequest, res, next) => {
  try {
    const { booking } = await myBookingFor(req.user!.id, trim(req.params.slug));
    if (!booking) return res.json({ booking: null });
    const { venue_due, ...rest } = booking;
    res.json({ booking: { ...rest, amount_paise: venue_due?.amount_paise ?? null, seats: venue_due?.seats ?? null, payer_is_me: venue_due?.payer_is_me ?? null } });
  } catch (err) { handleApiError(err, res, next); }
});

// Pay online now for the caller's own unpaid "pay at venue" booking.
registrationsRouter.post("/:slug/pay-venue-due", bookingWriteLimiter, requireUserOrGuest, async (req: GuestAwareRequest, res, next) => {
  try {
    const user = req.user!;
    const { booking } = await myBookingFor(user.id, trim(req.params.slug));
    if (!booking) throw new ApiError(404, "You don't have a booking for this event.");
    if (booking.payment === "paid") throw new ApiError(400, "Your booking is already paid.");
    if (!booking.venue_due) throw new ApiError(400, "Nothing is due on your booking.");
    if (!booking.venue_due.payer_is_me) throw new ApiError(403, `Your seat was booked by ${booking.booked_by_name || "someone else"} — they can pay for it.`);
    if (!booking.can_pay_online) throw new ApiError(400, "Online payment is closed for this event — please pay at the venue.");
    const payer = { name: user.name ?? "", email: user.email ?? "", phone: trim(req.body?.phone) || user.phone || "" };
    const { payment, event, seats } = await createVenueOnlinePayment(booking.venue_due.payment_id, user.id, payer);
    let built;
    try {
      built = buildSabpaisaInit({
        payment_id:   payment.id,
        amountRupees: spPaiseToRupees(payment.amount_paise),
        payerName:    payer.name,
        payerEmail:   payer.email,
        payerPhone:   payer.phone,
        notes: { purpose: "event_registration", ref_id: event.id, event_slug: event.slug },
      });
    } catch {
      await db.update(payments).set({ status: "failed", updated_at: new Date() }).where(eq(payments.id, payment.id)).catch(() => {});
      throw new ApiError(503, "Online payment isn't available right now. You can still pay at the venue.");
    }
    await db.update(payments).set({ client_txn_id: built.clientTxnId, updated_at: new Date() }).where(eq(payments.id, payment.id));
    res.json({
      paid: true,
      payment_id:   payment.id,
      view_token:   signPaymentViewToken(payment.id),
      amount_paise: payment.amount_paise,
      seat_count:   seats,
      provider:     "sabpaisa",
      event:        { title: event.title, slug: event.slug },
      sabpaisa: {
        action:       built.redirect.action,
        clientCode:   built.redirect.clientCode,
        encData:      built.redirect.encData,
        amount_paise: payment.amount_paise,
        currency:     "INR",
      },
    });
  } catch (err) { handleApiError(err, res, next); }
});

// An account is required to book (no more MRN-only guest bookings).
registrationsRouter.post("/:slug/register", bookingWriteLimiter, requireUser, async (req: GuestAwareRequest, res, next) => {
  try {
    const user = req.user!;
    const slug = need(trim(req.params.slug), "Event slug");
    const phone = trim(req.body?.phone);
    // include_self=false → booking only for other people (the booker pays
    // but doesn't attend). Guests (MRN flow) always book their own seat.
    const includeSelf = req.isGuest || req.body?.include_self !== false;

    // Group booking (paid events only): booker picks 1-N portal users as
    // additional attendees. All seats charged on one payment. On admin
    // approve every attendee gets their own event_registrations row with
    // booked_by_user_id set to the booker so their dashboard shows the
    // attribution. Attendee list is validated below and stashed in
    // payment.metadata so admin approve can recover it.
    // Members registering by MRN without logging in book only their own seat.
    const rawAttendees = !req.isGuest && Array.isArray(req.body?.attendee_user_ids) ? req.body.attendee_user_ids : [];
    const attendeeIds: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawAttendees) {
      const id = trim(raw);
      if (!id) continue;
      if (id === user.id) continue;      // Booker is not an attendee — always in seat 1
      if (seen.has(id)) continue;         // Deduplicate
      seen.add(id);
      attendeeIds.push(id);
    }
    // People who aren't on the portal yet: { name, email, phone?, mrn? }.
    // Validated here; accounts are created further down, after the event
    // checks pass (see resolveNewAttendees).
    const newAttendees = !req.isGuest ? readNewAttendees(req.body?.new_attendees) : [];

    // Soft cap so a bad client can't try to book 500 seats and DoS the DB.
    if (attendeeIds.length + newAttendees.length > 20) throw new ApiError(400, "You can book at most 20 additional seats in one payment.");

    // Step 1: load the event and run preflight checks outside the txn â€”
    // these reject the request without touching writable state.
    const [event] = await db
      .select()
      .from(events)
      .where(and(eq(events.slug, slug), isNull(events.deleted_at)))
      .limit(1);

    if (!event || event.status !== "published") throw new ApiError(404, "Event not found");
    if (event.starts_at <= new Date()) throw new ApiError(400, "Registration is closed for this event");
    // Stopped by an admin (even with seats left).
    if ((await getEventOptions(event.id)).registration_closed) throw new ApiError(400, "Registration for this event has been closed.");

    if (includeSelf) await clearOldWaitlist(event.id, [user.id]);
    const [existing] = await db
      .select({ id: eventRegistrations.id, status: eventRegistrations.status })
      .from(eventRegistrations)
      .where(and(
        eq(eventRegistrations.event_id, event.id),
        eq(eventRegistrations.user_id, user.id),
        isNull(eventRegistrations.deleted_at),
      ))
      .limit(1);
    if (existing && includeSelf) throw new ApiError(409, "You are already registered for this event");

    // Validate attendees when the booker is buying group seats. Every
    // attendee must (a) exist and not be soft-deleted, and (b) not already
    // be registered for this event. Failing early with a clear message is
    // better than silently dropping them at admin-approve time.
    // Add the people typed in by hand: find their account (by MRN or email)
    // or create one, so they get their own registration and dashboard.
    if (newAttendees.length > 0) {
      if (event.fee_paise === 0) {
        throw new ApiError(400, "Group booking is only available for paid events. Ask each attendee to register themselves.");
      }
      // Members-only event: everyone added by hand needs a membership number.
      // Checked before any account is created.
      const noMrn = newAttendees.find((a) => !a.mrn);
      if (noMrn && !(await getEventOptions(event.id)).allow_non_members) {
        throw new ApiError(403, `${noMrn.name} has no membership number, and this event is for members only.`);
      }
      for (const id of await resolveNewAttendees(newAttendees, `Booked by ${user.name} for "${event.title}"`)) {
        if (id !== user.id && !seen.has(id)) { seen.add(id); attendeeIds.push(id); }
      }
    }

    let attendeeUsers: Array<{ id: string; name: string; email: string; primary_role: string }> = [];
    if (attendeeIds.length > 0) {
      if (event.fee_paise === 0) {
        // Group bookings on free events don't make sense — each user can
        // just register themselves in one click. Blocking this keeps the
        // fee×N math from producing "pay ₹0" edge cases.
        throw new ApiError(400, "Group booking is only available for paid events. Ask each attendee to register themselves.");
      }
      const rows = await db
        .select({ id: users.id, name: users.name, email: users.email, primary_role: users.primary_role })
        .from(users)
        .where(and(inArray(users.id, attendeeIds), isNull(users.deleted_at)));
      if (rows.length !== attendeeIds.length) {
        throw new ApiError(400, "One of the selected attendees no longer exists.");
      }
      await clearOldWaitlist(event.id, attendeeIds);
      const existingReg = await db
        .select({ user_id: eventRegistrations.user_id })
        .from(eventRegistrations)
        .where(and(
          eq(eventRegistrations.event_id, event.id),
          inArray(eventRegistrations.user_id, attendeeIds),
          isNull(eventRegistrations.deleted_at),
        ));
      if (existingReg.length > 0) {
        const conflictName = rows.find((r) => r.id === existingReg[0].user_id)?.name ?? "One of your attendees";
        throw new ApiError(409, `${conflictName} is already registered for this event.`);
      }
      attendeeUsers = rows;
    }

    if (!includeSelf && attendeeUsers.length === 0) {
      throw new ApiError(400, "Add at least one person to book for, or tick “I'm attending this event”.");
    }
    const totalSeats = (includeSelf ? 1 : 0) + attendeeUsers.length;

    // Member vs non-member pricing. The SERVER decides who is a member: a
    // verified membership number (member_profiles row) — never the form.
    const opts = await getEventOptions(event.id);
    const seatHolderIds = [...(includeSelf ? [user.id] : []), ...attendeeUsers.map((a) => a.id)];
    const withMrn = new Set((await db.select({ user_id: memberProfiles.user_id }).from(memberProfiles)
      .where(and(inArray(memberProfiles.user_id, seatHolderIds), isNull(memberProfiles.deleted_at)))).map((r) => r.user_id));
    const roleOf = new Map<string, string>([[user.id, user.primary_role], ...attendeeUsers.map((a) => [a.id, a.primary_role] as [string, string])]);
    const nonMemberIds = seatHolderIds.filter((id) => !withMrn.has(id) && isNonMemberRole(roleOf.get(id)));
    if (nonMemberIds.length > 0 && !opts.allow_non_members) {
      throw new ApiError(403, nonMemberIds.includes(user.id)
        ? "This event is open to ICAI members only."
        : `${attendeeUsers.find((a) => a.id === nonMemberIds[0])?.name ?? "One of your attendees"} is not an ICAI member, and this event is for members only.`);
    }
    const baseFor = (id: string) =>
      nonMemberIds.includes(id) && opts.non_member_fee_paise != null ? opts.non_member_fee_paise : event.fee_paise;
    const totalBase = seatHolderIds.reduce((sum, id) => sum + baseFor(id), 0);

    // No waitlist: a full event (or not enough seats) is simply refused.
    const seatsLeft = event.capacity !== null ? event.capacity - event.registered_count : Infinity;
    const isFull = event.capacity !== null && seatsLeft <= 0;
    if (seatsLeft < totalSeats) {
      throw new ApiError(400, isFull
        ? "Sorry, this event is full."
        : `Only ${seatsLeft} seat${seatsLeft === 1 ? '' : 's'} left — please reduce the number of attendees.`);
    }
    // Separate member / non-member seat limits (when the event has them).
    {
      const pool = await checkSeatPools(event.id, seatHolderIds);
      if (!pool.ok) {
        return res.status(400).json({ error: pool.message, message: pool.message, code: pool.code });
      }
    }

    // Step 2: optionally sync the phone the user just entered back to their
    // profile so future registrations prefill it. Email/name we trust as-is.
    if (phone && phone !== user.phone) {
      await db.update(users)
        .set({ phone, updated_at: new Date() })
        .where(eq(users.id, user.id));
    }

    // â”€â”€ Free event: create the registration row right now â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    if (totalBase === 0 && !includeSelf) {
      throw new ApiError(400, "Booking for others is only available for paid events. Ask each attendee to register themselves.");
    }
    if (totalBase === 0) {
      const row = await db.transaction(async (tx) => {
        // Lock the event row FOR UPDATE so concurrent registrations
        // serialise on capacity. Postgres default isolation is READ
        // COMMITTED, so without this lock two racing transactions can
        // both read registered_count=49 and both increment to 50 —
        // silent over-registration. FOR UPDATE takes a row-level lock
        // that blocks any other txn also trying to read+increment this
        // event, but leaves reads of OTHER events / other rows alone.
        const [fresh] = await tx.select({
          capacity: events.capacity,
          registered_count: events.registered_count,
        }).from(events).where(eq(events.id, event.id)).for("update").limit(1);
        // Filled up at this exact moment → refuse (there's no waitlist).
        const wouldBeFull = (fresh.capacity !== null && fresh.registered_count >= fresh.capacity)
          || !(await checkSeatPools(event.id, [user.id], tx)).ok;
        if (wouldBeFull) throw new ApiError(400, "Sorry, this event just filled up.");
        const status = "registered" as const;

        const [inserted] = await tx.insert(eventRegistrations).values({
          event_id: event.id,
          user_id: user.id,
          status,
        }).returning();

        // registered_count only tracks confirmed seats, not waitlist.
        if (status === "registered") {
          await tx.update(events).set({
            registered_count: sql`${events.registered_count} + 1`,
            updated_at: new Date(),
          }).where(eq(events.id, event.id));
        }

        return inserted;
      });

      // Confirmation only for confirmed seats — waitlist users get S.3 when
      // they're promoted.
      if (row.status === "registered") {
        notifyAsync({
          user_id: user.id,
          template_key: "event_registered",
          vars: eventNotifyVars(event),
          link_url: `/dashboard`,
        });
      }

      return res.status(201).json({
        paid: false,
        registration: row,
        waitlisted: row.status === "waitlisted",
      });
    }

    // ── Paid event: hand off to the active payment gateway ────────────
    // We DON'T create the registration row yet — that happens in
    // confirm.ts once SabPaisa confirms payment via the callback or
    // Transaction Enquiry. The payment row is the durable handle; the
    // frontend POSTs the `sabpaisa` block to SabPaisa's checkout.
    //
    // GST (H.20): when gst_applicable is true, the fee shown to the user
    // is base + GST. We store both numbers in payment.metadata so the
    // invoice generator can recover the split deterministically. For group
    // bookings the total is (base + GST) × seats — same GST rate applied
    // per seat, matching how branch invoices already work.
    const gstRate = event.gst_applicable ? Number(event.gst_percent ?? 0) : 0;
    const gstOn = (base: number) => Math.round(base * gstRate / 100);
    // Price per seat holder (incl. GST) — members and non-members can differ.
    const seatPrices: Record<string, number> = {};
    for (const id of seatHolderIds) seatPrices[id] = baseFor(id) + gstOn(baseFor(id));
    const totalGst = seatHolderIds.reduce((sum, id) => sum + gstOn(baseFor(id)), 0);
    const totalPaise = totalBase + totalGst;
    const perSeatTotal = seatPrices[seatHolderIds[0]];

    const provider = "sabpaisa" as const;

    const [payment] = await db.insert(payments).values({
      payer_user_id: user.id,
      amount_paise: totalPaise,
      currency: "INR",
      status: "pending",
      provider,
      purpose: "event_registration",
      ref_type: "event",
      ref_id: event.id,
      metadata: {
        event_slug: event.slug,
        event_title: event.title,
        base_paise: totalBase,
        gst_applicable: event.gst_applicable,
        gst_percent: gstRate,
        gst_paise: totalGst,
        seat_count: totalSeats,
        per_seat_paise: perSeatTotal,
        seat_prices: seatPrices,
        non_member_seats: nonMemberIds.length,
        // Payer details stashed so /api/payments/initiate can re-build the
        // gateway prefill without a user table re-fetch on re-initiate.
        payer_name:  user.name,
        payer_email: user.email,
        payer_phone: phone || user.phone || "",
        // Attendee ids stashed so confirm.ts can create one
        // event_registrations row per attendee. NULL/empty means self-only.
        attendee_user_ids: attendeeUsers.map((a) => a.id),
        // false → payer is not attending; confirm.ts skips their seat.
        booker_attends: includeSelf,
      },
    }).returning();

    // Fields returned alongside the `sabpaisa` checkout block.
    const commonResponse = {
      paid: true,
      payment_id: payment.id,
      // Lets the result page read/cancel this payment for members who
      // registered without logging in.
      view_token: signPaymentViewToken(payment.id),
      amount_paise: totalPaise,
      base_paise: totalBase,
      gst_paise: totalGst,
      is_non_member: nonMemberIds.includes(user.id),
      gst_applicable: event.gst_applicable,
      gst_percent: gstRate,
      currency: "INR",
      seat_count: totalSeats,
      per_seat_paise: perSeatTotal,
      attendees: attendeeUsers,
      provider,
      event: { title: event.title, slug: event.slug },
    };

    {
      let built;
      try {
        built = buildSabpaisaInit({
          payment_id:   payment.id,
          amountRupees: spPaiseToRupees(totalPaise),
          payerName:    user.name  ?? "",
          payerEmail:   user.email ?? "",
          payerPhone:   phone || user.phone || "",
          notes: {
            purpose:    "event_registration",
            ref_id:     event.id,
            event_slug: event.slug,
          },
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // Don't leave a dangling pending row — it would block the user with
        // "Payment under review" for 15 minutes.
        await db.update(payments)
          .set({ status: "failed", updated_at: new Date() })
          .where(eq(payments.id, payment.id))
          .catch(() => {});
        throw new ApiError(503, `Online payments are not configured yet (${msg}). Please contact the branch office.`);
      }

      await db.update(payments).set({
        client_txn_id: built.clientTxnId,
        updated_at:    new Date(),
      }).where(eq(payments.id, payment.id));

      return res.status(200).json({
        ...commonResponse,
        // SabPaisa hosted-page payload — frontend builds a hidden form
        // with these three fields and auto-submits to `action`.
        sabpaisa: {
          action:       built.redirect.action,
          clientCode:   built.redirect.clientCode,
          encData:      built.redirect.encData,
          amount_paise: totalPaise,
          currency:     "INR",
        },
      });
    }

  } catch (err) { handleApiError(err, res, next); }
});

// The POST /api/events/:slug/submit-utr endpoint was removed: payment is
// handled online by the gateway, so there is no UTR to submit. Historical
// pending_verification rows are still visible in the admin queue.

// ─── GET /api/events/my-pending-payments ─────────────────────────────────
// Returns the caller's payments currently awaiting admin verification, plus
// enough event context for the "you have N pending payment(s)" banner on
// the events page and the dashboard. Members can see status + submitted
// timestamp but not the reject reason (that lives in the rejection email
// only, to keep the UI copy simple).
//
// Stale-pending suppression: a `pending` row is created the moment the user
// clicks Register (before the gateway), so closing the modal without paying
// leaves an orphan. We hide `pending` rows older than 15 minutes —
// the gateway usually confirms within minutes, so anything older
// is almost certainly abandoned. We intentionally do NOT expose a manual
// cancel button here beyond the modal's close-cancellation call: a user
// who clicks Cancel seconds after a real success would create a
// ghost-cancelled row that doesn't match the gateway. The purely
// time-based filter avoids that reconciliation nightmare.
//
// Status is never changed by this filter — the row stays `pending` in the
// DB. If the gateway's callback arrives late with a successful payment, the
// normal confirm flow still runs and creates the registration.
// `pending_verification` rows (legacy UPI-manual) are always shown — those
// need admin action and have no auto-timeout.
registrationsRouter.get("/my-pending-payments", requireUser, async (req: AuthedRequest, res, next) => {
  try {
    const rows = await db
      .select({
        payment_id: payments.id,
        event_id: events.id,
        event_slug: events.slug,
        event_title: events.title,
        amount_paise: payments.amount_paise,
        status: payments.status,
        upi_utr: payments.upi_utr,
        submitted_at: payments.updated_at,
      })
      .from(payments)
      .innerJoin(events, eq(events.id, payments.ref_id))
      .where(and(
        eq(payments.payer_user_id, req.user!.id),
        eq(payments.purpose, "event_registration"),
        isNull(payments.deleted_at),
        sql`(
          ${payments.status} = 'pending_verification'
          OR (
            ${payments.status} = 'pending'
            AND ${payments.provider} <> 'pay_at_venue'
            AND ${payments.created_at} > now() - interval '15 minutes'
          )
        )`,
      ))
      .orderBy(sql`${payments.created_at} desc`);
    res.json({ rows });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── Calendar token helpers ──────────────────────────────────────────────
// Per-user subscription URLs (?token=…) so calendar apps can refresh
// without re-auth. Token = HMAC(user.id) keyed off the JWT secret, so it
// can't be forged, doesn't expose user.id directly, and can be rotated by
// changing the secret. Stateless — no DB write to invalidate.
function calendarTokenFor(userId: string): string {
  const secret = process.env.JWT_SECRET ?? "dev-secret";
  return createHmac("sha256", secret).update(`calendar:${userId}`).digest("hex").slice(0, 32);
}
function userIdFromToken(token: string, candidateIds: string[]): string | null {
  for (const id of candidateIds) {
    if (calendarTokenFor(id) === token) return id;
  }
  return null;
}

// ─── GET /api/events/:slug/ical ───────────────────────────────────────────
// Public single-event .ics download. Anyone with the slug can grab it —
// the calendar entry contains nothing private (title + venue + time).
registrationsRouter.get("/:slug/ical", async (req, res, next) => {
  try {
    const slug = need(trim(req.params.slug), "Event slug");
    const [event] = await db
      .select({
        id: events.id,
        slug: events.slug,
        title: events.title,
        description: events.description,
        venue: events.venue,
        online_url: events.online_url,
        starts_at: events.starts_at,
        ends_at: events.ends_at,
        status: events.status,
      })
      .from(events)
      .where(and(eq(events.slug, slug), isNull(events.deleted_at)))
      .limit(1);
    if (!event) throw new ApiError(404, "Event not found");

    const ics = buildCalendar([{
      uid: `event-${event.id}@icai-nagpur`,
      title: event.title,
      description: event.description ?? null,
      location: event.venue ?? null,
      url: event.online_url ?? `${process.env.APP_URL ?? ""}/events/${event.slug}`,
      start: event.starts_at,
      end: event.ends_at,
      organizerEmail: "nagpur@icai.org",
      organizerName: "ICAI Nagpur Branch (WIRC)",
      status: event.status === "cancelled" ? "CANCELLED" : "CONFIRMED",
    }], event.title);

    res.setHeader("Content-Type", "text/calendar; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${event.slug}.ics"`);
    res.send(ics);
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /api/events/my-calendar.ics ──────────────────────────────────────
// Per-user subscription feed of every event the user is registered for
// (status in registered/waitlisted/attended). Calendar apps refresh this
// URL hourly. Authenticated either by session (browser opens it directly)
// or by ?token=<hmac> (calendar app on a different device).
registrationsRouter.get("/my-calendar.ics", async (req: AuthedRequest, res, next) => {
  try {
    // Prefer session if present; else try token.
    let userId = req.user?.id;
    if (!userId) {
      const token = trim(req.query.token);
      if (!token) throw new ApiError(401, "Missing session or ?token=");
      // We need the user id space to validate against — small recent list.
      const recent = await db.select({ id: users.id }).from(users)
        .where(isNull(users.deleted_at)).limit(50000);
      userId = userIdFromToken(token, recent.map((u) => u.id)) ?? undefined;
      if (!userId) throw new ApiError(401, "Invalid token");
    }

    const rows = await db
      .select({
        id: events.id,
        slug: events.slug,
        title: events.title,
        description: events.description,
        venue: events.venue,
        online_url: events.online_url,
        starts_at: events.starts_at,
        ends_at: events.ends_at,
        status: events.status,
      })
      .from(eventRegistrations)
      .innerJoin(events, eq(events.id, eventRegistrations.event_id))
      .where(and(
        eq(eventRegistrations.user_id, userId),
        isNull(eventRegistrations.deleted_at),
        isNull(events.deleted_at),
      ));

    const ics = buildCalendar(rows.map((e) => ({
      uid: `event-${e.id}@icai-nagpur`,
      title: e.title,
      description: e.description ?? null,
      location: e.venue ?? null,
      url: e.online_url ?? `${process.env.APP_URL ?? ""}/events/${e.slug}`,
      start: e.starts_at,
      end: e.ends_at,
      organizerEmail: "nagpur@icai.org",
      organizerName: "ICAI Nagpur Branch (WIRC)",
      status: e.status === "cancelled" ? "CANCELLED" : "CONFIRMED",
    })), "My ICAI Nagpur Events");

    res.setHeader("Content-Type", "text/calendar; charset=utf-8");
    res.setHeader("Content-Disposition", `inline; filename="my-icai-events.ics"`);
    res.setHeader("Cache-Control", "no-cache, must-revalidate");
    res.send(ics);
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /api/events/my-calendar-url ──────────────────────────────────────
// Returns the user's personal subscription URL so the frontend can show it
// in profile → calendar settings. Requires session.
registrationsRouter.get("/my-calendar-url", requireUser, (req: AuthedRequest, res) => {
  const token = calendarTokenFor(req.user!.id);
  const base = process.env.APP_URL ?? "";
  res.json({
    url: `${base}/api/events/my-calendar.ics?token=${token}`,
    webcal: `${base.replace(/^https?:/, "webcal:")}/api/events/my-calendar.ics?token=${token}`,
  });
});

// ─── GET /api/events/:slug/certificate ────────────────────────────────────
// Streams an attendance certificate PDF for the requesting user. Available
// once their registration is marked 'attended'. Cert numbers are
// deterministic so the same download is reproducible (no DB write here —
// we generate on demand). CPE-hour attribution was removed in migration
// 0087 alongside the rest of the CPE feature.
registrationsRouter.get("/:slug/certificate", requireUser, async (req: AuthedRequest, res, next) => {
  try {
    const user = req.user!;
    const slug = need(trim(req.params.slug), "Event slug");

    const [event] = await db
      .select({
        id: events.id,
        slug: events.slug,
        title: events.title,
        starts_at: events.starts_at,
      })
      .from(events)
      .where(and(eq(events.slug, slug), isNull(events.deleted_at)))
      .limit(1);
    if (!event) throw new ApiError(404, "Event not found");

    const [reg] = await db
      .select({ status: eventRegistrations.status })
      .from(eventRegistrations)
      .where(and(
        eq(eventRegistrations.event_id, event.id),
        eq(eventRegistrations.user_id, user.id),
        isNull(eventRegistrations.deleted_at),
      ))
      .limit(1);
    if (!reg) throw new ApiError(404, "You did not attend this event");
    if (reg.status !== "attended") {
      throw new ApiError(403, "Certificate becomes available after attendance is recorded");
    }

    const [profile] = await db
      .select({ mrn: memberProfiles.mrn })
      .from(memberProfiles)
      .where(eq(memberProfiles.user_id, user.id))
      .limit(1);

    const certificateNo = `NGP-EVT-${event.slug.slice(-8).toUpperCase()}-${user.id.slice(0, 8).toUpperCase()}`;
    const filename = `certificate-${event.slug}.pdf`;

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${filename}"`);

    streamCertificate({
      memberName: user.name,
      memberMrn: profile?.mrn ?? null,
      eventTitle: event.title,
      eventDate: event.starts_at,
      branchName: "ICAI Nagpur Branch (WIRC)",
      certificateNo,
    }, res);
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/events/:slug/request-cancellation ──────────────────────────
// Members no longer cancel directly. They file a REQUEST with a reason that
// a branch_chairman / admin reviews from the admin console. This endpoint:
//   • Validates the user has an active, cancellable registration.
//   • Rejects duplicate requests (one pending at a time per registration).
//   • Stamps cancellation_requested_at + cancellation_reason on the row.
//   • Notifies every active branch_chairman + admin so someone picks it up.
//
// The actual cancellation (status flip, counter decrement, waitlist promote,
// refund flag) happens later in POST /api/admin/events/registrations/:id/
// approve-cancellation — which calls performRegistrationCancellation() below.
registrationsRouter.post("/:slug/request-cancellation", requireUser, async (req: AuthedRequest, res, next) => {
  try {
    const user = req.user!;
    const slug = need(trim(req.params.slug), "Event slug");
    const reason = need(trim(req.body?.reason), "Reason").slice(0, 1000);
    if (reason.length < 5) throw new ApiError(400, "Please give a short reason (at least 5 characters)");

    const [event] = await db
      .select()
      .from(events)
      .where(and(eq(events.slug, slug), isNull(events.deleted_at)))
      .limit(1);
    if (!event) throw new ApiError(404, "Event not found");

    const [reg] = await db
      .select()
      .from(eventRegistrations)
      .where(and(
        eq(eventRegistrations.event_id, event.id),
        eq(eventRegistrations.user_id, user.id),
        isNull(eventRegistrations.deleted_at),
      ))
      .limit(1);
    if (!reg) throw new ApiError(404, "You don't have an active registration for this event");
    if (reg.status === "attended") throw new ApiError(400, "Cannot cancel after attendance has been recorded");
    if (reg.status === "cancelled") throw new ApiError(400, "This registration is already cancelled");

    // Pending request already exists — don't let a user flood the admin
    // queue with the same registration. They can wait or contact the branch.
    if (reg.cancellation_requested_at && !reg.cancellation_decided_at) {
      throw new ApiError(409, "A cancellation request for this registration is already pending review");
    }

    await db.update(eventRegistrations).set({
      cancellation_requested_at:  new Date(),
      cancellation_reason:        reason,
      // Clear any prior decision fields in case this is a re-request after
      // a rejected one.
      cancellation_decided_at:    null,
      cancellation_decided_by:    null,
      cancellation_decision:      null,
      cancellation_reject_reason: null,
    }).where(eq(eventRegistrations.id, reg.id));

    // Fire S.n to every active branch_chairman + admin so a human picks it
    // up. Fire-and-forget — a notify failure must not block the request
    // from being saved.
    (async () => {
      try {
        const recipientIds = await adminReviewerIds(event.branch_id ?? null);
        if (recipientIds.length === 0) return;
        const vars = eventNotifyVars(event);
        const memberName = user.name || user.email || "A member";
        const memberEmail = user.email || "—";
        const reviewLink = `${process.env.APP_URL ?? ""}/admin/cancellation-requests`;
        const reasonShort = reason.length > 60 ? reason.slice(0, 57) + "…" : reason;
        for (const uid of recipientIds) {
          notifyAsync({
            user_id: uid,
            template_key: "cancellation_requested_admin",
            vars: {
              ...vars,
              member_name:  memberName,
              member_email: memberEmail,
              cancellation_reason: reason,
              cancellation_reason_short: reasonShort,
              review_link: reviewLink,
            },
            link_url: "/admin/cancellation-requests",
          });
        }
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error("[request-cancellation] admin notify dispatch failed:", err);
      }
    })();

    res.json({
      ok: true,
      request: {
        registration_id: reg.id,
        requested_at: new Date().toISOString(),
      },
    });
  } catch (err) { handleApiError(err, res, next); }
});

// Shared helper — actually performs the cancellation: flips status, decrements
// seat count, promotes the oldest waitlisted user. Returns the event + the
// promoted user (if any) so the caller can fire notifications outside the
// transaction. Called from the admin approve-cancellation endpoint.
export async function performRegistrationCancellation(registrationId: string): Promise<{
  event: typeof events.$inferSelect;
  reg:   typeof eventRegistrations.$inferSelect;
  wasConfirmed: boolean;
  promoted: { id: string; user_id: string } | null;
}> {
  return db.transaction(async (tx) => {
    const [reg] = await tx.select().from(eventRegistrations).where(eq(eventRegistrations.id, registrationId)).limit(1);
    if (!reg) throw new ApiError(404, "Registration not found");
    if (reg.status === "cancelled" || reg.deleted_at) throw new ApiError(400, "Registration is already cancelled");
    if (reg.status === "attended") throw new ApiError(400, "Cannot cancel after attendance has been recorded");

    const [event] = await tx.select().from(events).where(eq(events.id, reg.event_id)).limit(1);
    if (!event) throw new ApiError(404, "Linked event not found");

    const wasConfirmed = reg.status === "registered";

    await tx.update(eventRegistrations).set({
      status:     "cancelled",
      deleted_at: new Date(),
    }).where(eq(eventRegistrations.id, reg.id));

    if (wasConfirmed) {
      await tx.update(events).set({
        registered_count: sql`GREATEST(${events.registered_count} - 1, 0)`,
        updated_at: new Date(),
      }).where(eq(events.id, event.id));
    }

    // The waitlist has been removed — a freed seat simply becomes available
    // to book again; nobody is moved up automatically.
    let promoted: { id: string; user_id: string } | null = null;
    const promoteFromWaitlist = false as boolean;
    if (wasConfirmed && promoteFromWaitlist) {
      const candidates = await tx
        .select({ id: eventRegistrations.id, user_id: eventRegistrations.user_id })
        .from(eventRegistrations)
        .where(and(
          eq(eventRegistrations.event_id, event.id),
          eq(eventRegistrations.status, "waitlisted"),
          isNull(eventRegistrations.deleted_at),
        ))
        .orderBy(eventRegistrations.registered_at)
        .limit(50);
      // With separate member / non-member limits, promote the oldest person
      // whose group has a seat free (a freed member seat goes to a member).
      let next: { id: string; user_id: string } | undefined;
      for (const c of candidates) {
        if ((await checkSeatPools(event.id, [c.user_id], tx)).ok) { next = c; break; }
      }

      if (next) {
        await tx.update(eventRegistrations).set({ status: "registered" }).where(eq(eventRegistrations.id, next.id));
        await tx.update(events).set({
          registered_count: sql`${events.registered_count} + 1`,
          updated_at: new Date(),
        }).where(eq(events.id, event.id));
        promoted = next;
      }
    }

    return { event, reg, wasConfirmed, promoted };
  });
}

// Fire the waitlist-promoted notification. Separated so the admin approve
// endpoint can reuse it alongside its own notifications.
export function notifyWaitlistPromotion(event: typeof events.$inferSelect, promoted_user_id: string): void {
  notifyAsync({
    user_id: promoted_user_id,
    template_key: "event_waitlist_promoted",
    vars: eventNotifyVars(event),
    link_url: `/dashboard`,
  });
}

// Lookup the user_ids that should be notified when a cancellation request
// lands: every active branch_chairman + anyone with the global admin role.
// Scoped to the event's branch when possible; falls back to global if branch
// is null.
async function adminReviewerIds(branchId: string | null): Promise<string[]> {
  const rows = await db
    .selectDistinct({ user_id: userRoleAssignments.user_id })
    .from(userRoleAssignments)
    .innerJoin(roles, eq(roles.id, userRoleAssignments.role_id))
    .innerJoin(users, eq(users.id, userRoleAssignments.user_id))
    .where(and(
      isNull(users.deleted_at),
      or(
        isNull(userRoleAssignments.effective_to),
        sql`${userRoleAssignments.effective_to} >= CURRENT_DATE`,
      )!,
      inArray(roles.code, ["branch_chairman", "admin"]),
      // admin role is global; branch_chairman gets the branch filter.
      or(
        eq(roles.code, "admin"),
        isNull(userRoleAssignments.scope_branch_id),
        branchId ? eq(userRoleAssignments.scope_branch_id, branchId) : sql`FALSE`,
      )!,
    ));
  return rows.map((r) => r.user_id).filter(Boolean);
}

// ─── POST /api/events/:slug/waitlist ──────────────────────────────────────
// Explicit join-waitlist endpoint. The /register path already adds to the
// waitlist transparently for free events when capacity is full, so this
// route exists primarily for paid events where the UI surfaces "Join
// waitlist" as a distinct CTA (no payment until promoted).
// Works for signed-in users and for members verified by membership number
// (no sign-in) — the booking popup checks first whether they already have a
// seat (e.g. "pay at venue" still due) and only offers the waitlist if not.
registrationsRouter.post("/:slug/waitlist", bookingWriteLimiter, requireUser, async (req: GuestAwareRequest, res, next) => {
  try {
    // The waitlist has been removed.
    throw new ApiError(410, "This event is full. The waitlist is no longer available.");
    const user = req.user!;
    const slug = need(trim(req.params.slug), "Event slug");

    const [event] = await db
      .select()
      .from(events)
      .where(and(eq(events.slug, slug), isNull(events.deleted_at)))
      .limit(1);
    if (!event || event.status !== "published") throw new ApiError(404, "Event not found");
    if (event.starts_at <= new Date()) throw new ApiError(400, "This event has already started");

    const [existing] = await db
      .select({ id: eventRegistrations.id, status: eventRegistrations.status })
      .from(eventRegistrations)
      .where(and(
        eq(eventRegistrations.event_id, event.id),
        eq(eventRegistrations.user_id, user.id),
        isNull(eventRegistrations.deleted_at),
      ))
      .limit(1);
    if (existing && existing.status !== "cancelled") {
      throw new ApiError(409, existing.status === "waitlisted"
        ? "You're already on the waitlist for this event."
        : "You're already registered for this event.");
    }

    // Someone who cancelled earlier can join the waitlist again.
    const phone = trim(req.body?.phone);
    if (phone && /^\+?\d[\d\s-]{7,}$/.test(phone) && phone !== user.phone) {
      await db.update(users).set({ phone, updated_at: new Date() }).where(eq(users.id, user.id));
    }
    const [row] = existing
      ? await db.update(eventRegistrations).set({ status: "waitlisted", payment_id: null, registered_at: new Date() })
          .where(eq(eventRegistrations.id, existing.id)).returning()
      : await db.insert(eventRegistrations).values({
          event_id: event.id,
          user_id: user.id,
          status: "waitlisted",
        }).returning();

    res.status(201).json({ registration: row, waitlisted: true });
  } catch (err) { handleApiError(err, res, next); }
});
