import { isBranchWide, loadUserPermissions } from "../../auth/permissions.js";
import { accessForUser } from "../../lib/accessControl.js";
import { Router } from "express";
import { and, asc, desc, eq, ilike, inArray, isNull, ne, sql } from "drizzle-orm";
import { getEventOptions, getEventOptionsMap, setEventOptions, type EventOptions } from "../../lib/eventOptions.js";
import { logAudit } from "../../lib/audit.js";
import { getEventActivity, setEventActivity } from "../../lib/ca2.js";
import { getExtraSpeakers, parseExtraSpeakers, setExtraSpeakers, type ExtraSpeaker } from "../../lib/eventSpeakers.js";
import { cleanSpeakerEmail, getSpeakerAccess, getSpeakerEmails, syncSpeakerAccess } from "../../lib/eventSpeakerAccess.js";

// Main speaker = slot 0, extra speakers = slots 1.. (see lib/eventSpeakerAccess.ts).
function speakerSlots(mainName: string | null, mainEmail: string | null, extras: ExtraSpeaker[]) {
  return [
    { slot: 0, name: mainName ?? "", email: mainEmail },
    ...extras.map((s, i) => ({ slot: i + 1, name: s.name, email: s.email ?? null })),
  ];
}
import { alias } from "drizzle-orm/pg-core";
import { db } from "../../../db/client.js";
import { events, eventRegistrations, committees, branches, files, checklistInstances, checklistInstanceApprovals, eventOverrideLog, users, payments } from "../../../schema/index.js";
import { notifyAsync } from "../../lib/notify.js";
import { performRegistrationCancellation, notifyWaitlistPromotion } from "../registrations.js";

// Same trick as the public route — `files` is joined twice on the GET /:id
// endpoint (banner + speaker photo) so we need an alias to disambiguate.
const speakerFilesAdmin = alias(files, "speaker_files");
import type { AuthedRequest } from "../../middleware/requireUser.js";
import { requireRole } from "../../middleware/requireRole.js";
import { ApiError, handleApiError, need, trim } from "../../lib/apiError.js";
import { storage } from "../../lib/storage.js";
import { expandRecurrence, specToRrule, type RecurrenceFreq } from "../../lib/recurrence.js";

// ─── Role gates for this router ─────────────────────────────────────────
// Publish / cancel / delete are locked to admin + branch_chairman.
// Create and edit follow the Access control grid (see canCreateEvents /
// canEditEvents below). Everyone in the admin console can SEE the list —
// they need it to find and fill their checklist tasks.
// `requireRole` always allows `admin` as a universal override.
const canManageEvents = requireRole(["branch_chairman"]);

// Creating and editing events follows the Access control grid: "Create new
// events" (Yes/No) lets a role add drafts and repeat an event; "Edit" on
// Events lets it change event details. Publishing,
// cancelling and deleting stay with the Branch Chairman (canManageEvents),
// so a delegate's event goes live only after the Chairman publishes it.
// Committee chairmen (without a branch-wide office) are limited to their
// own committees' events.
function eventsGridGate(section: "events" | "events_create", message: string) {
  return async (req: AuthedRequest, res: any, next: any) => {
    try {
      const perms = await loadUserPermissions(req.user!.id);
      if (perms.isAdmin || perms.codes.has("branch_chairman")) return next();
      const access = await accessForUser(req.user!.id);
      if (access[section] === "edit") return next();
      return res.status(403).json({ error: "forbidden", message });
    } catch (err) { next(err); }
  };
}
const canCreateEvents = eventsGridGate("events_create",
  "You can't create new events. Ask the Branch Chairman to turn on \"Create new events\" for your role in Access control.");
const canEditEvents = eventsGridGate("events",
  "You can't edit events. Ask the Branch Chairman to give your role Edit on Events in Access control.");

// Branch office roles (accountant, assistants, …) given access to a section
// in the Access control grid work across ALL events — not just a
// committee's. Committee chairmen / MCM keep their committee scoping, since
// their grid access is meant for their own committee's events.
const COMMITTEE_SCOPED_CODES = new Set(["committee_chairman", "mcm"]);
async function seesAllEvents(userId: string, perms: Awaited<ReturnType<typeof loadUserPermissions>>, section: string): Promise<boolean> {
  if (isBranchWide(perms)) return true;
  const hasOfficeRole = [...perms.codes].some((c) => !COMMITTEE_SCOPED_CODES.has(c));
  if (!hasOfficeRole) return false;
  const access = await accessForUser(userId);
  return access[section] === "view" || access[section] === "edit";
}

async function assertEventCommitteeScope(userId: string, committeeIds: Array<string | null | undefined>) {
  const perms = await loadUserPermissions(userId);
  if (await seesAllEvents(userId, perms, "events")) return;
  const bad = committeeIds.filter(Boolean).some((id) => !perms.committeeChairmanOf.includes(String(id)));
  if (bad || perms.committeeChairmanOf.length === 0) {
    throw new ApiError(403, "You can only create or edit events for the committee you chair.");
  }
}

export const eventsAdminRouter = Router();

// â”€â”€â”€ helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

const AUDIENCES = ["members", "students", "all"] as const;
const MODES = ["in_person", "online", "hybrid"] as const;
const STATUSES = ["draft", "pending_approval", "approved", "published", "cancelled", "completed"] as const;

function slugify(s: string) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
}

async function uniqueSlug(base: string, excludeId?: string): Promise<string> {
  let slug = base || "event";
  let i = 1;
  while (true) {
    const candidate = i === 1 ? slug : `${slug}-${i}`;
    const rows = await db.select({ id: events.id }).from(events).where(eq(events.slug, candidate)).limit(1);
    if (!rows[0] || rows[0].id === excludeId) return candidate;
    i++;
    if (i > 50) throw new ApiError(500, "Could not generate a unique slug");
  }
}

// Event options kept in event_payment_options (see lib/eventOptions.ts).
// Only fields present in the body are changed.
function optionsPatch(body: any): Partial<EventOptions> {
  const patch: Partial<EventOptions> = {};
  if (body?.allow_pay_at_venue !== undefined) patch.pay_at_venue = Boolean(body.allow_pay_at_venue);
  if (body?.allow_non_members !== undefined) patch.allow_non_members = Boolean(body.allow_non_members);
  if (body?.non_member_fee_paise !== undefined) {
    const v = body.non_member_fee_paise;
    if (v === null || v === "") patch.non_member_fee_paise = null;
    else {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0) throw new ApiError(400, "Non-member fee must be a whole number of paise, 0 or more");
      patch.non_member_fee_paise = n;
    }
  }
  // Separate seat limits for members / non-members (blank = no separate limit).
  for (const k of ["member_capacity", "non_member_capacity"] as const) {
    if (body?.[k] === undefined) continue;
    const v = body[k];
    if (v === null || v === "") { patch[k] = null; continue; }
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new ApiError(400, `${k === "member_capacity" ? "Member" : "Non-member"} seats must be a whole number, 0 or more`);
    patch[k] = n;
  }
  return patch;
}

