// Admin: Reading Room monthly-pass administration.
//
// Endpoints:
//   GET  /api/admin/reading-room/deposits              — list w/ status filter
//   POST /api/admin/reading-room/deposits/:id/verify    — approve
//   POST /api/admin/reading-room/deposits/:id/reject    — with reason
//   POST /api/admin/reading-room/deposits/:id/refund    — flag as refunded
//   DELETE /api/admin/reading-room/deposits/:id         — clean-slate delete
//   GET  /api/admin/reading-room/roster?year=&month=    — monthly roster
//   GET  /api/admin/reading-room/summary                — capacity + usage

import { Router } from "express";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "../../../db/client.js";
import {
  readingRooms, readingRoomDeposits, readingRoomBookings, readingRoomAttendance,
  users, studentProfiles,
} from "../../../schema/index.js";
import type { AuthedRequest } from "../../middleware/requireUser.js";
import { ApiError, handleApiError, need, trim } from "../../lib/apiError.js";
import {
  ensureReadingRoomExtras, loadReadingRoomSettings, saveReadingRoomSetting,
  istParts, istCurrentMonth, istNextMonth, emailRefunded,
} from "../../lib/readingRoom.js";

export const readingRoomAdminRouter = Router();

readingRoomAdminRouter.use(async (_req, _res, next) => {
  try { await ensureReadingRoomExtras(); next(); } catch (e) { next(e); }
});

// ─── Settings ──────────────────────────────────────────────────────────────
// live: page visible to students · open: new bookings allowed · deposit in ₹
readingRoomAdminRouter.get("/settings", async (_req, res, next) => {
  try { res.json(await loadReadingRoomSettings()); } catch (err) { handleApiError(err, res, next); }
});

readingRoomAdminRouter.put("/settings", async (req: AuthedRequest, res, next) => {
  try {
    const uid = req.user!.id;
    if (req.body?.live !== undefined) await saveReadingRoomSetting("reading_room_live", req.body.live ? "1" : "0", uid);
    if (req.body?.open !== undefined) await saveReadingRoomSetting("reading_room_open", req.body.open ? "1" : "0", uid);
    if (req.body?.deposit_rupees !== undefined) {
      const r = Number(req.body.deposit_rupees);
      if (!(r >= 1 && r <= 100000)) throw new ApiError(400, "Deposit must be between ₹1 and ₹1,00,000");
      await saveReadingRoomSetting("reading_room_deposit_paise", String(Math.round(r * 100)), uid);
    }
    res.json(await loadReadingRoomSettings());
  } catch (err) { handleApiError(err, res, next); }
});

async function totalCapacity() {
  const [row] = await db
    .select({ n: sql<number>`COALESCE(SUM(capacity), 0)::int`.as("n") })
    .from(readingRooms)
    .where(eq(readingRooms.active, true));
  return row?.n ?? 0;
}

