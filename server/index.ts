import "dotenv/config";
// Sentry init runs before every other import so OpenTelemetry can patch
// http/express/postgres/etc. on load. No-ops when SENTRY_DSN is unset or
// NODE_ENV != production. See server/instrument.ts for gating logic.
import "./instrument.js";
import * as Sentry from "@sentry/node";
import { setDefaultResultOrder } from "node:dns";

// Prefer IPv4 when resolving any hostname (Supabase, SMTP, etc.).
// Without this, hosts like Render/Fly/Railway that lack outbound IPv6 fail
// with ENETUNREACH on connections to dual-stack services that happen to
// return the AAAA record first. The local machine almost always has full
// IPv6, so this is a no-op in dev and a bug-fix in prod.
//
// Must run before any module that opens a socket — keep it at the top of
// the entry file, above the `db/client` import chain.
setDefaultResultOrder("ipv4first");

import express from "express";
import cookieParser from "cookie-parser";
import { join } from "node:path";
import { authRouter } from "./routes/auth.js";
import { SESSION_COOKIE } from "./auth/jwt.js";
import { onboardingRouter } from "./routes/onboarding.js";
import { dashboardRouter } from "./routes/dashboard.js";
import { adminRouter } from "./routes/admin/index.js";
import { publicEventsRouter } from "./routes/events.js";
import { registrationsRouter } from "./routes/registrations.js";
import { memberVerifyRouter } from "./routes/memberVerify.js";
import { publicCommitteesRouter } from "./routes/committees.js";
import { ca2Router } from "./routes/ca2.js";
import { startCa2AlertsCron } from "./lib/ca2.js";
import { ensureNonMemberRole } from "./lib/memberStatus.js";
import { checklistTemplatesRouter } from "./routes/checklistTemplates.js";
import { checklistInstancesRouter } from "./routes/checklistInstances.js";
import { branchRouter } from "./routes/branch.js";
import { forumRouter } from "./routes/forum.js";
import { eventChatRouter } from "./routes/eventChat.js";
import { siteRouter } from "./routes/site.js";
import { announcementsRouter } from "./routes/announcements.js";
import { employerRouter } from "./routes/employer.js";
import { attachEventChatSocket } from "./lib/eventChatSocket.js";
import { chatBusStatus } from "./lib/eventChatBus.js";
import { startEscalationCron } from "./lib/escalations.js";
import { startPragyaanIngestCron } from "./lib/pragyaan/scheduler.js";
import { roomsRouter } from "./routes/rooms.js";
import { readingRoomRouter } from "./routes/readingRoom.js";
import { cabfContributionsRouter } from "./routes/cabfContributions.js";
import { runNotificationHealthcheck } from "./lib/notifyHealthcheck.js";
import { publicJobsRouter } from "./routes/jobs.js";
import { jobAlertsRouter } from "./routes/jobAlerts.js";
import { jobApplicationsRouter } from "./routes/jobApplications.js";
import { savedJobsRouter } from "./routes/savedJobs.js";
import { meRouter } from "./routes/me.js";
import { startJobAlertsCron } from "./lib/jobAlertsCron.js";
import { startPaymentReconciliationCron } from "./lib/paymentReconciliationCron.js";
import { membersRouter } from "./routes/members.js";
import { mockTestsRouter } from "./routes/mockTests.js";
import { mockTestAttemptsRouter } from "./routes/mockTestAttempts.js";
import { notificationsRouter } from "./routes/notifications.js";
import { pushRouter } from "./routes/push.js";
import { checklistTasksRouter } from "./routes/checklistTasks.js";
import { resourcesRouter } from "./routes/resources.js";
import { branchContentRouter } from "./routes/branchContent.js";
import { grievancesRouter } from "./routes/grievances.js";
import { pragyaanRouter } from "./routes/pragyaan.js";
import { studentSuggestionsRouter } from "./routes/studentSuggestions.js";
import { mentorshipRouter } from "./routes/mentorship.js";
import { articleshipMatchesRouter } from "./routes/articleshipMatches.js";
import { scholarshipsRouter } from "./routes/scholarships.js";
import { speakerEventsRouter } from "./routes/speakerEvents.js";
import { paymentsRouter } from "./routes/payments.js";
import { sabpaisaPaymentsRouter } from "./routes/payments-sabpaisa.js";
import { sabpaisaV2PublicRouter } from "./routes/payments-sabpaisa-v2.js";
import { ensureTestAccountsColumn } from "./lib/testAccounts.js";
import { ensureNamePartsColumns } from "./lib/nameParts.js";
import { ensureMemberFirmColumns } from "./lib/memberFirm.js";
import { mediaRouter } from "./routes/media.js";
import { PRIVATE_FOLDERS, publicStoragePrefix } from "./lib/storage.js";
import { migratePrivateFiles } from "./lib/privateFilesMigration.js";

