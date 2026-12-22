// Role-based access control for the admin console, editable by the Branch
// Chairman and Admin from /admin/access-control.
//
// The grid is SECTIONS (rows) × ACCESS ROLES (columns); each cell is
//   hidden — not in the sidebar, server refuses the section's API
//   view   — page opens, server allows reads (GET) only
//   edit   — full use (reads + writes)
//
// Defaults below mirror the sidebar rules that existed before this feature,
// so nothing changes until someone edits the grid. Saved changes live in
// role_section_access and override the defaults cell by cell.
//
// What the grid does NOT change (kept fixed on purpose):
//   • LOCKED sections (users & roles, site settings, audit log, …) — admin only.
//   • Specific sensitive actions inside a section that already check a
//     particular office — e.g. publishing events (Chairman), stage-wise
//     approvals, committee scoping for committee chairmen.
//   • Dashboard data (/home, alerts, treasurer analytics) — tied to dashboards.
//   • "Lookup" reads (event list, committees, vendors…) that other pages use
//     for dropdowns stay readable by everyone in the admin console.

import type { Response, NextFunction } from "express";
import { sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { loadUserPermissions, type UserPermissions } from "../auth/permissions.js";
import type { AuthedRequest } from "../middleware/requireUser.js";

export type Level = "hidden" | "view" | "edit";
export const LEVELS: Level[] = ["hidden", "view", "edit"];
const RANK: Record<Level, number> = { hidden: 0, view: 1, edit: 2 };

// Columns of the grid. `wicasa_chairman` is derived (committee chairman of
// the WICASA committee), the rest are role codes.
export const ACCESS_ROLES: Array<{ key: string; label: string; fixed?: Level }> = [
  // The Branch Chairman always has full access to every configurable
  // section — the column is shown but can't be changed.
  { key: "branch_chairman",      label: "Branch Chairman", fixed: "edit" },
  { key: "branch_vice_chairman", label: "Vice Chairman" },
  { key: "branch_secretary",     label: "Secretary" },
  { key: "branch_treasurer",     label: "Treasurer" },
  { key: "committee_chairman",   label: "Committee Chairman" },
  { key: "wicasa_chairman",      label: "WICASA Chairman" },
  { key: "mcm",                  label: "MCM Member" },
  { key: "branch_manager",       label: "Branch In-charge" },
  { key: "accountant",           label: "Accountant" },
  { key: "branch_assistant",     label: "Branch Assistant" },
  { key: "office_assistant",     label: "Office Assistant" },
];
const ROLE_KEYS = new Set(ACCESS_ROLES.map((r) => r.key));
const FIXED_ROLE = new Map(ACCESS_ROLES.filter((r) => r.fixed).map((r) => [r.key, r.fixed as Level]));

// Roles that may enter the admin console at all (used by requireAdmin,
// the frontend gate and the landing redirect).
export const ADMIN_CONSOLE_ROLES = [
  "admin", "branch_chairman", "branch_vice_chairman", "branch_secretary",
  "branch_treasurer", "committee_chairman", "accountant", "branch_manager",
  "mcm", "branch_assistant", "office_assistant",
];

/** Roles that may edit the grid. */
export const GRID_EDITORS = ["admin", "branch_chairman"];

const LEADERS = ["branch_chairman", "branch_vice_chairman", "branch_secretary"];
type Defaults = Partial<Record<string, Level>>;
const d = (roles: string[], level: Level, extra: Defaults = {}): Defaults =>
  ({ ...Object.fromEntries(roles.map((r) => [r, level])), ...extra });

export interface Section {
  key: string;
  label: string;
  group: string;
  /** Admin-console page path (sidebar link). */
  nav: string;
  /** API prefixes under /api/admin that belong to this section. */
  api: string[];
  /** GET requests stay open to everyone in the console (used as lookups). */
  sharedReads?: boolean;
  /** Not configurable — admin only (shown greyed in the grid). */
  locked?: boolean;
  /** Yes/No permission (stored as edit / hidden) rather than Hidden/View/Edit. */
  toggle?: boolean;
  /** One-line help shown under the label in the grid. */
  hint?: string;
  defaults: Defaults;
}

export const SECTIONS: Section[] = [
  // Overview
  { key: "insights", label: "Insights", group: "Overview", nav: "/admin/insights", api: ["/insights"],
    defaults: d([...LEADERS, "branch_treasurer"], "view") },
  { key: "wicasa_insights", label: "WICASA insights", group: "Overview", nav: "/admin/wicasa-insights", api: ["/insights/wicasa"],
    defaults: d(["wicasa_chairman"], "view") },

  // Programmes
  // Events: "Edit" = change details of existing events (committee chairmen:
  // their own committee only). Creating new events is its own Yes/No row.
  // Publishing / cancelling / deleting stay with the Branch Chairman.
  { key: "events", label: "Events", group: "Programmes", nav: "/admin/events", api: ["/events"], sharedReads: true,
    hint: "Edit = change event details. Publishing stays with the Chairman.",
    defaults: d(["branch_vice_chairman", "branch_secretary", "committee_chairman", "wicasa_chairman"], "view", { branch_chairman: "edit" }) },
  { key: "events_create", label: "Create new events", group: "Programmes", nav: "/admin/events", api: [], toggle: true,
    hint: "Can add new events as drafts. The Chairman publishes them.",
    defaults: { branch_chairman: "edit" } },
  { key: "registrations", label: "Registrations", group: "Programmes", nav: "/admin/registrations", api: ["/registrations"],
    defaults: d([...LEADERS, "committee_chairman", "wicasa_chairman", "branch_treasurer"], "edit") },
  { key: "cancellations", label: "Cancellation requests", group: "Programmes", nav: "/admin/cancellation-requests",
    api: ["/events/cancellation-requests", "/events/registrations"],
    defaults: d([...LEADERS, "committee_chairman", "wicasa_chairman"], "edit") },

  // Student wing
  { key: "mock_tests", label: "Mock tests", group: "Student wing", nav: "/admin/mock-tests", api: ["/mock-tests", "/attempts"],
    defaults: d(["wicasa_chairman"], "edit") },
  { key: "mentorship", label: "Mentorship", group: "Student wing", nav: "/admin/mentorship", api: ["/mentorship"],
    defaults: d(["wicasa_chairman"], "edit") },
  { key: "articleship", label: "Articleship matching", group: "Student wing", nav: "/admin/articleship-matches", api: ["/articleship-matches"],
    defaults: d(["wicasa_chairman"], "edit") },
  { key: "scholarships", label: "Scholarships", group: "Student wing", nav: "/admin/scholarships", api: ["/scholarships", "/scholarship-applications"],
    defaults: d([...LEADERS, "wicasa_chairman"], "edit") },
  { key: "suggestions", label: "Student suggestions", group: "Student wing", nav: "/admin/student-suggestions", api: ["/student-suggestions"],
    defaults: d([...LEADERS, "wicasa_chairman"], "edit") },
  { key: "suggestion_topics", label: "Suggestion topics", group: "Student wing", nav: "/admin/student-suggestion-topics", api: ["/student-suggestion-topics"],
    defaults: d([...LEADERS, "wicasa_chairman"], "edit") },

  // Finance
  { key: "bills", label: "Bills", group: "Finance", nav: "/admin/bills", api: ["/bills"],
    defaults: d(["branch_treasurer", "accountant"], "edit") },
  { key: "refunds", label: "Refunds", group: "Finance", nav: "/admin/refunds", api: ["/refunds"],
    defaults: d(["branch_treasurer"], "edit") },
  { key: "iut", label: "IUT transfers", group: "Finance", nav: "/admin/iut-transfers", api: ["/iut-transfers"],
    defaults: d(["branch_treasurer"], "edit") },
  { key: "payments", label: "Payments & invoices", group: "Finance", nav: "/admin/payments", api: ["/payments", "/invoices"],
    defaults: d(["branch_treasurer", "accountant"], "edit") },
  { key: "cabf", label: "CABF requests", group: "Finance", nav: "/admin/cabf", api: ["/cabf"],
    defaults: d(["branch_treasurer"], "edit") },
  { key: "cabf_contributions", label: "CABF contributions", group: "Finance", nav: "/admin/cabf-contributions", api: ["/cabf-contributions"],
    defaults: d(["branch_treasurer", ...LEADERS], "edit") },
  { key: "vendors", label: "Vendors & categories", group: "Finance", nav: "/admin/vendors", api: ["/vendors", "/expense-categories"], sharedReads: true,
    defaults: d(["branch_treasurer", "accountant"], "edit") },
  { key: "budgets", label: "Budgets", group: "Finance", nav: "/admin/budgets", api: ["/budgets"],
    defaults: d(["branch_treasurer", ...LEADERS], "edit") },
  { key: "reports", label: "Reports (Excel)", group: "Finance", nav: "/admin/reports", api: ["/reports", "/exports"],
    defaults: d(["branch_treasurer", "accountant", ...LEADERS], "edit") },

  // People
  { key: "committees", label: "Committees", group: "People", nav: "/admin/committees", api: ["/committees"], sharedReads: true,
    defaults: d([...LEADERS, "committee_chairman", "wicasa_chairman"], "edit") },

  // Operations
  { key: "approvals", label: "Approvals", group: "Operations", nav: "/admin/approvals", api: ["/approvals"],
    defaults: d([...LEADERS, "branch_treasurer"], "edit") },
  { key: "rooms", label: "Rooms", group: "Operations", nav: "/admin/rooms", api: ["/rooms"],
    defaults: d(LEADERS, "edit") },
  { key: "bookings", label: "Room bookings", group: "Operations", nav: "/admin/bookings", api: ["/bookings"],
    defaults: d(LEADERS, "edit") },
  { key: "reading_room", label: "Reading Room", group: "Operations", nav: "/admin/reading-room", api: ["/reading-room"],
    defaults: d(LEADERS, "edit") },
  { key: "grievances", label: "Grievances", group: "Operations", nav: "/admin/grievances", api: ["/grievances"],
    defaults: d(LEADERS, "edit") },

  // Content
  { key: "site_content", label: "Site content", group: "Content", nav: "/admin/site-content", api: ["/site"], sharedReads: true,
    defaults: d(LEADERS, "edit") },
  { key: "announcements", label: "Announcements", group: "Content", nav: "/admin/announcements", api: ["/announcements"],
    defaults: d([...LEADERS, "committee_chairman", "wicasa_chairman"], "edit") },
  { key: "resources", label: "Resources & quizzes", group: "Content", nav: "/admin/resources", api: ["/resources"],
    defaults: d([...LEADERS, "committee_chairman", "wicasa_chairman"], "edit") },
  { key: "paper_presentations", label: "Paper presentations", group: "Content", nav: "/admin/paper-presentations", api: ["/paper-presentations"],
    defaults: d([...LEADERS, "committee_chairman", "wicasa_chairman"], "edit") },
  { key: "newsletters", label: "Newsletter", group: "Content", nav: "/admin/newsletters", api: ["/newsletters"],
    defaults: d(LEADERS, "edit") },
  { key: "gallery", label: "Photo gallery", group: "Content", nav: "/admin/gallery", api: ["/gallery-albums"],
    defaults: d([...LEADERS, "committee_chairman", "wicasa_chairman"], "edit") },
  { key: "gallery_videos", label: "Video gallery", group: "Content", nav: "/admin/gallery-videos", api: ["/gallery-videos"],
    defaults: d([...LEADERS, "committee_chairman", "wicasa_chairman"], "edit") },
  { key: "office_bearers", label: "Office bearers", group: "Content", nav: "/admin/office-bearers", api: ["/office-bearers"],
    defaults: d(LEADERS, "edit") },
  { key: "annual_reports", label: "Annual reports", group: "Content", nav: "/admin/annual-reports", api: ["/annual-reports"],
    defaults: d(LEADERS, "edit") },
  { key: "pragyaan", label: "Pragyaan AI", group: "Content", nav: "/admin/pragyaan", api: ["/pragyaan"],
    defaults: d(LEADERS, "edit") },

  // Fixed — admin only (existing gates in routes/admin/index.ts stay in charge)
  { key: "users", label: "Users & roles", group: "Admin only", nav: "/admin/users", api: [], locked: true, defaults: {} },
  { key: "signup_approvals", label: "Sign-up approvals", group: "Admin only", nav: "/admin/signup-approvals", api: [], locked: true, defaults: {} },
  { key: "icai_directory", label: "ICAI directory", group: "Admin only", nav: "/admin/icai-directory", api: [], locked: true, defaults: {} },
  { key: "grievance_routes", label: "Grievance routing", group: "Admin only", nav: "/admin/grievance-routes", api: [], locked: true, defaults: {} },
  { key: "checklist_templates", label: "Checklist templates", group: "Admin only", nav: "/admin/checklist-templates", api: [], locked: true, defaults: {} },
  { key: "site_settings", label: "Site settings", group: "Admin only", nav: "/admin/site-settings", api: [], locked: true, defaults: {} },
  { key: "jobs", label: "Job postings", group: "Admin only", nav: "/admin/jobs", api: [], locked: true, defaults: {} },
  { key: "notifications_log", label: "Notifications log", group: "Admin only", nav: "/admin/notifications-log", api: [], locked: true, defaults: {} },
];
const SECTION_BY_KEY = new Map(SECTIONS.map((s) => [s.key, s]));

// Longest-prefix match: "/insights/wicasa" wins over "/insights",
// "/events/registrations" over "/events". Matches on path-segment
// boundaries so "/cabf" doesn't swallow "/cabf-contributions".
const PREFIXES = SECTIONS.filter((s) => !s.locked)
  .flatMap((s) => s.api.map((p) => ({ p, s })))
  .sort((a, b) => b.p.length - a.p.length);

export function sectionForApiPath(path: string): Section | null {
  for (const { p, s } of PREFIXES) {
    if (path === p || path.startsWith(p + "/")) return s;
  }
  return null;
}

// ── Storage ────────────────────────────────────────────────────────────
let ensured: Promise<void> | null = null;
export function ensureAccessControlTables(): Promise<void> {
  if (!ensured) {
    ensured = (async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS role_section_access (
          role_key    text NOT NULL,
          section_key text NOT NULL,
          level       text NOT NULL CHECK (level IN ('hidden','view','edit')),
          updated_by  uuid,
          updated_at  timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (role_key, section_key)
        )`);
      // New staff roles used by the grid (and their future dashboards).
      await db.execute(sql`
        INSERT INTO roles (code, name, description, scope, singleton_per_scope) VALUES
          ('branch_assistant', 'Branch Assistant', 'Branch office staff — access set in Access control', 'branch', false),
          ('office_assistant', 'Office Assistant', 'Branch office staff — access set in Access control', 'branch', false)
        ON CONFLICT (code) DO NOTHING`);
      // The branch calls this post "Branch In-charge" (role code stays branch_manager).
      await db.execute(sql`UPDATE roles SET name = 'Branch In-charge' WHERE code = 'branch_manager' AND name <> 'Branch In-charge'`);
    })().catch((e) => { ensured = null; throw e; });
  }
  return ensured;
}

type Overrides = Map<string, Level>; // `${role}|${section}` → level
let cache: { at: number; data: Overrides } | null = null;
const CACHE_MS = 15_000;

async function loadOverrides(): Promise<Overrides> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.data;
  await ensureAccessControlTables();
  const rows = await db.execute(sql`SELECT role_key, section_key, level FROM role_section_access`);
  const data: Overrides = new Map();
  for (const r of rows as unknown as Array<{ role_key: string; section_key: string; level: Level }>) {
    data.set(`${r.role_key}|${r.section_key}`, r.level);
  }
  cache = { at: Date.now(), data };
  return data;
}

// Bumped on every save so per-user caches elsewhere (e.g. the admin home
// payload) can include it in their key and refresh straight away.
let version = 0;
export function accessVersion(): number { return version; }

export function clearAccessCache() { cache = null; version += 1; }

/** Full grid: defaults merged with saved overrides. */
export async function loadMatrix(): Promise<Record<string, Record<string, Level>>> {
  const ov = await loadOverrides();
  const out: Record<string, Record<string, Level>> = {};
  for (const s of SECTIONS) {
    out[s.key] = {};
    for (const r of ACCESS_ROLES) {
      let level: Level = s.locked ? "hidden" : (FIXED_ROLE.get(r.key) ?? ov.get(`${r.key}|${s.key}`) ?? s.defaults[r.key] ?? "hidden");
      if (s.toggle && level === "view") level = "hidden";
      out[s.key][r.key] = level;
    }
  }
  return out;
}

export async function saveChanges(
  changes: Array<{ role: string; section: string; level: Level }>,
  userId: string,
): Promise<Array<{ role: string; section: string; from: Level; to: Level }>> {
  const before = await loadMatrix();
  const applied: Array<{ role: string; section: string; from: Level; to: Level }> = [];
  for (const c of changes) {
    const s = SECTION_BY_KEY.get(c.section);
    if (!s || s.locked || !ROLE_KEYS.has(c.role) || FIXED_ROLE.has(c.role) || !LEVELS.includes(c.level)) continue;
    if (s.toggle && c.level === "view") continue;
    const from = before[c.section][c.role];
    if (from === c.level) continue;
    await db.execute(sql`
      INSERT INTO role_section_access (role_key, section_key, level, updated_by, updated_at)
      VALUES (${c.role}, ${c.section}, ${c.level}, ${userId}, now())
      ON CONFLICT (role_key, section_key) DO UPDATE
        SET level = EXCLUDED.level, updated_by = EXCLUDED.updated_by, updated_at = now()`);
    applied.push({ role: c.role, section: c.section, from, to: c.level });
  }
  clearAccessCache();
  return applied;
}

// ── Per-user resolution ────────────────────────────────────────────────
let wicasaIds: { at: number; ids: string[] } | null = null;
async function wicasaCommitteeIds(): Promise<string[]> {
  if (wicasaIds && Date.now() - wicasaIds.at < 5 * 60_000) return wicasaIds.ids;
  const rows = await db.execute(sql`SELECT id FROM committees WHERE upper(code) = 'WICASA'`);
  const ids = (rows as unknown as Array<{ id: string }>).map((r) => r.id);
  wicasaIds = { at: Date.now(), ids };
  return ids;
}

export async function accessRoleKeys(perms: UserPermissions): Promise<string[]> {
  const keys = [...perms.codes].filter((c) => ROLE_KEYS.has(c));
  if (perms.committeeChairmanOf.length) {
    const w = await wicasaCommitteeIds();
    if (perms.committeeChairmanOf.some((id) => w.includes(id))) keys.push("wicasa_chairman");
  }
  return keys;
}

/** Section key → this user's level (admin gets edit everywhere). */
export async function accessForUser(userId: string): Promise<Record<string, Level>> {
  const perms = await loadUserPermissions(userId);
  const matrix = await loadMatrix();
  const out: Record<string, Level> = {};
  if (perms.isAdmin) {
    for (const s of SECTIONS) out[s.key] = "edit";
    out.access_control = "edit";
    return out;
  }
  const keys = await accessRoleKeys(perms);
  for (const s of SECTIONS) {
    let best: Level = "hidden";
    for (const k of keys) if (RANK[matrix[s.key][k]] > RANK[best]) best = matrix[s.key][k];
    out[s.key] = best;
  }
  out.access_control = perms.codes.has("branch_chairman") ? "edit" : "hidden";
  return out;
}

/**
 * Express middleware for /api/admin/*. Runs after requireUser + requireAdmin.
 * Paths that don't belong to a configurable section pass straight through
 * (their own gates still apply).
 */
export async function sectionAccessGate(req: AuthedRequest, res: Response, next: NextFunction) {
  try {
    const section = sectionForApiPath(req.path);
    if (!section) return next();
    const isRead = req.method === "GET" || req.method === "HEAD";
    if (isRead && section.sharedReads) return next();
    const access = await accessForUser(req.user!.id);
    const level = access[section.key] ?? "hidden";
    if (RANK[level] >= (isRead ? 1 : 2)) return next();
    // "Create new events" = Yes is enough to add an event (or repeat one)
    // even when Events itself is View only.
    if (section.key === "events" && req.method === "POST" && access.events_create === "edit"
        && (req.path === "/events" || req.path === "/events/" || /^\/events\/[^/]+\/repeat\/?$/.test(req.path))) {
      return next();
    }
    return res.status(403).json({
      error: "forbidden",
      message: level === "view"
        ? `You have view-only access to ${section.label}.`
        : `You don't have access to ${section.label}. Ask the Branch Chairman to grant it in Access control.`,
    });
  } catch (err) {
    next(err);
  }
}