// ─── GET /deposits ─────────────────────────────────────────────────────────
readingRoomAdminRouter.get("/deposits", async (req, res, next) => {
  try {
    const status = trim(req.query.status); // 'pending_verification' | 'verified' | 'rejected' | 'refunded'
    const conds: any[] = [];
    if (status) conds.push(eq(readingRoomDeposits.status, status));

    const rows = await db
      .select({
        id:                readingRoomDeposits.id,
        user_id:           readingRoomDeposits.user_id,
        user_name:         users.name,
        user_email:        users.email,
        amount_paise:      readingRoomDeposits.amount_paise,
        utr:               readingRoomDeposits.utr,
        status:            readingRoomDeposits.status,
        submitted_at:      readingRoomDeposits.submitted_at,
        verified_at:       readingRoomDeposits.verified_at,
        rejection_reason:  readingRoomDeposits.rejection_reason,
        refunded_at:       readingRoomDeposits.refunded_at,
        refund_note:       readingRoomDeposits.refund_note,
        payment_id:        readingRoomDeposits.payment_id,
        created_at:        readingRoomDeposits.created_at,
      })
      .from(readingRoomDeposits)
      .leftJoin(users, eq(users.id, readingRoomDeposits.user_id))
      .where(conds.length ? and(...conds) : sql`TRUE`)
      .orderBy(desc(readingRoomDeposits.created_at))
      .limit(500);

    res.json({ rows });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /deposits/:id/verify ─────────────────────────────────────────────
readingRoomAdminRouter.post("/deposits/:id/verify", async (req: AuthedRequest, res, next) => {
  try {
    const id = trim(req.params.id);
    const [row] = await db
      .select()
      .from(readingRoomDeposits)
      .where(eq(readingRoomDeposits.id, id))
      .limit(1);
    if (!row) throw new ApiError(404, "Deposit not found");
    if (row.status === "verified") return res.json({ deposit: row, already: true });
    // Online deposits are verified by the payment itself. Manual approval
    // is only for older UPI deposits that carry a UTR.
    if (row.status === "pending_payment") throw new ApiError(400, "This deposit is waiting for an online payment — it verifies itself once paid");

    const [updated] = await db
      .update(readingRoomDeposits)
      .set({
        status: "verified",
        verified_by: req.user!.id,
        verified_at: new Date(),
        rejection_reason: null,
        updated_at: new Date(),
      })
      .where(eq(readingRoomDeposits.id, id))
      .returning();
    res.json({ deposit: updated });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /deposits/:id/reject ─────────────────────────────────────────────
readingRoomAdminRouter.post("/deposits/:id/reject", async (req: AuthedRequest, res, next) => {
  try {
    const id = trim(req.params.id);
    const reason = need(trim(req.body?.reason), "reason");
    const [updated] = await db
      .update(readingRoomDeposits)
      .set({
        status: "rejected",
        rejection_reason: reason,
        verified_at: null,
        verified_by: null,
        updated_at: new Date(),
      })
      .where(eq(readingRoomDeposits.id, id))
      .returning();
    if (!updated) throw new ApiError(404, "Deposit not found");
    res.json({ deposit: updated });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /deposits/:id/refund ─────────────────────────────────────────────
// Marks the deposit as refunded. Also cancels any future active bookings
// held by that student so the seat opens up for others.
readingRoomAdminRouter.post("/deposits/:id/refund", async (req: AuthedRequest, res, next) => {
  try {
    const id = trim(req.params.id);
    const note = trim(req.body?.note) || null;
    const [dep] = await db
      .select()
      .from(readingRoomDeposits)
      .where(eq(readingRoomDeposits.id, id))
      .limit(1);
    if (!dep) throw new ApiError(404, "Deposit not found");

    const now = new Date();
    const [updated] = await db
      .update(readingRoomDeposits)
      .set({
        status: "refunded",
        refunded_at: now,
        refund_note: note,
        updated_at: now,
      })
      .where(eq(readingRoomDeposits.id, id))
      .returning();

    // Cancel any future active bookings for this student (India calendar).
    const { year: y, month: m } = istCurrentMonth(now);
    await db
      .update(readingRoomBookings)
      .set({ cancelled_at: now })
      .where(and(
        eq(readingRoomBookings.user_id, dep.user_id),
        isNull(readingRoomBookings.cancelled_at),
        sql`(${readingRoomBookings.year} > ${y} OR (${readingRoomBookings.year} = ${y} AND ${readingRoomBookings.month} > ${m}))`,
      ));

    const [u] = await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, dep.user_id)).limit(1);
    if (u) void emailRefunded(u, dep.amount_paise, note);
    res.json({ deposit: updated });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── DELETE /deposits/:id ──────────────────────────────────────────────────
// Hard-delete — used when admin wants the student to be able to start a
// completely fresh enrolment. Cascade drops any bookings.
readingRoomAdminRouter.delete("/deposits/:id", async (req, res, next) => {
  try {
    const id = trim(req.params.id);
    const [dep] = await db.select().from(readingRoomDeposits)
      .where(eq(readingRoomDeposits.id, id)).limit(1);
    if (!dep) throw new ApiError(404, "Deposit not found");
    // Cancel any future bookings the student holds so a follow-on re-book
    // doesn't inherit them (they can't be automatically re-attributed).
    // Past months stay as history; only current and future passes go.
    const now = new Date();
    const { year: y, month: m } = istCurrentMonth(now);
    await db.update(readingRoomBookings)
      .set({ cancelled_at: now })
      .where(and(
        eq(readingRoomBookings.user_id, dep.user_id),
        isNull(readingRoomBookings.cancelled_at),
        sql`(${readingRoomBookings.year} * 12 + ${readingRoomBookings.month}) >= ${y * 12 + m}`,
      ));
    await db.delete(readingRoomDeposits).where(eq(readingRoomDeposits.id, id));
    res.json({ ok: true });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /roster?year=&month=&room_id= ─────────────────────────────────────
// Roster listing per month. Optional room_id filter — omit to see the
// combined roster across all rooms.
readingRoomAdminRouter.get("/roster", async (req, res, next) => {
  try {
    const cur = istCurrentMonth();
    const year  = Number.parseInt(trim(req.query.year)  || String(cur.year), 10);
    const month = Number.parseInt(trim(req.query.month) || String(cur.month), 10);
    const roomId = trim(req.query.room_id);
    if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) {
      throw new ApiError(400, "year and month must be valid");
    }

    const conds: any[] = [
      eq(readingRoomBookings.year, year),
      eq(readingRoomBookings.month, month),
      isNull(readingRoomBookings.cancelled_at),
    ];
    if (roomId) conds.push(eq(readingRoomBookings.room_id, roomId));

    const rows = await db
      .select({
        id:         readingRoomBookings.id,
        user_id:    readingRoomBookings.user_id,
        user_name:  users.name,
        user_email: users.email,
        srn:        studentProfiles.srn,
        room_id:    readingRoomBookings.room_id,
        room_name:  readingRooms.name,
        created_at: readingRoomBookings.created_at,
        // Days the gate marked this student present in that month.
        days_present: sql<number>`(SELECT count(*)::int FROM reading_room_attendance a
          WHERE a.user_id = ${readingRoomBookings.user_id}
            AND EXTRACT(YEAR FROM a.visit_date) = ${readingRoomBookings.year}
            AND EXTRACT(MONTH FROM a.visit_date) = ${readingRoomBookings.month})`,
      })
      .from(readingRoomBookings)
      .leftJoin(users, eq(users.id, readingRoomBookings.user_id))
      .leftJoin(studentProfiles, eq(studentProfiles.user_id, readingRoomBookings.user_id))
      .leftJoin(readingRooms, eq(readingRooms.id, readingRoomBookings.room_id))
      .where(and(...conds))
      .orderBy(readingRooms.name, readingRoomBookings.created_at);

    const capacity = await totalCapacity();
    res.json({ year, month, room_id: roomId || null, capacity, count: rows.length, rows });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── Rooms CRUD ────────────────────────────────────────────────────────────

// GET /rooms — active + inactive both, sorted by sort_order.
readingRoomAdminRouter.get("/rooms", async (_req, res, next) => {
  try {
    const rows = await db
      .select()
      .from(readingRooms)
      .orderBy(asc(readingRooms.sort_order), asc(readingRooms.name));
    res.json({ rows });
  } catch (err) { handleApiError(err, res, next); }
});

// POST /rooms — create.
readingRoomAdminRouter.post("/rooms", async (req, res, next) => {
  try {
    const name        = need(trim(req.body?.name), "name");
    const description = trim(req.body?.description) || null;
    const location    = trim(req.body?.location) || null;
    const capacity    = Number.parseInt(String(req.body?.capacity ?? ""), 10);
    const active      = req.body?.active !== false;
    const sort_order  = Number.parseInt(String(req.body?.sort_order ?? "0"), 10) || 0;

    if (!Number.isFinite(capacity) || capacity <= 0) {
      throw new ApiError(400, "capacity must be a positive integer");
    }

    const [row] = await db.insert(readingRooms).values({
      name, description, location, capacity, active, sort_order,
    }).returning();
    res.status(201).json({ room: row });
  } catch (err) { handleApiError(err, res, next); }
});

// PATCH /rooms/:id — update any subset of the fields.
readingRoomAdminRouter.patch("/rooms/:id", async (req, res, next) => {
  try {
    const id = trim(req.params.id);
    const patch: Record<string, unknown> = { updated_at: new Date() };

    if (req.body?.name        !== undefined) patch.name        = trim(req.body.name);
    if (req.body?.description !== undefined) patch.description = trim(req.body.description) || null;
    if (req.body?.location    !== undefined) patch.location    = trim(req.body.location) || null;
    if (req.body?.active      !== undefined) patch.active      = !!req.body.active;
    if (req.body?.sort_order  !== undefined) patch.sort_order  = Number.parseInt(String(req.body.sort_order), 10) || 0;
    if (req.body?.capacity    !== undefined) {
      const c = Number.parseInt(String(req.body.capacity), 10);
      if (!Number.isFinite(c) || c <= 0) throw new ApiError(400, "capacity must be a positive integer");
      // Don't allow shrinking below the count already booked for the
      // upcoming month — otherwise those students would silently lose
      // their seat.
      // Neither this month nor next may already hold more passes than the
      // new capacity — those students would silently lose their seat.
      for (const mm of [istCurrentMonth(), istNextMonth()]) {
        const [{ n }] = await db
          .select({ n: sql<number>`count(*)::int`.as("n") })
          .from(readingRoomBookings)
          .where(and(
            eq(readingRoomBookings.room_id, id),
            eq(readingRoomBookings.year, mm.year),
            eq(readingRoomBookings.month, mm.month),
            isNull(readingRoomBookings.cancelled_at),
          ));
        if (c < n) {
          throw new ApiError(400, `Can't reduce capacity below ${n} — ${n} students already hold passes for ${mm.month}/${mm.year} in this room`);
        }
      }
      patch.capacity = c;
    }

    const [row] = await db.update(readingRooms).set(patch).where(eq(readingRooms.id, id)).returning();
    if (!row) throw new ApiError(404, "Room not found");
    res.json({ room: row });
  } catch (err) { handleApiError(err, res, next); }
});

// DELETE /rooms/:id — hard-delete when the room has no bookings; otherwise
// admin should just toggle `active=false` instead.
readingRoomAdminRouter.delete("/rooms/:id", async (req, res, next) => {
  try {
    const id = trim(req.params.id);
    const [{ n }] = await db
      .select({ n: sql<number>`count(*)::int`.as("n") })
      .from(readingRoomBookings)
      .where(eq(readingRoomBookings.room_id, id));
    if (n > 0) {
      throw new ApiError(400, `This room has ${n} historical bookings — deactivate it instead of deleting.`);
    }
    await db.delete(readingRooms).where(eq(readingRooms.id, id));
    res.json({ ok: true });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /summary ──────────────────────────────────────────────────────────
readingRoomAdminRouter.get("/summary", async (_req, res, next) => {
  try {
    const capacity = await totalCapacity();
    const [{ n: room_count }] = await db
      .select({ n: sql<number>`count(*)::int`.as("n") })
      .from(readingRooms)
      .where(eq(readingRooms.active, true));
    const cur = istCurrentMonth();
    const nxt = istNextMonth();
    const today = istParts().date;
    const [inToday] = await db
      .select({ n: sql<number>`count(*)::int`.as("n") })
      .from(readingRoomAttendance)
      .where(sql`${readingRoomAttendance.visit_date} = ${today}::date`);
    const settings = await loadReadingRoomSettings();

    const [pending] = await db
      .select({ n: sql<number>`count(*)::int`.as("n") })
      .from(readingRoomDeposits)
      .where(eq(readingRoomDeposits.status, "pending_verification"));

    const [verified] = await db
      .select({ n: sql<number>`count(*)::int`.as("n") })
      .from(readingRoomDeposits)
      .where(eq(readingRoomDeposits.status, "verified"));

    const [curBooked] = await db
      .select({ n: sql<number>`count(*)::int`.as("n") })
      .from(readingRoomBookings)
      .where(and(
        eq(readingRoomBookings.year, cur.year),
        eq(readingRoomBookings.month, cur.month),
        isNull(readingRoomBookings.cancelled_at),
      ));

    const [nxtBooked] = await db
      .select({ n: sql<number>`count(*)::int`.as("n") })
      .from(readingRoomBookings)
      .where(and(
        eq(readingRoomBookings.year, nxt.year),
        eq(readingRoomBookings.month, nxt.month),
        isNull(readingRoomBookings.cancelled_at),
      ));

    res.json({
      capacity,
      room_count,
      pending_deposits: pending.n,
      verified_students: verified.n,
      current_month: { ...cur, booked: curBooked.n },
      next_month:    { ...nxt, booked: nxtBooked.n },
      in_today: inToday.n,
      settings,
    });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /attendance?date=YYYY-MM-DD ───────────────────────────────────────
// The gate log for one day (default today, India time).
readingRoomAdminRouter.get("/attendance", async (req, res, next) => {
  try {
    const date = trim(req.query.date) || istParts().date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ApiError(400, "date must be YYYY-MM-DD");
    const rows = (await db.execute(sql`
      SELECT a.id, a.user_id, u.name, sp.srn, r.name AS room_name, a.entered_at,
             a.without_pass, a.note, g.name AS marked_by_name
      FROM reading_room_attendance a
      JOIN users u ON u.id = a.user_id
      LEFT JOIN student_profiles sp ON sp.user_id = a.user_id
      LEFT JOIN reading_rooms r ON r.id = a.room_id
      LEFT JOIN users g ON g.id = a.marked_by
      WHERE a.visit_date = ${date}::date
      ORDER BY a.entered_at DESC`)) as unknown as Array<Record<string, unknown>>;
    res.json({ date, count: rows.length, rows });
  } catch (err) { handleApiError(err, res, next); }
});