const app = express();

// The API sits behind TWO proxies in production: browser → Vercel (the
// /api rewrite on nagpur.icai.org) → Fly's edge → this server. With
// "trust proxy" = 1, req.ip was the last proxy's address (a Fly edge IP),
// so every visitor shared one IP and one rate-limit bucket — a busy evening
// locked everyone out ("rate_limited"). Trusting the forwarded chain makes
// req.ip the visitor's own address (the first X-Forwarded-For entry).
// A function (not `true`) so express-rate-limit doesn't flag it; someone
// calling the Fly URL directly could fake the header, which only affects
// their own rate-limit bucket.
app.set("trust proxy", () => true);

// Response timing: every API response carries `Server-Timing: app;dur=<ms>`
// (visible in the browser's Network tab), and anything slower than 1.5 s is
// logged as "[slow] …" — so "the site is slow" can be split into server time
// vs network time straight from `fly logs`.
app.use((req, res, next) => {
  if (!req.path.startsWith("/api/")) return next();
  const start = process.hrtime.bigint();
  const writeHead = res.writeHead;
  (res as any).writeHead = function (...args: any[]) {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    if (!res.headersSent) res.setHeader("Server-Timing", `app;dur=${ms.toFixed(0)}`);
    return (writeHead as any).apply(this, args);
  };
  res.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    if (ms > 1500) console.warn(`[slow] ${req.method} ${req.path} ${res.statusCode} ${ms.toFixed(0)}ms`); // eslint-disable-line no-console
  });
  next();
});

// SabPaisa v2 test endpoints read their own (raw) bodies — webhook signature
// is over the exact bytes — so they mount before the JSON parsers below.
app.use("/api/payments/sabpaisa-v2", sabpaisaV2PublicRouter);

// Layered JSON body limits — the express.json middleware is idempotent
// (it no-ops when req.body is already parsed), so mounting bigger-limit
// parsers on specific path prefixes before the small global default
// gives each route just the headroom it needs. Prior version had a
// single 150 MB global limit — anyone with a session could send a
// 100 MB body and OOM the 512 MB Fly machine during JSON.parse.
//
// The layering below hard-caps abuse from unauthenticated + regular
// user traffic to 2 MB while still supporting genuine uploads:
//   • /api/admin/*             → 150 MB (behind admin auth; gallery videos, PDFs)
//   • /api/resources/*         → 25 MB  (student paper PDFs)
//   • /api/scholarships/*      → 25 MB  (scholarship application documents)
//   • /api/articleship-matches → 25 MB  (student CV uploads)
//   • everything else          → 2 MB   (default)
app.use("/api/admin",              express.json({ limit: "150mb" }));
app.use("/api/resources",          express.json({ limit: "25mb" }));
app.use("/api/scholarships",       express.json({ limit: "25mb" }));
app.use("/api/articleship-matches", express.json({ limit: "25mb" }));
app.use("/api/payments", express.json({ limit: "100kb" }));
app.use(express.json({ limit: "2mb" }));
app.use(cookieParser());

// Public storage links in API responses are rewritten from the Supabase
// address to /media/<path> on our own domain (Vercel proxies /media to the
// public bucket), so pages don't show the storage project address and the
// storage provider can change later without breaking links. Applies to
// stored URLs too (site content photos etc.). Server-side uses (emails,
// AI ingest) keep the absolute address. MEDIA_URL_BASE overrides "/media".
const MEDIA_BASE = (process.env.MEDIA_URL_BASE || "/media").replace(/\/+$/, "") + "/";
app.use((_req, res, next) => {
  const prefix = publicStoragePrefix();
  if (!prefix) return next();
  const original = res.json.bind(res);
  res.json = (body: unknown) => {
    const text = JSON.stringify(body);
    if (typeof text !== "string" || !text.includes(prefix)) return original(body);
    if (!res.get("Content-Type")) res.type("application/json");
    return res.send(text.split(prefix).join(MEDIA_BASE));
  };
  next();
});

// Private files — streamed after checking a signed, expiring link.
app.use("/api/media", mediaRouter);

