// Reading room — student + gate endpoints. Mounted at /api/reading-room.
//
// Students (CA students only):
//   GET  /status          everything the page needs (deposit, both months, my pass)
//   POST /deposit/start   start the online deposit payment (SabPaisa)
//   POST /book            book a monthly pass { room_id, year, month }
//   POST /cancel          cancel one of my passes { booking_id }
//
// Gate staff (role reading_room_guard, branch leaders, admin):
//   GET  /gate/search?q=  find students; empty q = this month's pass holders
//   GET  /gate/today      today's entries
//   POST /gate/enter      mark entry for today { user_id, without_pass?, note? }
//   POST /gate/undo       remove a mistaken entry from today { attendance_id }
//
// See server/lib/readingRoom.ts for the overall flow.

import { Router } from "express";
import { and, asc, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import {
  readingRooms, readingRoomDeposits, readingRoomBookings, readingRoomAttendance,
  payments, users, studentProfiles,
} from "../../schema/index.js";
import { requireUser, type AuthedRequest } from "../middleware/requireUser.js";
import { requireRole } from "../middleware/requireRole.js";
import { bookingWriteLimiter } from "../middleware/rateLimit.js";
import { ApiError, handleApiError, need, trim } from "../lib/apiError.js";
import { buildInitRedirect, paiseToRupees } from "../lib/sabpaisa/client.js";
import {
  ensureReadingRoomExtras, loadReadingRoomSettings, istParts, istCurrentMonth, istNextMonth,
  istNextMonthOpensAt, emailBooked, emailCancelled,
} from "../lib/readingRoom.js";

export const readingRoomRouter = Router();

// Branch staff who may also run the gate (admin is always allowed).
const GATE_ROLES = ["reading_room_guard", "branch_chairman", "branch_vice_chairman", "branch_secretary", "branch_manager"];
const gateOnly = requireRole(GATE_ROLES);

readingRoomRouter.use(async (_req, _res, next) => {
  try { await ensureReadingRoomExtras(); next(); } catch (e) { next(e); }
});

// ─── Helpers ───────────────────────────────────────────────────────────────

type Win = { open: boolean; opens_at: string | null };
function windowFor(year: number, month: number, now = new Date()): Win | null {
  const cur = istCurrentMonth(now);
  const nxt = istNextMonth(now);
  if (year === cur.year && month === cur.month) return { open: true, opens_at: null };
  if (year === nxt.year && month === nxt.month) {
    return { open: istParts(now).day >= 25, opens_at: istNextMonthOpensAt(now) };
  }
  return null;
}

async function roomsWithUsage(year: number, month: number) {
  const rooms = await db.select().from(readingRooms)
    .where(eq(readingRooms.active, true))
    .orderBy(asc(readingRooms.sort_order), asc(readingRooms.name));
  if (rooms.length === 0) return [];
  const counts = await db
    .select({ room_id: readingRoomBookings.room_id, n: sql<number>`count(*)::int` })
    .from(readingRoomBookings)
    .where(and(eq(readingRoomBookings.year, year), eq(readingRoomBookings.month, month), isNull(readingRoomBookings.cancelled_at)))
    .groupBy(readingRoomBookings.room_id);
  const used = new Map(counts.map((c) => [c.room_id, c.n]));
  return rooms.map((r) => ({
    id: r.id, name: r.name, description: r.description, location: r.location,
    capacity: r.capacity,
    used: used.get(r.id) ?? 0,
    available: Math.max(0, r.capacity - (used.get(r.id) ?? 0)),
  }));
}

async function getBooking(userId: string, year: number, month: number) {
  const [row] = await db
    .select({
      id: readingRoomBookings.id, room_id: readingRoomBookings.room_id, room_name: readingRooms.name,
      year: readingRoomBookings.year, month: readingRoomBookings.month, created_at: readingRoomBookings.created_at,
    })
    .from(readingRoomBookings)
    .leftJoin(readingRooms, eq(readingRooms.id, readingRoomBookings.room_id))
    .where(and(
      eq(readingRoomBookings.user_id, userId), eq(readingRoomBookings.year, year),
      eq(readingRoomBookings.month, month), isNull(readingRoomBookings.cancelled_at),
    ))
    .limit(1);
  return row ?? null;
}

function requireStudent(req: AuthedRequest) {
  if (req.user!.primary_role !== "student") {
    throw new ApiError(403, "The reading room is for CA students. Sign in with your student account.");
  }
}

// ─── GET /info (public) ────────────────────────────────────────────────────
// For signed-out visitors: is the reading room open, deposit, rooms.
readingRoomRouter.get("/info", async (_req, res, next) => {
  try {
    const cfg = await loadReadingRoomSettings();
    const rooms = await db.select({ name: readingRooms.name, location: readingRooms.location, capacity: readingRooms.capacity })
      .from(readingRooms).where(eq(readingRooms.active, true)).orderBy(asc(readingRooms.sort_order), asc(readingRooms.name));
    res.json({ live: cfg.live, deposit_paise: cfg.depositPaise, rooms });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /status ───────────────────────────────────────────────────────────
readingRoomRouter.get("/status", requireUser, async (req: AuthedRequest, res, next) => {
  try {
    const cfg = await loadReadingRoomSettings();
    const cur = istCurrentMonth();
    const nxt = istNextMonth();
    const today = istParts().date;
    const uid = req.user!.id;

    const [deposit] = await db.select().from(readingRoomDeposits).where(eq(readingRoomDeposits.user_id, uid)).limit(1);
    const [curBooking, nxtBooking, curRooms, nxtRooms] = await Promise.all([
      getBooking(uid, cur.year, cur.month), getBooking(uid, nxt.year, nxt.month),
      roomsWithUsage(cur.year, cur.month), roomsWithUsage(nxt.year, nxt.month),
    ]);

    // Days I've been marked present this month, and whether I'm in today.
    const monthStart = `${cur.year}-${String(cur.month).padStart(2, "0")}-01`;
    const [att] = (await db.execute(sql`
      SELECT count(*)::int AS days,
             bool_or(visit_date = ${today}::date) AS today
      FROM reading_room_attendance
      WHERE user_id = ${uid} AND visit_date >= ${monthStart}::date`)) as unknown as Array<{ days: number; today: boolean | null }>;

    // A deposit whose online payment is still open — lets the page show
    // "payment in progress" instead of asking to pay again.
    let paymentPending = false;
    if (deposit?.payment_id && deposit.status !== "verified") {
      const [p] = await db.select({ status: payments.status }).from(payments).where(eq(payments.id, deposit.payment_id)).limit(1);
      paymentPending = p?.status === "pending";
    }

    res.json({
      role: req.user!.primary_role,
      is_student: req.user!.primary_role === "student",
      config: { live: cfg.live, room_open: cfg.open, deposit_paise: cfg.depositPaise },
      deposit: deposit ? {
        id: deposit.id, status: deposit.status, amount_paise: deposit.amount_paise,
        verified_at: deposit.verified_at, refunded_at: deposit.refunded_at,
        rejection_reason: deposit.rejection_reason, payment_pending: paymentPending,
      } : null,
      months: [
        { ...cur, kind: "current", window: windowFor(cur.year, cur.month), rooms: curRooms, my_booking: curBooking },
        { ...nxt, kind: "next", window: windowFor(nxt.year, nxt.month), rooms: nxtRooms, my_booking: nxtBooking },
      ],
      attendance: { days_this_month: att?.days ?? 0, in_today: !!att?.today },
    });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /deposit/start ───────────────────────────────────────────────────
// Creates (or reuses) the deposit row + a payments row and returns the
// SabPaisa checkout payload. The payment callback marks the deposit
// verified (lib/payments/confirm.ts).
readingRoomRouter.post("/deposit/start", bookingWriteLimiter, requireUser, async (req: AuthedRequest, res, next) => {
  try {
    requireStudent(req);
    const cfg = await loadReadingRoomSettings();
    if (!cfg.live) throw new ApiError(400, "Reading room enrolment hasn't opened yet");
    const uid = req.user!.id;

    const [existing] = await db.select().from(readingRoomDeposits).where(eq(readingRoomDeposits.user_id, uid)).limit(1);
    if (existing?.status === "verified") throw new ApiError(400, "Your deposit is already paid");

    let deposit = existing;
    if (!deposit) {
      [deposit] = await db.insert(readingRoomDeposits).values({
        user_id: uid, amount_paise: cfg.depositPaise, status: "pending_payment",
      }).returning();
    } else {
      // Rejected / refunded / older UPI attempt → start a fresh online payment.
      [deposit] = await db.update(readingRoomDeposits).set({
        status: "pending_payment", amount_paise: cfg.depositPaise,
        utr: null, submitted_at: null, verified_at: null, verified_by: null,
        rejection_reason: null, refunded_at: null, refund_note: null, updated_at: new Date(),
      }).where(eq(readingRoomDeposits.id, deposit.id)).returning();
    }

    const [u] = await db.select({ name: users.name, email: users.email, phone: users.phone })
      .from(users).where(eq(users.id, uid)).limit(1);

    const [payment] = await db.insert(payments).values({
      payer_user_id: uid,
      amount_paise:  deposit.amount_paise,
      status:        "created",
      purpose:       "room_booking",
      ref_type:      "reading_room_deposit",
      ref_id:        deposit.id,
      provider:      "sabpaisa",
      metadata:      { payer_name: u?.name ?? "", payer_email: u?.email ?? "", payer_phone: u?.phone ?? "" },
    }).returning();

    let built;
    try {
      built = buildInitRedirect({
        payment_id:   payment.id,
        amountRupees: paiseToRupees(payment.amount_paise),
        payerName:    u?.name ?? "",
        payerEmail:   u?.email ?? "",
        payerPhone:   u?.phone ?? "",
        notes: { purpose: "room_booking", ref_id: deposit.id },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new ApiError(503, `Online payments are not available right now (${msg}). Please contact the branch office.`);
    }

    await db.update(payments).set({ client_txn_id: built.clientTxnId, status: "pending", updated_at: new Date() })
      .where(eq(payments.id, payment.id));
    await db.update(readingRoomDeposits).set({ payment_id: payment.id, updated_at: new Date() })
      .where(eq(readingRoomDeposits.id, deposit.id));

    res.json({
      payment_id: payment.id,
      provider: "sabpaisa",
      sabpaisa: {
        action: built.redirect.action, clientCode: built.redirect.clientCode, encData: built.redirect.encData,
        amount_paise: payment.amount_paise, currency: "INR",
      },
    });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /book ────────────────────────────────────────────────────────────
readingRoomRouter.post("/book", bookingWriteLimiter, requireUser, async (req: AuthedRequest, res, next) => {
  try {
    requireStudent(req);
    const cfg = await loadReadingRoomSettings();
    if (!cfg.live || !cfg.open) throw new ApiError(400, "Reading room bookings are closed right now");

    const roomId = need(trim(req.body?.room_id), "room_id");
    const year = Number.parseInt(String(req.body?.year), 10);
    const month = Number.parseInt(String(req.body?.month), 10);
    if (!Number.isFinite(year) || !(month >= 1 && month <= 12)) throw new ApiError(400, "year and month are required");

    const win = windowFor(year, month);
    if (!win) throw new ApiError(400, "You can book this month or next month only");
    if (!win.open) throw new ApiError(400, "Next month's passes open on the 25th of this month");

    const uid = req.user!.id;
    const [deposit] = await db.select().from(readingRoomDeposits).where(eq(readingRoomDeposits.user_id, uid)).limit(1);
    if (deposit?.status !== "verified") throw new ApiError(403, "Pay the refundable deposit first");

    const result = await db.transaction(async (tx) => {
      // Lock the room row so two students can't take the last seat together.
      const [room] = await tx.select().from(readingRooms).where(eq(readingRooms.id, roomId)).for("update").limit(1);
      if (!room) throw new ApiError(404, "Room not found");
      if (!room.active) throw new ApiError(400, "That room isn't taking bookings right now");

      const [mine] = await tx
        .select({ id: readingRoomBookings.id, room_id: readingRoomBookings.room_id, room_name: readingRooms.name })
        .from(readingRoomBookings)
        .leftJoin(readingRooms, eq(readingRooms.id, readingRoomBookings.room_id))
        .where(and(eq(readingRoomBookings.user_id, uid), eq(readingRoomBookings.year, year),
          eq(readingRoomBookings.month, month), isNull(readingRoomBookings.cancelled_at)))
        .limit(1);
      if (mine) {
        if (mine.room_id === room.id) return { booking: mine, room, already: true as const };
        throw new ApiError(409, `You already have a pass in ${mine.room_name} for that month — cancel it first to switch`);
      }

      const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(readingRoomBookings)
        .where(and(eq(readingRoomBookings.room_id, room.id), eq(readingRoomBookings.year, year),
          eq(readingRoomBookings.month, month), isNull(readingRoomBookings.cancelled_at)));
      if (n >= room.capacity) throw new ApiError(409, `${room.name} is full for that month — try another room`);

      try {
        const [inserted] = await tx.insert(readingRoomBookings).values({ user_id: uid, room_id: room.id, year, month }).returning();
        return { booking: inserted, room, already: false as const };
      } catch (e: any) {
        if (String(e?.code) === "23505") throw new ApiError(409, "You already have a pass for that month");
        throw e;
      }
    });

    if (!result.already) {
      void emailBooked({ name: req.user!.name, email: req.user!.email }, result.room.name, year, month);
    }
    res.status(result.already ? 200 : 201).json({ booking: result.booking, already: result.already });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /cancel ──────────────────────────────────────────────────────────
// Students can cancel the current or a future month (not past months).
readingRoomRouter.post("/cancel", bookingWriteLimiter, requireUser, async (req: AuthedRequest, res, next) => {
  try {
    const bookingId = need(trim(req.body?.booking_id), "booking_id");
    const [b] = await db
      .select({ id: readingRoomBookings.id, year: readingRoomBookings.year, month: readingRoomBookings.month, room_name: readingRooms.name })
      .from(readingRoomBookings)
      .leftJoin(readingRooms, eq(readingRooms.id, readingRoomBookings.room_id))
      .where(and(eq(readingRoomBookings.id, bookingId), eq(readingRoomBookings.user_id, req.user!.id), isNull(readingRoomBookings.cancelled_at)))
      .limit(1);
    if (!b) throw new ApiError(404, "Pass not found or already cancelled");
    const cur = istCurrentMonth();
    if (b.year * 12 + b.month < cur.year * 12 + cur.month) throw new ApiError(400, "Past months can't be cancelled");

    await db.update(readingRoomBookings).set({ cancelled_at: new Date() }).where(eq(readingRoomBookings.id, b.id));
    void emailCancelled({ name: req.user!.name, email: req.user!.email }, b.room_name ?? "Reading room", b.year, b.month);
    res.json({ ok: true });
  } catch (err) { handleApiError(err, res, next); }
});

// ═══ Gate ══════════════════════════════════════════════════════════════════

// Current-month pass + today's entry for a set of users.
async function passAndEntry(userIds: string[]) {
  const cur = istCurrentMonth();
  const today = istParts().date;
  if (userIds.length === 0) return { passes: new Map(), entries: new Map() };
  const passRows = await db
    .select({ user_id: readingRoomBookings.user_id, booking_id: readingRoomBookings.id, room_id: readingRoomBookings.room_id, room_name: readingRooms.name })
    .from(readingRoomBookings)
    .leftJoin(readingRooms, eq(readingRooms.id, readingRoomBookings.room_id))
    .where(and(inArray(readingRoomBookings.user_id, userIds), eq(readingRoomBookings.year, cur.year),
      eq(readingRoomBookings.month, cur.month), isNull(readingRoomBookings.cancelled_at)));
  const entryRows = await db
    .select({ id: readingRoomAttendance.id, user_id: readingRoomAttendance.user_id, entered_at: readingRoomAttendance.entered_at })
    .from(readingRoomAttendance)
    .where(and(inArray(readingRoomAttendance.user_id, userIds), sql`${readingRoomAttendance.visit_date} = ${today}::date`));
  return {
    passes: new Map(passRows.map((p) => [p.user_id, p])),
    entries: new Map(entryRows.map((e) => [e.user_id, e])),
  };
}

// GET /gate/search?q=
// Empty q → everyone with a pass this month (the guard's daily list).
// Otherwise matches name, email, phone or student registration number.
readingRoomRouter.get("/gate/search", requireUser, gateOnly, async (req, res, next) => {
  try {
    const q = trim(req.query.q);
    const cur = istCurrentMonth();
    let rows: Array<{ id: string; name: string; email: string | null; phone: string | null; srn: string | null }>;

    if (!q) {
      rows = await db
        .select({ id: users.id, name: users.name, email: users.email, phone: users.phone, srn: studentProfiles.srn })
        .from(readingRoomBookings)
        .innerJoin(users, eq(users.id, readingRoomBookings.user_id))
        .leftJoin(studentProfiles, eq(studentProfiles.user_id, users.id))
        .where(and(eq(readingRoomBookings.year, cur.year), eq(readingRoomBookings.month, cur.month), isNull(readingRoomBookings.cancelled_at)))
        .orderBy(asc(users.name))
        .limit(300);
    } else {
      if (q.length < 2) return res.json({ rows: [] });
      const like = `%${q}%`;
      const digits = q.replace(/\D/g, "");
      rows = await db
        .select({ id: users.id, name: users.name, email: users.email, phone: users.phone, srn: studentProfiles.srn })
        .from(users)
        .leftJoin(studentProfiles, eq(studentProfiles.user_id, users.id))
        .where(and(
          isNull(users.deleted_at),
          eq(users.primary_role, "student"),
          or(
            ilike(users.name, like), ilike(users.email, like), ilike(studentProfiles.srn, like),
            ...(digits.length >= 4 ? [ilike(users.phone, `%${digits}%`)] : []),
          ),
        ))
        .orderBy(asc(users.name))
        .limit(25);
    }

    const { passes, entries } = await passAndEntry(rows.map((r) => r.id));
    res.json({
      month: cur,
      rows: rows.map((r) => {
        const p = passes.get(r.id); const e = entries.get(r.id);
        return {
          user_id: r.id, name: r.name, srn: r.srn,
          // Last 4 digits only — enough for the guard to confirm identity.
          phone_last4: r.phone ? r.phone.replace(/\D/g, "").slice(-4) : null,
          pass: p ? { booking_id: p.booking_id, room_name: p.room_name } : null,
          entry: e ? { id: e.id, entered_at: e.entered_at } : null,
        };
      }),
    });
  } catch (err) { handleApiError(err, res, next); }
});

// GET /gate/today
readingRoomRouter.get("/gate/today", requireUser, gateOnly, async (_req, res, next) => {
  try {
    const today = istParts().date;
    const rows = await db
      .select({
        id: readingRoomAttendance.id, user_id: readingRoomAttendance.user_id, name: users.name,
        srn: studentProfiles.srn, room_name: readingRooms.name, entered_at: readingRoomAttendance.entered_at,
        without_pass: readingRoomAttendance.without_pass, note: readingRoomAttendance.note,
      })
      .from(readingRoomAttendance)
      .innerJoin(users, eq(users.id, readingRoomAttendance.user_id))
      .leftJoin(studentProfiles, eq(studentProfiles.user_id, users.id))
      .leftJoin(readingRooms, eq(readingRooms.id, readingRoomAttendance.room_id))
      .where(sql`${readingRoomAttendance.visit_date} = ${today}::date`)
      .orderBy(desc(readingRoomAttendance.entered_at));
    res.json({ date: today, count: rows.length, rows });
  } catch (err) { handleApiError(err, res, next); }
});

// POST /gate/enter { user_id, without_pass?, note? }
readingRoomRouter.post("/gate/enter", requireUser, gateOnly, async (req: AuthedRequest, res, next) => {
  try {
    const userId = need(trim(req.body?.user_id), "user_id");
    const withoutPass = req.body?.without_pass === true;
    const note = trim(req.body?.note).slice(0, 300) || null;
    const today = istParts().date;

    const [student] = await db.select({ id: users.id, name: users.name }).from(users)
      .where(and(eq(users.id, userId), isNull(users.deleted_at))).limit(1);
    if (!student) throw new ApiError(404, "Student not found");

    const { passes, entries } = await passAndEntry([userId]);
    const existing = entries.get(userId);
    if (existing) return res.json({ ok: true, already: true, entry: existing });

    const pass = passes.get(userId);
    if (!pass && !withoutPass) {
      throw new ApiError(409, `${student.name} has no reading room pass this month`);
    }
    if (!pass && !note) throw new ApiError(400, "Add a short note when letting someone in without a pass");

    const [row] = await db.insert(readingRoomAttendance).values({
      user_id: userId, booking_id: pass?.booking_id ?? null, room_id: pass?.room_id ?? null,
      visit_date: today, marked_by: req.user!.id, without_pass: !pass, note,
    }).onConflictDoNothing().returning();
    res.status(201).json({ ok: true, entry: row ?? null });
  } catch (err) { handleApiError(err, res, next); }
});

// POST /gate/undo { attendance_id } — only today's entries.
readingRoomRouter.post("/gate/undo", requireUser, gateOnly, async (req, res, next) => {
  try {
    const id = need(trim(req.body?.attendance_id), "attendance_id");
    const today = istParts().date;
    const [row] = await db.delete(readingRoomAttendance)
      .where(and(eq(readingRoomAttendance.id, id), sql`${readingRoomAttendance.visit_date} = ${today}::date`))
      .returning({ id: readingRoomAttendance.id });
    if (!row) throw new ApiError(404, "Only today's entries can be removed");
    res.json({ ok: true });
  } catch (err) { handleApiError(err, res, next); }
});