// Checked BEFORE anything is saved: new member / non-member limits must
// still fit the seats already booked.
async function assertPoolsFit(id: string, patch: Partial<EventOptions>) {
  if (patch.member_capacity === undefined && patch.non_member_capacity === undefined) return;
  const o = { ...(await getEventOptions(id)), ...patch };
  if (o.member_capacity == null || o.non_member_capacity == null) return;
  const total = o.member_capacity + o.non_member_capacity;
  const [ev] = await db.select({ registered_count: events.registered_count }).from(events).where(eq(events.id, id)).limit(1);
  if (ev && ev.registered_count > total) {
    throw new ApiError(400, `Member + non-member seats (${total}) can't be less than the seats already booked (${ev.registered_count}).`);
  }
}

// With both member and non-member limits set, the overall capacity is
// their sum (so "Full" and every existing capacity check stay correct).
async function syncCapacityToPools(id: string, o: EventOptions) {
  if (o.member_capacity == null || o.non_member_capacity == null) return null;
  const total = o.member_capacity + o.non_member_capacity;
  const [row] = await db.update(events).set({ capacity: total }).where(eq(events.id, id)).returning({ capacity: events.capacity });
  return row?.capacity ?? total;
}

function pickAudience(v: unknown) {
  return AUDIENCES.includes(v as any) ? (v as typeof AUDIENCES[number]) : "members";
}
function pickMode(v: unknown) {
  return MODES.includes(v as any) ? (v as typeof MODES[number]) : "in_person";
}

function parseDate(v: unknown, label: string): Date {
  const s = trim(v);
  if (!s) throw new ApiError(400, `${label} is required`);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new ApiError(400, `${label} is not a valid date`);
  return d;
}

function parseOptInt(v: unknown, label: string): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new ApiError(400, `${label} must be a non-negative number`);
  return Math.floor(n);
}

function parseHighlights(v: unknown): string[] | null {
  if (!v) return null;
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === "string") return v.split("\n").map((x) => x.trim()).filter(Boolean);
  return null;
}

// ─── GET /api/admin/events ──────────────────────────────────────────────
// Scoping rule: a committee chairman who isn't otherwise branch leadership
// sees only events from the committees they chair. Branch leadership /
// admin / treasurer (etc.) see everything.
eventsAdminRouter.get("/", async (req: AuthedRequest, res, next) => {
  try {
    const q = trim(req.query.q);
    const status = trim(req.query.status);
    const committeeId = trim(req.query.committee_id);
    // ── extended filters ─────────────────────────────────────────────────
    // Every one of these is optional. Empty / unknown values fall through
    // to "no filter" so the admin UI can wire them incrementally without
    // needing to send the full set on every request.
    const audience = trim(req.query.audience);         // members | students | all
    const mode     = trim(req.query.mode);              // in_person | online | hybrid
    const fee      = trim(req.query.fee);               // free | paid
    const seats    = trim(req.query.seats);             // available | full | unlimited
    const hasCpe   = trim(req.query.has_cpe);           // yes | no
    const fromDate = trim(req.query.from);              // yyyy-mm-dd (starts_at >= from)
    const toDate   = trim(req.query.to);                // yyyy-mm-dd (starts_at <  to+1d)
    const when     = trim(req.query.when);              // upcoming | past — quick shortcut
    // ── sort ─────────────────────────────────────────────────────────────
    const sort = trim(req.query.sort) || "starts_at";
    const dir  = trim(req.query.dir).toLowerCase() === "asc" ? "asc" : "desc";
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(5, Number(req.query.pageSize) || 20));
    const offset = (page - 1) * pageSize;

    // Look up the requester's permissions to decide whether to scope.
    const perms = await (await import("../../auth/permissions.js")).loadUserPermissions(req.user!.id);
    const isBranchLevel = await seesAllEvents(req.user!.id, perms, "events");

    const conds = [isNull(events.deleted_at)];
    if (status && STATUSES.includes(status as any)) conds.push(eq(events.status, status as any));
    if (committeeId) conds.push(eq(events.committee_id, committeeId));
    if (q) conds.push(ilike(events.title, `%${q}%`));
    if (audience && AUDIENCES.includes(audience as any)) conds.push(eq(events.audience, audience as any));
    if (mode && MODES.includes(mode as any)) conds.push(eq(events.mode, mode as any));
    if (fee === "free") conds.push(eq(events.fee_paise, 0));
    else if (fee === "paid") conds.push(sql`${events.fee_paise} > 0`);
    if (seats === "available") conds.push(sql`(${events.capacity} IS NULL OR ${events.registered_count} < ${events.capacity})`);
    else if (seats === "full") conds.push(sql`(${events.capacity} IS NOT NULL AND ${events.registered_count} >= ${events.capacity})`);
    else if (seats === "unlimited") conds.push(sql`${events.capacity} IS NULL`);
    if (hasCpe === "yes") conds.push(sql`${events.cpe_hours} > 0`);
    else if (hasCpe === "no") conds.push(sql`${events.cpe_hours} = 0`);
    if (fromDate) conds.push(sql`${events.starts_at} >= ${fromDate}::timestamptz`);
    if (toDate)   conds.push(sql`${events.starts_at} <  (${toDate}::date + INTERVAL '1 day')`);
    // 'when=upcoming' overrides an unset date range with a "starts_at >= now"
    // shortcut so the admin's default view can be a single click.
    if (when === "upcoming") conds.push(sql`${events.starts_at} >= now()`);
    else if (when === "past") conds.push(sql`${events.starts_at} <  now()`);

    // Committee chairman without branch-level role → restrict to their committees.
    if (!isBranchLevel && perms.committeeChairmanOf.length > 0) {
      conds.push(inArray(events.committee_id, perms.committeeChairmanOf));
    } else if (!isBranchLevel && perms.committeeChairmanOf.length === 0) {
      // No branch-level role AND no committees chaired → see nothing.
      return res.json({ rows: [], total: 0, page, pageSize });
    }

    // Whitelist sortable columns — anything else falls back to starts_at.
    // Composite sorts (fill_pct) live inline in the ORDER BY builder below.
    const orderExpr = (() => {
      const isAsc = dir === "asc";
      switch (sort) {
        case "title":            return isAsc ? sql`${events.title} asc`             : sql`${events.title} desc`;
        case "registered_count": return isAsc ? sql`${events.registered_count} asc`  : sql`${events.registered_count} desc`;
        case "fee_paise":        return isAsc ? sql`${events.fee_paise} asc`         : sql`${events.fee_paise} desc`;
        case "cpe_hours":        return isAsc ? sql`${events.cpe_hours} asc`         : sql`${events.cpe_hours} desc`;
        case "capacity":         return isAsc ? sql`${events.capacity} asc nulls last` : sql`${events.capacity} desc nulls last`;
        case "created_at":       return isAsc ? sql`${events.created_at} asc`        : sql`${events.created_at} desc`;
        case "fill_pct":
          // capacity NULL → treat as 0% fill so unlimited events sort last
          // when descending "most full first".
          return isAsc
            ? sql`(case when ${events.capacity} is null or ${events.capacity} = 0 then 0 else ${events.registered_count}::float / ${events.capacity} end) asc`
            : sql`(case when ${events.capacity} is null or ${events.capacity} = 0 then 0 else ${events.registered_count}::float / ${events.capacity} end) desc`;
        default:                 return isAsc ? sql`${events.starts_at} asc`         : sql`${events.starts_at} desc`;
      }
    })();

    const rows = await db
      .select({
        id: events.id,
        slug: events.slug,
        title: events.title,
        starts_at: events.starts_at,
        ends_at: events.ends_at,
        committee_id: events.committee_id,
        committee_name: committees.name,
        audience: events.audience,
        mode: events.mode,
        venue: events.venue,
        status: events.status,
        cpe_hours: events.cpe_hours,
        fee_paise: events.fee_paise,
        gst_applicable: events.gst_applicable,
        gst_percent: events.gst_percent,
        capacity: events.capacity,
        registered_count: events.registered_count,
        banner_id: events.banner_id,
        created_at: events.created_at,
        instance_id: checklistInstances.id,
        instance_status: checklistInstances.status,
      })
      .from(events)
      .leftJoin(committees, eq(committees.id, events.committee_id))
      .leftJoin(checklistInstances, and(
        eq(checklistInstances.event_id, events.id),
        isNull(checklistInstances.deleted_at),
      ))
      .where(and(...conds))
      .orderBy(orderExpr)
      .limit(pageSize)
      .offset(offset);

    const [{ total }] = await db
      .select({ total: sql<number>`count(*)::int`.as("total") })
      .from(events)
      .where(and(...conds));

    // "Registration stopped" flag for the Stop / Reopen button.
    const optsMap = await getEventOptionsMap(rows.map((r: any) => r.id)).catch(() => new Map());
    res.json({ rows: rows.map((r: any) => ({ ...r, registration_closed: !!optsMap.get(r.id)?.registration_closed })), total, page, pageSize });
  } catch (err) { handleApiError(err, res, next); }
});