// Serve uploaded banners/certificates. Local-disk-backed for the MVP;
// swap for Supabase Storage signed URLs later without changing the public
// /uploads/<bucket>/<file> URL shape.
// Local-disk mode: private folders are never served as static files — they
// go through /api/media like on Supabase.
app.use("/uploads", (req, res, next) => {
  const first = req.path.replace(/^\/+/, "").split("/")[0];
  if ((PRIVATE_FOLDERS as readonly string[]).includes(first)) { res.status(404).end(); return; }
  next();
});
app.use("/uploads", express.static(join(process.cwd(), "uploads"), {
  maxAge: "1d",
  fallthrough: false,
}));

// Edge-cache helper for public read endpoints. Adds Cache-Control with
// stale-while-revalidate semantics so Vercel's Mumbai edge serves repeat
// GETs in <50ms without hitting Render. Self-skips when:
//   • the request method isn't GET (writes are never cached)
//   • the request carries an auth cookie (so dashboards / personalised
//     pages can't be served stale to the wrong user)
//   • the response status isn't 2xx (Vercel won't cache 4xx/5xx anyway,
//     but no point setting the header)
function publicCache(maxAgeSec: number, swrSec = Math.max(300, maxAgeSec * 5)) {
  return (req: import("express").Request, res: import("express").Response, next: import("express").NextFunction) => {
    if (req.method !== "GET") return next();
    // Never edge-cache a request that carries credentials — either the
    // session cookie (web) or a Bearer token (mobile / API clients).
    // NOTE: the old check used /\bsession=/, which never matched the real
    // cookie name "icai_session" (\b doesn't fire between "_" and "s"), so
    // signed-in responses were being marked public.
    const cookieHeader = req.headers.cookie ?? "";
    const hasAuthCookie =
      new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=`).test(cookieHeader) ||
      /(?:^|;\s*)access_token=/.test(cookieHeader);
    if (hasAuthCookie || req.headers.authorization) return next();
    res.setHeader("Cache-Control", `public, max-age=0, s-maxage=${maxAgeSec}, stale-while-revalidate=${swrSec}`);
    res.setHeader("Vary", "Cookie, Accept-Encoding");
    next();
  };
}

app.use("/api/auth", authRouter);
app.use("/api/onboarding", onboardingRouter);
app.use("/api/dashboard", dashboardRouter);
// registrationsRouter mounts before publicEventsRouter because it has literal
// paths like /my-registrations that would otherwise be swallowed by the
// public router's GET /:slug.
app.use("/api/member-verify", memberVerifyRouter);
app.use("/api/events", registrationsRouter);
// eventChatRouter mounts before publicEventsRouter so the literal /:id/chat
// paths aren't swallowed by the public router's catch-all /:slug.
app.use("/api/events", eventChatRouter);
// publicCache: 60s fresh + 5min SWR for the public events list. The /:slug
// detail route inside this router also gets cached. Cookies (auth) bypass.
app.use("/api/events", publicCache(60), publicEventsRouter);
app.use("/api/committees", publicCache(300), publicCommitteesRouter);
app.use("/api/ca2", ca2Router);
app.use("/api/checklist-templates", checklistTemplatesRouter);
app.use("/api/checklist-instances", checklistInstancesRouter);
app.use("/api/branch", branchRouter);
app.use("/api/rooms", roomsRouter);
app.use("/api/reading-room", readingRoomRouter);
app.use("/api/cabf-contributions", cabfContributionsRouter);
app.use("/api/forum", forumRouter);
// Site content slots (text/images on every public page) change rarely —
// the longer SWR window gives near-instant edge hits while admin edits
// propagate within ~5 min.
app.use("/api/site", publicCache(300), siteRouter);
app.use("/api/announcements", publicCache(60), announcementsRouter);
app.use("/api/employer", employerRouter);
app.use("/api/jobs", publicCache(60), publicJobsRouter);
// Job alerts: subscription lifecycle + confirm/unsub via signed tokens.
// The publicCache wrapper self-skips on auth cookies, so /me + /subscribe
// stay live while the /categories listing gets edge-cached briefly.
app.use("/api/job-alerts", publicCache(60), jobAlertsRouter);
app.use("/api/job-applications", jobApplicationsRouter);
app.use("/api/saved-jobs", savedJobsRouter);
app.use("/api/me", meRouter);
app.use("/api/members", membersRouter);
// Mock tests: public listings get cached (SWR bypasses on auth cookie so
// signed-in members always see fresh state). Attempt lifecycle mounts at
// /api so it can serve both /mock-tests/:id/attempt and /attempts/:id.
app.use("/api/mock-tests", publicCache(60), mockTestsRouter);
app.use("/api", mockTestAttemptsRouter);
app.use("/api/notifications", notificationsRouter);
app.use("/api/push", pushRouter);
app.use("/api/checklist-tasks", checklistTasksRouter);
// Branch-level content (Resources page, Gallery, About page). One router
// serves all five entities — endpoints are scoped under sub-paths like
// /paper-presentations, /gallery-albums, /newsletters, /office-bearers,
// /annual-reports. All are public + static-ish, perfect cache candidates.
// publicCache is scoped to this router's own paths. Mounting it on bare
// "/api" made it run for EVERY later /api route (admin, payments,
// grievances…) because branchContentRouter falls through on no match.
app.use(
  [
    "/api/annual-reports",
    "/api/gallery-albums",
    "/api/gallery-videos",
    "/api/newsletters",
    "/api/office-bearers",
    "/api/paper-presentations",
  ],
  publicCache(300),
);
app.use("/api", branchContentRouter);
// Section L (Resources) — papers, e-journal, topics, bookmarks, comments,
// quizzes. Lives under /api/resources/... so it doesn't collide with the
// older /paper-presentations endpoint. publicCache safely wraps mixed
// public+authenticated routers because the middleware self-skips when a
// session cookie is present — signed-in users always see fresh data.
app.use("/api/resources", publicCache(120), resourcesRouter);
app.use("/api/grievances", grievancesRouter);
app.use("/api/pragyaan", pragyaanRouter);
app.use("/api/student-suggestions", studentSuggestionsRouter);
app.use("/api/mentorship", mentorshipRouter);
app.use("/api/articleship-matches", articleshipMatchesRouter);
app.use("/api/scholarships", publicCache(300), scholarshipsRouter);
app.use("/api/my-speaker-events", speakerEventsRouter);
// SabPaisa POSTs form-encoded callbacks, so its router mounts its own
// urlencoded parser on /return + /webhook; everything else reads JSON.
app.use("/api/payments/sabpaisa", sabpaisaPaymentsRouter);
app.use("/api/payments", paymentsRouter);
app.use("/api/admin", adminRouter);

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, ts: new Date().toISOString(), chat_bus: chatBusStatus() });
});

// ─── Frontend SPA fallback ────────────────────────────────────────────────
// The frontend uses the History API (clean URLs like /events, /dashboard,
// /admin/users — no `#`). A user opening one of those URLs directly hits
// THIS server first, so we need to:
//   1. Serve the Vite-built static assets (JS/CSS/img/sw.js/manifest).
//   2. For every other GET that wants HTML, return the SPA shell
//      (frontend/dist/index.html) so React boots and useRoute() reads
//      the path on first render.
// Only activates when FRONTEND_DIST is set — set it to the absolute path
// of frontend/dist on hosts where Express serves the frontend too. On
// Vercel/Netlify the platform handles SPA fallback natively, so leave
// FRONTEND_DIST unset there.
if (process.env.FRONTEND_DIST) {
  const distDir = process.env.FRONTEND_DIST;
  app.use(express.static(distDir, { index: false, maxAge: "1h" }));
  app.get("*", (req, res, next) => {
    // Don't shadow API/uploads/ws — they're already mounted above, so
    // a request that reaches here past those routers means "no API match".
    // Still, belt-and-braces guard so a misconfigured path can't serve
    // the SPA shell to an API caller.
    if (req.path.startsWith("/api/") || req.path.startsWith("/uploads/") || req.path.startsWith("/ws")) {
      return next();
    }
    res.sendFile(join(distDir, "index.html"));
  });
}

// Sentry's Express error handler — captures any error passed to next(err)
// or thrown from an async handler. Must sit BEFORE our own error middleware
// (Sentry decides what to report, then calls next() so our handler still
// returns the JSON response). No-ops entirely when Sentry.init() didn't
// run (missing DSN / non-prod), so safe to leave in.
Sentry.setupExpressErrorHandler(app);

// Centralised error handler — keeps stack traces out of responses.
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  // eslint-disable-next-line no-console
  console.error("[api error]", err);
  res.status(500).json({ error: "internal_error" });
});

