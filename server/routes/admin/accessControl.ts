// /api/admin/access-control — the Chairman/Admin grid of who sees what.
//   GET  /access-control         grid (sections × roles) + recent changes
//   PUT  /access-control         { changes: [{ role, section, level }] }
//   GET  /access-control/mine    the caller's own level per section (sidebar)
import { Router } from "express";
import { sql } from "drizzle-orm";
import { db } from "../../../db/client.js";
import type { AuthedRequest } from "../../middleware/requireUser.js";
import { requireRole } from "../../middleware/requireRole.js";
import { logAudit } from "../../lib/audit.js";
import {
  ACCESS_ROLES, SECTIONS, LEVELS, ensureAccessControlTables, loadMatrix, saveChanges, accessForUser,
  type Level,
} from "../../lib/accessControl.js";

export const accessControlAdminRouter = Router();

const canEditGrid = requireRole(["branch_chairman"]); // requireRole always adds admin

accessControlAdminRouter.get("/mine", async (req: AuthedRequest, res, next) => {
  try {
    res.json({
      access: await accessForUser(req.user!.id),
      sections: SECTIONS.filter((s) => !s.locked).map(({ key, label, group, nav }) => ({ key, label, group, nav })),
    });
  } catch (err) { next(err); }
});

accessControlAdminRouter.get("/", canEditGrid, async (_req: AuthedRequest, res, next) => {
  try {
    await ensureAccessControlTables();
    const matrix = await loadMatrix();
    const history = await db.execute(sql`
      SELECT a.occurred_at AS created_at, a.after_json, a.note, u.name AS actor_name
      FROM audit_log a LEFT JOIN users u ON u.id = a.actor_user_id
      WHERE a.entity_type = 'access_control'
      ORDER BY a.occurred_at DESC LIMIT 30`);
    res.json({
      roles: ACCESS_ROLES,
      levels: LEVELS,
      sections: SECTIONS.map(({ key, label, group, nav, locked, sharedReads, toggle, hint }) => ({ key, label, group, nav, locked: !!locked, shared_reads: !!sharedReads, toggle: !!toggle, hint: hint ?? null })),
      matrix,
      defaults: Object.fromEntries(SECTIONS.map((s) => [s.key, Object.fromEntries(ACCESS_ROLES.map((r) => [r.key, s.locked ? "hidden" : (r.fixed ?? s.defaults[r.key] ?? "hidden")]))])),
      history,
    });
  } catch (err) { next(err); }
});

accessControlAdminRouter.put("/", canEditGrid, async (req: AuthedRequest, res, next) => {
  try {
    const raw = Array.isArray(req.body?.changes) ? req.body.changes : [];
    const changes = raw
      .filter((c: any) => c && typeof c.role === "string" && typeof c.section === "string" && LEVELS.includes(c.level))
      .slice(0, 1000) as Array<{ role: string; section: string; level: Level }>;
    const applied = await saveChanges(changes, req.user!.id);
    if (applied.length) {
      const roleLabel = new Map(ACCESS_ROLES.map((r) => [r.key, r.label]));
      const secLabel = new Map(SECTIONS.map((s) => [s.key, s.label]));
      await logAudit({
        entity_type: "access_control",
        entity_id: null,
        action: "updated",
        actor: { user_id: req.user!.id, ip: req.ip },
        after: applied,
        note: applied.map((a) => `${roleLabel.get(a.role)} · ${secLabel.get(a.section)}: ${a.from} → ${a.to}`).join("; "),
      });
    }
    res.json({ ok: true, applied: applied.length, matrix: await loadMatrix() });
  } catch (err) { next(err); }
});