// â”€â”€â”€ GET /api/admin/events/:id â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
eventsAdminRouter.get("/:id", async (req, res, next) => {
  // Static sub-paths registered later in this file (e.g. "/cancellation-requests",
  // "/export.csv") would otherwise be swallowed by this "/:id" route and
  // crash with "invalid input syntax for type uuid". Skip to them.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(req.params.id))) return next("route");
  try {
    const [row] = await db
      .select({
        event: events,
        committee_name: committees.name,
        branch_name: branches.name,
        banner_path: files.storage_path,
        banner_bucket: files.bucket,
        speaker_photo_path: speakerFilesAdmin.storage_path,
      })
      .from(events)
      .leftJoin(committees, eq(committees.id, events.committee_id))
      .leftJoin(branches, eq(branches.id, events.branch_id))
      .leftJoin(files, eq(files.id, events.banner_id))
      .leftJoin(speakerFilesAdmin, eq(speakerFilesAdmin.id, events.speaker_photo_id))
      .where(and(eq(events.id, req.params.id), isNull(events.deleted_at)))
      .limit(1);
    if (!row) throw new ApiError(404, "Event not found");

    const [{ regs }] = await db
      .select({ regs: sql<number>`count(*)::int`.as("regs") })
      .from(eventRegistrations)
      .where(and(eq(eventRegistrations.event_id, req.params.id), isNull(eventRegistrations.deleted_at)));

    let opts: EventOptions = { pay_at_venue: false, allow_non_members: false, non_member_fee_paise: null, member_capacity: null, non_member_capacity: null };
    try { opts = await getEventOptions(row.event.id); } catch { /* table not ready */ }
    let extraSpeakers: ExtraSpeaker[] = [];
    try { extraSpeakers = await getExtraSpeakers(row.event.id); } catch { /* table not ready */ }
    let speakerEmails = new Map<number, string>();
    let speakerAccess: Awaited<ReturnType<typeof getSpeakerAccess>> = [];
    try {
      speakerEmails = await getSpeakerEmails(row.event.id);
      speakerAccess = await getSpeakerAccess(row.event.id);
    } catch { /* table not ready */ }

    let activity: string | null = null;
    try { activity = await getEventActivity(row.event.id); } catch { /* table not ready */ }

    res.json({
      ...row.event,
      activity,
      allow_pay_at_venue: opts.pay_at_venue,
      member_capacity: opts.member_capacity,
      non_member_capacity: opts.non_member_capacity,
      allow_non_members: opts.allow_non_members,
      non_member_fee_paise: opts.non_member_fee_paise,
      committee_name: row.committee_name,
      branch_name: row.branch_name,
      banner_url: row.banner_path ? storage().url(row.banner_path) : null,
      speaker_photo_url: row.speaker_photo_path ? storage().url(row.speaker_photo_path) : null,
      extra_speakers: extraSpeakers.map((s, i) => ({ ...s, email: speakerEmails.get(i + 1) ?? null })),
      speaker_email: speakerEmails.get(0) ?? null,
      // Everyone with chat access — includes people added before speaker
      // emails existed, so the form can keep them.
      speaker_access: speakerAccess,
      registrations_total: regs,
    });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/events ──────────────────────────────────────────────
// Create gate: "Create new events" in Access control (committee chairmen: own committee).
eventsAdminRouter.post("/", canCreateEvents, async (req: AuthedRequest, res, next) => {
  try {
    const title = need(trim(req.body.title), "Title");
    const extraSpeakers = parseExtraSpeakers(req.body.extra_speakers) ?? [];
    const mainSpeakerEmail = cleanSpeakerEmail(req.body.speaker_email);
    const committee_id = need(trim(req.body.committee_id), "Committee");
    await assertEventCommitteeScope(req.user!.id, [committee_id]);
    const starts_at = parseDate(req.body.starts_at, "Start time");
    const ends_at = parseDate(req.body.ends_at, "End time");
    if (ends_at <= starts_at) throw new ApiError(400, "End time must be after start time");

    const audience = pickAudience(req.body.audience);
    const mode = pickMode(req.body.mode);
    const venue = trim(req.body.venue) || null;
    const online_url = trim(req.body.online_url) || null;
    if (mode === "online" && !online_url) throw new ApiError(400, "Online URL is required for online events");
    if (mode !== "online" && !venue) throw new ApiError(400, "Venue is required for in-person/hybrid events");

    const description = trim(req.body.description) || null;
    const branch_id = trim(req.body.branch_id) || null;
    // Display-only CPE hour label. Empty / missing → 0. Half-hour steps
    // are enforced by the UI; server just clamps at ≥ 0 and stores with
    // one decimal.
    const cpe_hours_n = req.body.cpe_hours === undefined || req.body.cpe_hours === "" ? 0 : Number(req.body.cpe_hours);
    if (!Number.isFinite(cpe_hours_n) || cpe_hours_n < 0) throw new ApiError(400, "CPE hours must be a non-negative number");
    const fee_paise = parseOptInt(req.body.fee_paise, "Fee") ?? 0;
    const gst_applicable = Boolean(req.body.gst_applicable);
    const gst_percent_n = req.body.gst_percent === undefined || req.body.gst_percent === ""
      ? 18
      : Number(req.body.gst_percent);
    if (!Number.isFinite(gst_percent_n) || gst_percent_n < 0 || gst_percent_n > 28) {
      throw new ApiError(400, "GST percent must be between 0 and 28");
    }
    const capacity = parseOptInt(req.body.capacity, "Capacity");
    const program_type = trim(req.body.program_type) || null;
    const highlights = parseHighlights(req.body.highlights);
    const banner_id = trim(req.body.banner_id) || null;
    const recurrence_rrule = trim(req.body.recurrence_rrule) || null;
    const speaker_name     = trim(req.body.speaker_name) || null;
    const speaker_bio      = trim(req.body.speaker_bio)  || null;
    const speaker_photo_id = trim(req.body.speaker_photo_id) || null;

    const slug = await uniqueSlug(trim(req.body.slug) ? slugify(trim(req.body.slug)) : slugify(title));

    const [row] = await db
      .insert(events)
      .values({
        slug,
        title,
        description,
        committee_id,
        branch_id,
        audience,
        mode,
        venue,
        online_url,
        starts_at,
        ends_at,
        cpe_hours: cpe_hours_n.toFixed(1),
        fee_paise,
        gst_applicable,
        gst_percent: gst_percent_n.toFixed(2),
        capacity,
        status: "draft",
        banner_id,
        recurrence_rrule,
        highlights,
        program_type,
        speaker_name,
        speaker_bio,
        speaker_photo_id,
        created_by: req.user!.id,
      })
      .returning();

    const created = await setEventOptions(row.id, optionsPatch(req.body));
    const pooledCapacity = await syncCapacityToPools(row.id, created);
    if (pooledCapacity != null) row.capacity = pooledCapacity;
    const extra_speakers = await setExtraSpeakers(row.id, extraSpeakers);
    const speaker_access = await syncSpeakerAccess(row.id, speakerSlots(row.speaker_name, mainSpeakerEmail, extraSpeakers), req.user!.id);
    const activity = await setEventActivity(row.id, req.body.activity);
    res.status(201).json({ speaker_access, activity, ...row, allow_pay_at_venue: created.pay_at_venue, allow_non_members: created.allow_non_members, non_member_fee_paise: created.non_member_fee_paise, member_capacity: created.member_capacity, non_member_capacity: created.non_member_capacity, extra_speakers });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── PATCH /api/admin/events/:id ─────────────────────────────────────────
// Edit gate: admin + branch_chairman only.
eventsAdminRouter.patch("/:id", canEditEvents, async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id);
    const [existing] = await db.select().from(events).where(and(eq(events.id, id), isNull(events.deleted_at))).limit(1);
    if (!existing) throw new ApiError(404, "Event not found");
    await assertEventCommitteeScope(req.user!.id, [existing.committee_id, req.body.committee_id !== undefined ? trim(req.body.committee_id) : null]);

    const patch: Record<string, any> = { updated_at: new Date() };

    if (req.body.title !== undefined) {
      const title = need(trim(req.body.title), "Title");
      patch.title = title;
    }
    if (req.body.slug !== undefined) {
      const desired = slugify(trim(req.body.slug));
      patch.slug = await uniqueSlug(desired || slugify(existing.title), id);
    }
    if (req.body.description !== undefined) patch.description = trim(req.body.description) || null;
    if (req.body.committee_id !== undefined) patch.committee_id = need(trim(req.body.committee_id), "Committee");
    if (req.body.branch_id !== undefined) patch.branch_id = trim(req.body.branch_id) || null;
    if (req.body.audience !== undefined) patch.audience = pickAudience(req.body.audience);
    if (req.body.mode !== undefined) patch.mode = pickMode(req.body.mode);
    if (req.body.venue !== undefined) patch.venue = trim(req.body.venue) || null;
    if (req.body.online_url !== undefined) patch.online_url = trim(req.body.online_url) || null;
    if (req.body.starts_at !== undefined) patch.starts_at = parseDate(req.body.starts_at, "Start time");
    if (req.body.ends_at !== undefined) patch.ends_at = parseDate(req.body.ends_at, "End time");
    if (req.body.cpe_hours !== undefined) {
      const n = Number(req.body.cpe_hours);
      if (!Number.isFinite(n) || n < 0) throw new ApiError(400, "CPE hours must be a non-negative number");
      patch.cpe_hours = n.toFixed(1);
    }
    if (req.body.fee_paise !== undefined) patch.fee_paise = parseOptInt(req.body.fee_paise, "Fee") ?? 0;
    if (req.body.gst_applicable !== undefined) patch.gst_applicable = Boolean(req.body.gst_applicable);
    if (req.body.gst_percent !== undefined) {
      const n = req.body.gst_percent === "" ? 18 : Number(req.body.gst_percent);
      if (!Number.isFinite(n) || n < 0 || n > 28) throw new ApiError(400, "GST percent must be between 0 and 28");
      patch.gst_percent = n.toFixed(2);
    }
    if (req.body.capacity !== undefined) patch.capacity = parseOptInt(req.body.capacity, "Capacity");
    if (req.body.program_type !== undefined) patch.program_type = trim(req.body.program_type) || null;
    if (req.body.highlights !== undefined) patch.highlights = parseHighlights(req.body.highlights);
    if (req.body.banner_id !== undefined) patch.banner_id = trim(req.body.banner_id) || null;
    if (req.body.recurrence_rrule !== undefined) patch.recurrence_rrule = trim(req.body.recurrence_rrule) || null;
    if (req.body.speaker_name !== undefined)     patch.speaker_name     = trim(req.body.speaker_name) || null;
    if (req.body.speaker_bio !== undefined)      patch.speaker_bio      = trim(req.body.speaker_bio)  || null;
    if (req.body.speaker_photo_id !== undefined) patch.speaker_photo_id = trim(req.body.speaker_photo_id) || null;

    // Status changes go through dedicated endpoints (publish/cancel).
    delete patch.status;

    const startsAt = patch.starts_at ?? existing.starts_at;
    const endsAt = patch.ends_at ?? existing.ends_at;
    if (endsAt <= startsAt) throw new ApiError(400, "End time must be after start time");

    const extraSpeakers = parseExtraSpeakers(req.body.extra_speakers);
    const mainSpeakerEmail = cleanSpeakerEmail(req.body.speaker_email);
    const optPatch = optionsPatch(req.body);
    await assertPoolsFit(id, optPatch);
    const [row] = await db.update(events).set(patch).where(eq(events.id, id)).returning();
    const o = await setEventOptions(id, optPatch);
    const pooledCapacity = await syncCapacityToPools(id, o);
    if (pooledCapacity != null) row.capacity = pooledCapacity;
    const extra_speakers = extraSpeakers ? await setExtraSpeakers(id, extraSpeakers) : await getExtraSpeakers(id);
    // The event form always sends the full speaker list; other callers
    // (status changes etc.) don't, and must not touch chat access.
    const speaker_access = extraSpeakers
      ? await syncSpeakerAccess(id, speakerSlots(row.speaker_name, mainSpeakerEmail, extraSpeakers), (req as AuthedRequest).user?.id ?? null)
      : undefined;
    const activity = await setEventActivity(id, req.body.activity);
    res.json({ speaker_access, activity, ...row, allow_pay_at_venue: o.pay_at_venue, allow_non_members: o.allow_non_members, non_member_fee_paise: o.non_member_fee_paise, member_capacity: o.member_capacity, non_member_capacity: o.non_member_capacity, extra_speakers });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/events/:id/publish ──────────────────────────────────
// Branch chairman / admin only (gated by canManageEvents).
//
// Two paths:
//   1. Happy path: there's an attached checklist instance AND it's in
//      'approved' status. The endpoint just flips events.status to
//      'published'. (Note: the auto-publish trigger from migration 0012
//      already does this on checklist approval, so reaching here usually
//      means an event without a checklist OR a re-publish.)
//   2. Override path: the caller passes ?override=true. The event publishes
//      EVEN IF the checklist isn't fully approved. We record a row in
//      event_override_log with a JSON snapshot of stage states + the
//      optional reason text. This is the audit trail the chairman has to
//      account for at the next committee meeting.
//
// Without ?override=true AND with an incomplete checklist, the endpoint
// returns 400 — forcing the chairman to make an explicit decision rather
// than silently rubber-stamping.
eventsAdminRouter.post("/:id/publish", canManageEvents, async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id);
    const override = String(req.query.override ?? "") === "true";
    const reason = trim(req.body?.reason) || null;

    // All reads + writes happen inside a single transaction with a row lock
    // on the event. Without this, two admins clicking Publish at the same
    // moment both pass the "not yet published" check and both insert an
    // override audit row — producing duplicate audit entries (possibly with
    // contradictory reasons) for a single publish.
    const row = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(events)
        .where(and(eq(events.id, id), isNull(events.deleted_at)))
        .for("update")
        .limit(1);

      if (!existing) throw new ApiError(404, "Event not found");
      if (existing.status === "cancelled") throw new ApiError(400, "Cancelled events cannot be republished");
      // Idempotent: another concurrent caller already published. Return the
      // current state and skip the override-audit insert so we never write
      // a duplicate audit row.
      if (existing.status === "published") return existing;

      // Look for an attached checklist instance. Only one per event in
      // practice; we pick the most recent non-deleted one.
      const [inst] = await tx
        .select({ id: checklistInstances.id, status: checklistInstances.status })
        .from(checklistInstances)
        .where(and(eq(checklistInstances.event_id, id), isNull(checklistInstances.deleted_at)))
        .orderBy(desc(checklistInstances.created_at))
        .limit(1);

      if (inst && inst.status !== "approved" && !override) {
        throw new ApiError(400,
          "Checklist is not fully approved. To publish anyway, retry with ?override=true and optionally a reason in the body.",
        );
      }

      // Override audit row — only written if override path was used AND we
      // actually need to publish (i.e. status wasn't already 'published').
      if (override) {
        const stages = inst ? await tx
          .select({ stage_code: checklistInstanceApprovals.stage_code, status: checklistInstanceApprovals.status })
          .from(checklistInstanceApprovals)
          .where(eq(checklistInstanceApprovals.instance_id, inst.id))
          : [];
        const stateSnapshot: Record<string, string> = {};
        for (const s of stages) stateSnapshot[s.stage_code] = s.status;
        stateSnapshot._instance_status = inst?.status ?? "(no checklist)";

        await tx.insert(eventOverrideLog).values({
          event_id: id,
          actor_id: req.user?.id ?? null,
          reason,
          checklist_state: stateSnapshot,
        });
      }

      const [updated] = await tx.update(events)
        .set({ status: "published", updated_at: new Date() })
        .where(eq(events.id, id))
        .returning();
      return updated;
    });

    res.json(row);
  } catch (err) { handleApiError(err, res, next); }
});

// â”€â”€â”€ POST /api/admin/events/:id/cancel â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
eventsAdminRouter.post("/:id/cancel", canManageEvents, async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const [existing] = await db.select().from(events).where(and(eq(events.id, id), isNull(events.deleted_at))).limit(1);
    if (!existing) throw new ApiError(404, "Event not found");
    if (existing.status === "cancelled") return res.json(existing);
    const [row] = await db.update(events).set({ status: "cancelled", updated_at: new Date() }).where(eq(events.id, id)).returning();
    res.json(row);
  } catch (err) { handleApiError(err, res, next); }
});