// Last-resort catch for anything that escaped Express (background timers,
// unhandled promises in cron jobs). Sentry.init() is a no-op when DSN is
// unset, so these handlers just fall through to the console line below.
process.on("uncaughtException", (err) => {
  Sentry.captureException(err);
  // eslint-disable-next-line no-console
  console.error("[uncaughtException]", err);
});
process.on("unhandledRejection", (reason) => {
  // Postgres statement-timeout rejections (SQLSTATE 57014) are usually
  // orphan late-arriving errors from queries whose consumer already gave
  // up (aborted request, request-timeout fired, socket closed). They
  // aren't code bugs — they're network / DB cancels that lost their
  // caller. Downgrade to a single warn line and skip Sentry so the log
  // stays actionable and Sentry doesn't get spammed on every DB blip.
  const anyReason = reason as any;
  if (anyReason && (anyReason.code === "57014" || /statement timeout|canceling statement/i.test(String(anyReason.message ?? "")))) {
    // eslint-disable-next-line no-console
    console.warn("[unhandledRejection] (ignored) Postgres statement timeout on an orphaned query");
    return;
  }
  Sentry.captureException(reason);
  // eslint-disable-next-line no-console
  console.error("[unhandledRejection]", reason);
});

const port = Number(process.env.PORT ?? 4000);
// Bind to 0.0.0.0 explicitly so Fly.io's health checker (which hits the
// machine's public IPv4) can reach the app. Without the host arg, Node
// picks a default that varies across environments and Fly reports
// "[PC01] instance refused connection. is your app listening on 0.0.0.0?".
const bindHost = "0.0.0.0";
// Hold a reference to the http.Server so we can attach the WebSocket upgrade
// handler. The WS endpoint shares this port — clients connect to ws(s)://host/ws/...
// Make sure users.is_test exists before anything filters on it.
ensureTestAccountsColumn().catch((e) => console.error("[boot] users.is_test column", e)); // eslint-disable-line no-console
ensureNamePartsColumns().catch((e) => console.error("[boot] name parts columns", e)); // eslint-disable-line no-console
ensureNonMemberRole().catch((e) => console.error("[boot] non_member role", e)); // eslint-disable-line no-console
ensureMemberFirmColumns().catch((e) => console.error("[boot] member firm columns", e)); // eslint-disable-line no-console