// â”€â”€â”€ DELETE /api/admin/events/:id â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
eventsAdminRouter.delete("/:id", canManageEvents, async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const [row] = await db.update(events).set({ deleted_at: new Date() }).where(and(eq(events.id, id), isNull(events.deleted_at))).returning();
    if (!row) throw new ApiError(404, "Event not found");
    res.json({ ok: true });
  } catch (err) { handleApiError(err, res, next); }
});

// â”€â”€â”€ GET /api/admin/events/_meta/lookups â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Returns committee + branch dropdown options for the create/edit form.
eventsAdminRouter.get("/_meta/lookups", async (_req, res, next) => {
  try {
    const cs = await db.select({ id: committees.id, code: committees.code, name: committees.name }).from(committees).where(eq(committees.active, true)).orderBy(asc(committees.name));
    const bs = await db.select({ id: branches.id, code: branches.code, name: branches.name }).from(branches).where(eq(branches.active, true)).orderBy(asc(branches.name));
    res.json({ committees: cs, branches: bs });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /api/admin/events/:id/comparables ──────────────────────────────
// Returns up to 5 past events from the same committee with attendance +
// fee data so the chairman has context when approving / publishing. This
// powers the "comparable events" panel in the event drawer.
//
// Comparable = same committee, status='completed' OR past starts_at,
// ordered by starts_at DESC. We also project registered_count and
// attended count so the approver can eyeball capacity / no-show rates.
eventsAdminRouter.get("/:id/comparables", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const [target] = await db
      .select({ id: events.id, committee_id: events.committee_id })
      .from(events)
      .where(and(eq(events.id, id), isNull(events.deleted_at)))
      .limit(1);
    if (!target) throw new ApiError(404, "Event not found");
    if (!target.committee_id) return res.json({ rows: [], summary: null });

    const rows = await db
      .select({
        id:               events.id,
        title:            events.title,
        starts_at:        events.starts_at,
        capacity:         events.capacity,
        fee_paise:        events.fee_paise,
        registered_count: events.registered_count,
        attended_count: sql<number>`(
          SELECT COUNT(*)::int FROM event_registrations er
          WHERE er.event_id = ${events.id}
            AND er.status = 'attended'
            AND er.deleted_at IS NULL
        )`.as("attended_count"),
      })
      .from(events)
      .where(and(
        eq(events.committee_id, target.committee_id),
        ne(events.id, id),
        isNull(events.deleted_at),
        sql`${events.starts_at} < NOW()`,
      ))
      .orderBy(desc(events.starts_at))
      .limit(5);

    // Aggregate quick numbers for the panel headline.
    const summary = rows.length > 0 ? {
      avg_registered: Math.round(rows.reduce((s, r) => s + (r.registered_count ?? 0), 0) / rows.length),
      avg_attended:   Math.round(rows.reduce((s, r) => s + (r.attended_count ?? 0), 0) / rows.length),
      avg_fee_paise:  Math.round(rows.reduce((s, r) => s + (r.fee_paise ?? 0), 0) / rows.length),
      sample_size:    rows.length,
    } : null;

    res.json({ rows, summary });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/events/:id/repeat ────────────────────────────────────
// Materialise N follow-on occurrences from a "seed" event. Each occurrence
// is a real events row that inherits the seed's metadata except dates;
// children are linked via recurrence_parent_id so the series can be
// queried + edited as a group later.
//
// Body: { freq: 'DAILY'|'WEEKLY'|'MONTHLY', interval?: int, count?: int, until?: iso }
// Provide one of count/until. Hard cap: 52 children per call.
eventsAdminRouter.post("/:id/repeat", canCreateEvents, async (req: AuthedRequest, res, next) => {
  try {
    const id = trim(req.params.id);
    const freq = trim(req.body?.freq);
    if (!["DAILY", "WEEKLY", "MONTHLY"].includes(freq)) {
      throw new ApiError(400, "freq must be one of DAILY, WEEKLY, MONTHLY");
    }
    const interval = req.body?.interval != null ? Math.max(1, Number(req.body.interval)) : 1;
    const count = req.body?.count != null ? Math.min(52, Math.max(2, Number(req.body.count))) : null;
    const until = req.body?.until ? new Date(req.body.until) : null;
    if (!count && !until) throw new ApiError(400, "Provide either 'count' or 'until'");

    const [seed] = await db
      .select()
      .from(events)
      .where(and(eq(events.id, id), isNull(events.deleted_at)))
      .limit(1);
    if (!seed) throw new ApiError(404, "Event not found");
    await assertEventCommitteeScope(req.user!.id, [seed.committee_id]);
    if (seed.recurrence_parent_id) {
      throw new ApiError(400, "This event is already a child of another series — expand from the parent");
    }

    const occurrences = expandRecurrence(seed.starts_at, seed.ends_at, {
      freq: freq as RecurrenceFreq,
      interval,
      count: count ?? undefined,
      until,
    });

    // First occurrence is the seed itself — write the rrule onto it.
    const rrule = specToRrule({ freq: freq as RecurrenceFreq, interval, count: count ?? undefined, until });
    await db.update(events)
      .set({ recurrence_rrule: rrule, updated_at: new Date() })
      .where(eq(events.id, seed.id));

    // Build child rows from index 1 onwards.
    const children = occurrences.slice(1);
    const inserted: Array<{ id: string; slug: string; starts_at: Date }> = [];
    let i = 2;
    for (const occ of children) {
      // Suffix slug with the occurrence's date so each is unique + readable.
      const dateTag = occ.start.toISOString().slice(0, 10);
      const baseSlug = `${seed.slug.replace(/-\d{4}-\d{2}-\d{2}$/, "")}-${dateTag}`;
      const slug = await uniqueSlug(baseSlug);

      const [row] = await db.insert(events).values({
        slug,
        title: seed.title,
        description: seed.description,
        committee_id: seed.committee_id,
        branch_id: seed.branch_id,
        audience: seed.audience,
        mode: seed.mode,
        venue: seed.venue,
        online_url: seed.online_url,
        starts_at: occ.start,
        ends_at: occ.end,
        cpe_hours: seed.cpe_hours,
        fee_paise: seed.fee_paise,
        capacity: seed.capacity,
        registered_count: 0,
        status: seed.status,
        banner_id: seed.banner_id,
        recurrence_parent_id: seed.id,
        recurrence_rrule: rrule,
        highlights: seed.highlights,
        program_type: seed.program_type,
        created_by: req.user!.id,
      }).returning({ id: events.id, slug: events.slug, starts_at: events.starts_at });
      inserted.push(row);
      i++;
    }

    res.status(201).json({
      seed_id: seed.id,
      rrule,
      occurrences: occurrences.length,
      created: inserted.length,
      children: inserted,
    });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── GET /api/admin/events/:id/series ─────────────────────────────────────
// Return the full series this event belongs to (seed + every child). Used
// by the admin UI's "Edit series" flow to choose between "this occurrence"
// and "all occurrences".
eventsAdminRouter.get("/:id/series", async (req, res, next) => {
  try {
    const id = trim(req.params.id);
    const [event] = await db.select().from(events).where(eq(events.id, id)).limit(1);
    if (!event) throw new ApiError(404, "Event not found");

    const seedId = event.recurrence_parent_id ?? event.id;
    const series = await db
      .select({
        id: events.id,
        slug: events.slug,
        title: events.title,
        starts_at: events.starts_at,
        ends_at: events.ends_at,
        status: events.status,
        registered_count: events.registered_count,
        is_seed: sql<boolean>`${events.id} = ${seedId}`.as("is_seed"),
      })
      .from(events)
      .where(and(
        sql`(${events.id} = ${seedId} OR ${events.recurrence_parent_id} = ${seedId})`,
        isNull(events.deleted_at),
      ))
      .orderBy(asc(events.starts_at));

    res.json({ seed_id: seedId, rows: series });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── PATCH /api/admin/events/:id/series ───────────────────────────────────
// Apply a patch to every event in the series (or to future occurrences
// only via ?from=future). Body shape is the same as PATCH /:id — only
// fields you include get updated. Useful for "rename the whole series"
// or "change the venue from next week onwards".
// ─── POST /api/admin/events/:id/registration { open: boolean } ───────────
// Stop (or reopen) bookings for an event even when seats are left. People
// already booked keep their seats; nobody new can book while it's stopped.
eventsAdminRouter.post("/:id/registration", canEditEvents, async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id);
    const open = req.body?.open === true;
    const [ev] = await db.select({ id: events.id, title: events.title, committee_id: events.committee_id })
      .from(events).where(and(eq(events.id, id), isNull(events.deleted_at))).limit(1);
    if (!ev) throw new ApiError(404, "Event not found");
    await assertEventCommitteeScope(req.user!.id, [ev.committee_id]);
    await setEventOptions(id, { registration_closed: !open });
    await logAudit({
      entity_type: "event", entity_id: id, action: open ? "registration_reopened" : "registration_stopped",
      actor: { user_id: req.user!.id, ip: req.ip },
      after: { registration_closed: !open },
      note: `${open ? "Reopened" : "Stopped"} registration for "${ev.title}"`,
    }).catch(() => {});
    res.json({ ok: true, registration_closed: !open });
  } catch (err) { handleApiError(err, res, next); }
});

eventsAdminRouter.patch("/:id/series", canEditEvents, async (req: AuthedRequest, res, next) => {
  try {
    const id = trim(req.params.id);
    const scope = trim(req.query.from) === "future" ? "future" : "all";

    const [event] = await db.select().from(events).where(eq(events.id, id)).limit(1);
    if (!event) throw new ApiError(404, "Event not found");
    await assertEventCommitteeScope(req.user!.id, [event.committee_id, "committee_id" in req.body ? trim(req.body.committee_id) : null]);
    const seedId = event.recurrence_parent_id ?? event.id;

    const patch: Record<string, unknown> = {};
    if ("title" in req.body)        patch.title = trim(req.body.title);
    if ("description" in req.body)  patch.description = trim(req.body.description) || null;
    if ("venue" in req.body)        patch.venue = trim(req.body.venue) || null;
    if ("online_url" in req.body)   patch.online_url = trim(req.body.online_url) || null;
    if ("audience" in req.body)     patch.audience = pickAudience(req.body.audience);
    if ("mode" in req.body)         patch.mode = pickMode(req.body.mode);
    if ("fee_paise" in req.body)    patch.fee_paise = parseOptInt(req.body.fee_paise, "fee_paise") ?? 0;
    if ("capacity" in req.body)     patch.capacity = parseOptInt(req.body.capacity, "capacity");
    if ("highlights" in req.body)   patch.highlights = parseHighlights(req.body.highlights);
    if (Object.keys(patch).length === 0) throw new ApiError(400, "Provide at least one field to update");
    patch.updated_at = new Date();

    const conds: any[] = [
      sql`(${events.id} = ${seedId} OR ${events.recurrence_parent_id} = ${seedId})`,
      isNull(events.deleted_at),
    ];
    if (scope === "future") {
      conds.push(sql`${events.starts_at} >= ${event.starts_at}`);
    }

    const result = await db.update(events).set(patch as any).where(and(...conds)).returning({ id: events.id });
    res.json({ ok: true, updated: result.length, scope });
  } catch (err) { handleApiError(err, res, next); }
});


// ─── GET /api/admin/events/cancellation-requests ─────────────────────────
// All pending cancellation requests across the branch — the admin review
// queue. Scoped by role: branch leadership sees everything; a committee
// chairman sees only requests for events in their committees.
eventsAdminRouter.get("/cancellation-requests", async (req: AuthedRequest, res, next) => {
  try {
    const perms = await (await import("../../auth/permissions.js")).loadUserPermissions(req.user!.id);
    const isBranchLevel = await seesAllEvents(req.user!.id, perms, "cancellations");

    const conds: any[] = [
      isNull(eventRegistrations.deleted_at),
      sql`${eventRegistrations.cancellation_requested_at} IS NOT NULL`,
      sql`${eventRegistrations.cancellation_decided_at} IS NULL`,
    ];
    if (!isBranchLevel) {
      if (perms.committeeChairmanOf.length === 0) {
        return res.json({ rows: [] });
      }
      conds.push(inArray(events.committee_id, perms.committeeChairmanOf));
    }

    const rows = await db
      .select({
        registration_id: eventRegistrations.id,
        event_id:        events.id,
        event_slug:      events.slug,
        event_title:     events.title,
        event_starts_at: events.starts_at,
        committee_name:  committees.name,
        member_id:       users.id,
        member_name:     users.name,
        member_email:    users.email,
        payment_id:      eventRegistrations.payment_id,
        reg_status:      eventRegistrations.status,
        requested_at:    eventRegistrations.cancellation_requested_at,
        reason:          eventRegistrations.cancellation_reason,
      })
      .from(eventRegistrations)
      .innerJoin(events, eq(events.id, eventRegistrations.event_id))
      .innerJoin(users, eq(users.id, eventRegistrations.user_id))
      .leftJoin(committees, eq(committees.id, events.committee_id))
      .where(and(...conds))
      .orderBy(desc(eventRegistrations.cancellation_requested_at));

    res.json({ rows });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/events/registrations/:id/approve-cancellation ─────────
// Admin approves the user's cancellation request. Delegates to the shared
// performRegistrationCancellation helper (flips status, decrements counter,
// promotes waitlist). For paid registrations, flags the payment with
// needs_refund so the treasurer picks it up from the refund queue.
// Who may approve / reject a member's cancellation request: branch
// leadership for any event, or a committee chairman for events of the
// committee they chair. Mirrors the scoping of GET /cancellation-requests,
// so everyone who can SEE a request in the queue can also act on it.
async function canDecideCancellation(req: AuthedRequest, res: any, next: any) {
  try {
    const perms = await (await import("../../auth/permissions.js")).loadUserPermissions(req.user!.id);
    const isBranchLevel = isBranchWide(perms, { includeTreasurer: false });
    if (isBranchLevel) return next();
    // Office roles with Edit on "Cancellation requests" in Access control.
    if ([...perms.codes].some((c) => !COMMITTEE_SCOPED_CODES.has(c) && c !== "branch_treasurer")
        && (await accessForUser(req.user!.id)).cancellations === "edit") return next();
    if (perms.committeeChairmanOf.length > 0) {
      const [row] = await db
        .select({ committee_id: events.committee_id })
        .from(eventRegistrations)
        .innerJoin(events, eq(events.id, eventRegistrations.event_id))
        .where(eq(eventRegistrations.id, String(req.params.id)))
        .limit(1);
      if (row?.committee_id && perms.committeeChairmanOf.includes(row.committee_id)) return next();
    }
    return res.status(403).json({ error: "forbidden", message: "Only branch leadership or this event's committee chairman can decide cancellation requests" });
  } catch (err) { next(err); }
}

eventsAdminRouter.post("/registrations/:id/approve-cancellation", canDecideCancellation, async (req: AuthedRequest, res, next) => {
  try {
    const registrationId = need(trim(req.params.id), "Registration ID");

    // Pre-flight: confirm there's actually a pending request. Approving a
    // registration that was already cancelled or has no pending request is
    // a bug on the admin UI's side, so reject with a 400.
    const [reg] = await db.select().from(eventRegistrations).where(eq(eventRegistrations.id, registrationId)).limit(1);
    if (!reg) throw new ApiError(404, "Registration not found");
    if (!reg.cancellation_requested_at || reg.cancellation_decided_at) {
      throw new ApiError(400, "No pending cancellation request on this registration");
    }

    // Stamp the decision BEFORE performing the cancellation so the audit
    // trail survives even if the cancellation transaction fails.
    await db.update(eventRegistrations).set({
      cancellation_decided_at: new Date(),
      cancellation_decided_by: req.user!.id,
      cancellation_decision:   "approved",
    }).where(eq(eventRegistrations.id, reg.id));

    const result = await performRegistrationCancellation(registrationId);

    // Flag the payment for treasurer refund if this was a paid registration.
    // Uses the same metadata.needs_refund convention as the sold-out flow in
    // confirm.ts so both refund types land in one admin queue.
    let refundLine = "This was a free event — nothing to refund.";
    let refundLineShort = "";
    if (reg.payment_id) {
      const [payment] = await db.select().from(payments).where(eq(payments.id, reg.payment_id)).limit(1);
      if (payment && payment.status === "success") {
        // A group booking pays for several seats in one payment — only this
        // seat's share is owed back. Several cancellations on one booking
        // add up.
        const meta = (payment.metadata as Record<string, any>) || {};
        // seat_prices maps each seat holder's user id → their price incl. GST
        // (members and non-members can pay different amounts).
        const seatPrice = Number(meta.seat_prices?.[reg.user_id]) || 0;
        const seats = Number(meta.seat_count) || 1;
        const perSeat = seatPrice || Number(meta.per_seat_paise) || Math.round(payment.amount_paise / seats);
        const alreadyOwed = Number(meta.needs_refund_paise) || 0;
        const owed = Math.min(payment.amount_paise, alreadyOwed + perSeat);
        await db.update(payments).set({
          metadata: { ...meta, needs_refund: "cancellation_approved", needs_refund_paise: owed },
          updated_at: new Date(),
        }).where(eq(payments.id, payment.id));
        refundLine = "Your paid amount will be refunded to the original payment method by the branch treasurer within 5–7 business days.";
        refundLineShort = "Refund to source: 5–7 business days.";
      } else if (payment && payment.provider === "pay_at_venue" && payment.status === "pending") {
        // Unpaid pay-at-venue seat: reduce what's due, or close it when no
        // seat on this booking is left.
        const [{ left }] = await db.select({ left: sql<number>`count(*)::int` }).from(eventRegistrations)
          .where(and(eq(eventRegistrations.payment_id, payment.id), isNull(eventRegistrations.deleted_at)));
        const perSeat = Number((payment.metadata as any)?.per_seat_paise) || 0;
        await db.update(payments).set(left > 0 && perSeat > 0
          ? { amount_paise: perSeat * left, metadata: { ...(payment.metadata as object || {}), seat_count: left }, updated_at: new Date() }
          : left > 0
            ? { updated_at: new Date() }
            : { status: "failed", rejected_reason: "Registration cancelled before paying at the venue", updated_at: new Date() },
        ).where(eq(payments.id, payment.id));
        refundLine = "Nothing was paid yet, so there is nothing to refund.";
      }
    }

    // Fire waitlist-promotion email (if someone got promoted) + the member's
    // approval confirmation. Both outside the txn.
    if (result.promoted) {
      notifyWaitlistPromotion(result.event, result.promoted.user_id);
    }
    const startsAt = result.event.starts_at instanceof Date ? result.event.starts_at : new Date(result.event.starts_at);
    notifyAsync({
      user_id: reg.user_id,
      template_key: "cancellation_approved_payer",
      vars: {
        event_title: result.event.title,
        event_date:  startsAt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium" }),
        refund_line: refundLine,
        refund_line_short: refundLineShort,
      },
      link_url: "/dashboard",
    });

    res.json({ ok: true, promoted: !!result.promoted });
  } catch (err) { handleApiError(err, res, next); }
});

// ─── POST /api/admin/events/registrations/:id/reject-cancellation ──────────
// Admin declines the user's cancellation request. Clears the pending state
// so the user could file a fresh request later with a better reason. The
// admin's rejection reason is stored + emailed to the user.
eventsAdminRouter.post("/registrations/:id/reject-cancellation", canDecideCancellation, async (req: AuthedRequest, res, next) => {
  try {
    const registrationId = need(trim(req.params.id), "Registration ID");
    const rejectReason = need(trim(req.body?.reject_reason), "Rejection reason").slice(0, 1000);
    if (rejectReason.length < 5) throw new ApiError(400, "Please give a short reason (at least 5 characters)");

    const [reg] = await db.select().from(eventRegistrations).where(eq(eventRegistrations.id, registrationId)).limit(1);
    if (!reg) throw new ApiError(404, "Registration not found");
    if (!reg.cancellation_requested_at || reg.cancellation_decided_at) {
      throw new ApiError(400, "No pending cancellation request on this registration");
    }

    await db.update(eventRegistrations).set({
      cancellation_decided_at:    new Date(),
      cancellation_decided_by:    req.user!.id,
      cancellation_decision:      "rejected",
      cancellation_reject_reason: rejectReason,
    }).where(eq(eventRegistrations.id, reg.id));

    // Member-facing rejection notification. Pull event + user details for
    // the template.
    const [event] = await db.select().from(events).where(eq(events.id, reg.event_id)).limit(1);
    const rejectShort = rejectReason.length > 60 ? rejectReason.slice(0, 57) + "…" : rejectReason;
    if (event) {
      const startsAt = event.starts_at instanceof Date ? event.starts_at : new Date(event.starts_at);
      notifyAsync({
        user_id: reg.user_id,
        template_key: "cancellation_rejected_payer",
        vars: {
          event_title: event.title,
          event_date:  startsAt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium" }),
          reject_reason: rejectReason,
          reject_reason_short: rejectShort,
        },
        link_url: "/dashboard",
      });
    }

    res.json({ ok: true });
  } catch (err) { handleApiError(err, res, next); }
});