const server = app.listen(port, bindHost, () => {
  // eslint-disable-next-line no-console
  console.log(`API listening on http://${bindHost}:${port}`);
});

// Request-level timeout. Node's default is 0 (no timeout), so a single
// slow query can hold a DB pool slot forever and cascade into a fleet-wide
// slowdown. 30s is well above any legitimate request (uploads are chunked
// by the client) but shorter than the pool's connection idle timeout, so
// nothing can starve the pool. keepAliveTimeout is also bumped past the
// Fly proxy default (60s) to avoid harmless-but-noisy 502s on idle keepalive.
server.requestTimeout   = 30_000;
server.headersTimeout   = 35_000;
server.keepAliveTimeout = 65_000;

attachEventChatSocket(server);

// Approval-stage escalation: chairperson gets pinged when a stage stays
// pending more than 3 days past the event's ends_at. See lib/escalations.ts.
startEscalationCron();

// Pragyaan auto-ingest — re-sweeps the public corpus every 15 minutes so
// newly published events/announcements/etc. become answerable without a
// manual `npm run pragyaan:ingest`. See lib/pragyaan/scheduler.ts.
startPragyaanIngestCron();

// Job alerts digests — 15-minute tick that fires at 07:00 IST daily and
// Monday for weekly digests. Instant alerts do NOT go through this — they
// fire inline from routes/employer.ts + routes/admin/jobs.ts.
startJobAlertsCron();

// Payment reconciliation — 30-minute tick that checks SabPaisa payments
// stuck in `pending` for over an hour via Transaction Enquiry.
startPaymentReconciliationCron();

// CA 2.0 — email members about new Fellowship events in the activity
// groups they picked on /ca2-vision (lib/ca2.ts). CA2_ALERTS=0 turns it off.
startCa2AlertsCron();

// One-off: move personal documents out of the public storage bucket (see
// lib/privateFilesMigration.ts). Runs once, in the background, a minute
// after boot so it never delays startup.
setTimeout(() => {
  migratePrivateFiles().catch((e) => console.error("[private-files] migration failed:", e));
}, 60_000).unref?.();

// Boot-time notification system sanity check — confirms every template
// key referenced in code exists + is enabled in DB, and flags missing
// SMTP / VAPID config. Logs go to stdout; non-fatal.
runNotificationHealthcheck();
