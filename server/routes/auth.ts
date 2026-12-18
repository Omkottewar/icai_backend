import crypto from "node:crypto";
import { Router } from "express";
import { and, eq, gte, isNull, or, sql } from "drizzle-orm";
import {
  Auth0Error,
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  fetchUserInfo,
  loginWithPassword,
  requestPasswordReset,
  resendVerificationEmail,
  signupWithPassword,
} from "../auth/auth0.js";
import {
  SESSION_COOKIE,
  signSessionToken,
  sessionCookieOptions,
} from "../auth/jwt.js";
import {
  findOrCreateUserFromAuth0,
  MissingEmailError,
  UnverifiedEmailError,
  NoAccountError,
} from "../auth/users.js";
import { getPostLoginPath } from "../auth/landingPath.js";
import { requireUser, type AuthedRequest } from "../middleware/requireUser.js";
import { sameOrigin } from "../middleware/sameOrigin.js";
import { loginLimiter, signupLimiter, forgotPasswordLimiter, resendVerificationLimiter } from "../middleware/rateLimit.js";
import { validatePassword } from "../auth/password.js";
import { alertStudentAwaitingApproval, alertUnlistedMember, cleanMrn, mrnInDirectory, mrnOwnership, MRN_TAKEN_MESSAGE } from "../lib/signupAlerts.js";
import { db } from "../../db/client.js";
import { roles, userRoleAssignments, icaiMemberMaster, siteSettings, users, memberProfiles } from "../../schema/index.js";
import { hasLogin } from "../lib/loginInvite.js";
import { completeTempLogin, mustChangePassword } from "../lib/tempLogins.js";
import { applyNameParts, readNameParts } from "../lib/nameParts.js";
import { getMemberFirm, readMemberFirm, stashMemberFirm } from "../lib/memberFirm.js";

export const authRouter = Router();

const STATE_COOKIE = "icai_oauth_state";
const ROLE_COOKIE  = "icai_signup_role";

// Cookie shape that matches what we set, so clearCookie actually deletes it
// in browsers that compare attributes (Safari, Chrome w/ partitioned cookies).
const tempCookieOpts = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/",
  maxAge: 10 * 60 * 1000,
};
const clearCookieOpts = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/",
};

// Whitelist of self-signup roles.
const SELF_SIGNUP_ROLES = ["member", "student", "employer", "non_member"] as const;
type SelfSignupRole = typeof SELF_SIGNUP_ROLES[number];

function parseRoleParam(raw: unknown): SelfSignupRole | null {
  if (typeof raw !== "string") return null;
  const normalised = raw.toLowerCase();
  return (SELF_SIGNUP_ROLES as readonly string[]).includes(normalised)
    ? (normalised as SelfSignupRole)
    : null;
}

// Public-name â†’ Auth0 connection-name. Add new social providers here.
const SOCIAL_CONNECTIONS: Record<string, string> = {
  google: "google-oauth2",
  microsoft: "windowslive",
  apple: "apple",
  linkedin: "linkedin",
  github: "github",
};

const appUrl = () => process.env.APP_URL ?? "http://localhost:5173";

/** Redirect the browser to /<path>?error=<msg> on the frontend. */
function redirectWithError(res: any, path: string, message: string) {
  res.redirect(`${appUrl()}${path}?error=${encodeURIComponent(message)}`);
}

// Shown to self-signed-up users on every sign-in attempt until the branch
// admin promotes their `users.status` to 'active'. Kept here so /signup,
// /login, and /callback all say the exact same thing.
const PENDING_APPROVAL_MESSAGE =
  "Your student account has been created and is waiting for approval by the " +
  "ICAI Nagpur Branch. You'll be able to sign in once it is approved. " +
  "For help, contact the branch office (nagpur@icai.org) with your Student " +
  "Registration Number."; 

// â”€â”€â”€ POST /api/auth/login â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Embedded login: the form on /login posts here. No browser redirect to
// Auth0 â€” we call /oauth/token server-side, then set our own session cookie.
authRouter.post("/login", loginLimiter, sameOrigin, async (req, res, next) => {
  try {
    const { email, password } = req.body ?? {};
    if (typeof email !== "string" || typeof password !== "string" || !email || !password) {
      return res.status(400).json({ error: "missing_credentials", message: "Email and password are required." });
    }

    let tokens;
    try {
      tokens = await loginWithPassword(email, password);
    } catch (e) {
      if (e instanceof Auth0Error) {
        // Auth0 returns `invalid_grant` for wrong-password and unknown-user.
        // Map to a generic 401 so we don't leak which one it was.
        if (e.code === "invalid_grant") {
          return res.status(401).json({ error: "invalid_credentials", message: "Wrong email or password." });
        }
        if (e.code === "unauthorized_client" || e.code === "access_denied") {
          return res.status(500).json({
            error: "auth_misconfigured",
            message: "Embedded login is not enabled for this Auth0 application. In Auth0 dashboard: Application â†’ Settings â†’ Advanced â†’ Grant Types â†’ enable 'Password'.",
          });
        }
        if (e.code === "too_many_attempts") {
          return res.status(429).json({ error: "Too many sign-in attempts. Please try again in a few minutes.", message: "Too many sign-in attempts. Please try again in a few minutes.", code: "rate_limited" });
        }
        return res.status(401).json({ error: "auth_failed", message: e.description ?? "Sign-in failed." });
      }
      throw e;
    }

    const profile = await fetchUserInfo(tokens.access_token);

    // Gate: refuse login until email is verified. Catches the case where a
    // user signed up but skipped the verification email, regardless of whether
    // the Auth0 tenant is configured to block unverified login itself.
    if (profile.email_verified === false) {
      return res.status(403).json({
        error: "email_unverified",
        message: "Please verify your email address before signing in. Check your inbox for the verification link.",
      });
    }

    let result: Awaited<ReturnType<typeof findOrCreateUserFromAuth0>>;
    try {
      result = await findOrCreateUserFromAuth0(profile);
    } catch (e) {
      if (e instanceof MissingEmailError) {
        return res.status(400).json({ error: "missing_email", message: "Your account is missing an email address." });
      }
      if (e instanceof UnverifiedEmailError) {
        return res.status(403).json({ error: "email_unverified", message: "Please verify your email address before signing in." });
      }
      if (e instanceof NoAccountError) {
        // Don't reveal whether the email is registered. A real user who just
        // signed up via our flow would already have local rows (we create them
        // in /signup before email verification) â€” so this branch only fires
        // for accounts that exist at Auth0 but never went through our app.
        // Returning the same 401 we return for wrong-password prevents an
        // attacker from probing valid emails via differentiated responses.
        return res.status(401).json({ error: "invalid_credentials", message: "Wrong email or password." });
      }
      throw e;
    }

    const { user, isNew } = result;

    // Self-signups are blocked here until the branch admin promotes them.
    // Auth0 has already authenticated them, but we refuse to mint our own
    // session cookie until status='active'. The frontend turns this error
    // code into a dialog telling the user to contact the branch.
    if (user.status === "pending_approval") {
      return res.status(403).json({
        error: "account_pending_approval",
        message: PENDING_APPROVAL_MESSAGE,
      });
    }

    const token = signSessionToken(user.id);
    res.cookie(SESSION_COOKIE, token, sessionCookieOptions);
    const redirect = await getPostLoginPath(user.id, isNew);
    // Mobile clients (Flutter / native) can't easily persist HttpOnly
    // cookies — the "want_token" opt-in returns the same JWT in the body
    // so they can store it in secure storage and send it as
    // "Authorization: Bearer <token>" on subsequent requests. Web callers
    // ignore this field and rely on the cookie as before.
    const wantToken = req.query?.want_token === "1" || req.body?.want_token === true;
    if (wantToken) {
      return res.json({
        ok: true, redirect, token,
        user: { id: user.id, email: user.email, name: user.name, primary_role: user.primary_role },
      });
    }
    res.json({ ok: true, redirect });
  } catch (err) {
    next(err);
  }
});

// ─── GET /api/auth/check-mrn?mrn=… ──────────────────────────────────────────
// Used by the signup form (member role) to pre-validate the MRN against the
// imported ICAI directory. Public — no PII returned beyond name + city +
// firm so the user can confirm "yes that's me" without revealing other
// directory rows. Returns { ok:true, exists, gating_enabled, profile? }.
// A member who booked an event with only their membership number has an
// account with that email but no login yet. When the same email signs up,
// that account is theirs — its MRN must not count as "taken".
async function accountIdForEmail(email: string): Promise<string | null> {
  const e = String(email ?? "").trim();
  if (!e) return null;
  const [u] = await db.select({ id: users.id }).from(users)
    .where(sql`lower(${users.email}) = lower(${e}) AND ${users.deleted_at} IS NULL`).limit(1);
  return u?.id ?? null;
}

authRouter.get("/check-mrn", async (req, res, next) => {
  try {
    const mrn = String(req.query.mrn ?? "").trim();
    if (!mrn) return res.status(400).json({ error: "missing_mrn" });

    const [flag] = await db
      .select()
      .from(siteSettings)
      .where(eq(siteSettings.key, "signup.mrn_gating_enabled"))
      .limit(1);
    const gatingEnabled = flag?.value === "true";

    const [row] = await db
      .select({
        mrn: icaiMemberMaster.mrn,
        name: icaiMemberMaster.name,
        city: icaiMemberMaster.city,
        firm_name: icaiMemberMaster.firm_name,
      })
      .from(icaiMemberMaster)
      .where(sql`ltrim(${icaiMemberMaster.mrn}, '0') = ${cleanMrn(mrn)}`)
      .limit(1);

    const email = String(req.query.email ?? "");
    const own = await mrnOwnership(mrn, email, await accountIdForEmail(email));
    return res.json({
      ok: true,
      taken: own.taken,
      exists: Boolean(row),
      gating_enabled: gatingEnabled,
      profile: row ?? null,
    });
  } catch (err) { next(err); }
});

// Creates member_profiles from users.signup_mrn when the member has none.
// Skips silently if that MRN already belongs to another account (the admin
// sorts that out — the member can still link it from the booking form).
async function ensureMemberProfileFromSignup(userId: string): Promise<{ mrn: string } | null> {
  const [u] = await db.select({ signup_mrn: users.signup_mrn, email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
  const mrn = (u?.signup_mrn ?? "").replace(/\D/g, "");
  if (mrn.length < 4) return null;
  // Never link a number that another account holds, or that the ICAI list
  // gives to a different email (that needs the emailed code).
  if (!(await mrnOwnership(mrn, u!.email, userId)).canLink) return null;
  const [taken] = await db.select({ user_id: memberProfiles.user_id }).from(memberProfiles)
    .where(sql`ltrim(${memberProfiles.mrn}, '0') = ltrim(${mrn}, '0')`).limit(1);
  if (taken) return taken.user_id === userId ? { mrn } : null;
  try {
    await db.insert(memberProfiles).values({ user_id: userId, mrn }).onConflictDoNothing();
  } catch { return null; }
  const [mp] = await db.select({ mrn: memberProfiles.mrn }).from(memberProfiles)
    .where(and(eq(memberProfiles.user_id, userId), isNull(memberProfiles.deleted_at))).limit(1);
  return mp ?? null;
}

// ─── POST /api/auth/signup ──────────────────────────────────────────────────
// Embedded signup. Creates the user in Auth0, then auto-logs them in so we
// can mint our own session cookie and create the local users row in one shot.
//
// MRN gating (Open Question #3): when role=member and the
// signup.mrn_gating_enabled site setting is 'true', the supplied mrn
// MUST exist in icai_member_master before we'll let the signup proceed.
authRouter.post("/signup", signupLimiter, sameOrigin, async (req, res, next) => {
  try {
    const { email, password, name, role } = req.body ?? {};
    if (typeof email !== "string" || typeof password !== "string" || !email || !password) {
      return res.status(400).json({ error: "missing_fields", message: "Email and password are required." });
    }
    const parsedRole = parseRoleParam(role);
    if (!parsedRole) {
      return res.status(400).json({ error: "invalid_role", message: "Please pick a valid role." });
    }
    // Optional firm details (members) — checked before the account is made.
    let signupFirm: { firm_name?: string | null; firm_gstin?: string | null } = {};
    try { signupFirm = parsedRole === "member" ? readMemberFirm(req.body ?? {}) : {}; }
    catch (e) { return res.status(400).json({ error: "invalid_gstin", message: e instanceof Error ? e.message : "Invalid GSTIN" }); }

    // Our own password policy. Auth0 also enforces one â€” this is the floor.
    const pwError = validatePassword(password);
    if (pwError) {
      return res.status(400).json({ error: "weak_password", message: pwError });
    }

    // MRN handling (member role only). Two independent things happen here:
    //   1. Capture the declared MRN + a directory-match flag so the admin can
    //      see them on the Sign-up approvals screen — done unconditionally.
    //   2. Enforce the hard gate (403 on mismatch) only when the branch admin
    //      has explicitly enabled signup.mrn_gating_enabled. Soft-launch mode
    //      still lets everyone through so the admin can decide case-by-case.
    let signupMrn: string | null = null;
    let signupMrnInDirectory: boolean | null = null;
    let signupMrnCanLink = false;
    if (parsedRole === "member") {
      signupMrn = (typeof req.body?.mrn === "string" ? req.body.mrn.trim() : "") || null;

      // Membership number is always required for members. A number that
      // isn't in the ICAI member list does NOT stop the sign-up — admins
      // are alerted instead (unless hard gating is switched on below).
      if (!signupMrn || !cleanMrn(signupMrn)) {
        return res.status(400).json({
          error: "mrn_required",
          message: "Please enter your Membership Number (MRN).",
        });
      }
      signupMrnInDirectory = await mrnInDirectory(signupMrn);
      // One membership number, one account. A member who first booked an
      // event with just their MRN already has an account with this email
      // (no login yet) — that's their own account, so it isn't "taken";
      // the login links to it once the email is verified.
      const own = await mrnOwnership(signupMrn, email, await accountIdForEmail(String(email)));
      if (own.taken) {
        return res.status(409).json({ error: "mrn_taken", message: MRN_TAKEN_MESSAGE });
      }
      signupMrnCanLink = own.canLink;

      const [flag] = await db
        .select()
        .from(siteSettings)
        .where(eq(siteSettings.key, "signup.mrn_gating_enabled"))
        .limit(1);
      if (flag?.value === "true") {
        if (!signupMrn) {
          return res.status(400).json({
            error: "mrn_required",
            message: "Membership Number (MRN) is required for member signup.",
          });
        }
        if (!signupMrnInDirectory) {
          return res.status(403).json({
            error: "mrn_not_found",
            message:
              "We can't find this MRN in the Nagpur branch member master. " +
              "If you believe this is a mistake, please email nagpur@icai.org so the directory can be updated.",
          });
        }
      }
    }

    // 1. Create the user in Auth0's DB connection.
    try {
      await signupWithPassword({ email, password, name: typeof name === "string" ? name : undefined });
    } catch (e) {
      if (e instanceof Auth0Error) {
        if (e.code === "invalid_signup" || e.code === "user_exists") {
          return res.status(409).json({ error: "user_exists", message: "An account with this email already exists. Try signing in instead." });
        }
        if (e.code === "invalid_password") {
          return res.status(400).json({
            error: "weak_password",
            message: e.description ?? "Password does not meet the security requirements.",
          });
        }
        return res.status(400).json({ error: "signup_failed", message: e.description ?? "Could not create account." });
      }
      throw e;
    }

    // Optional firm name + GSTIN (members) — kept by email until the member
    // profile exists, then moved onto it (lib/memberFirm.ts).
    if (parsedRole === "member") await stashMemberFirm(email, signupFirm);

    // 2. Stash the intended role in a cookie so findOrCreateUserFromAuth0
    //    can stamp users.primary_role on the brand-new row.
    res.cookie(ROLE_COOKIE, parsedRole, tempCookieOpts);

    // 3. Auto-login to get an Auth0 access token (so we can call /userinfo
    //    and learn the new user's `sub`).
    let tokens;
    try {
      tokens = await loginWithPassword(email, password);
    } catch {
      // Account was created at Auth0 but auto-login failed (e.g. tenant
      // requires email verification before first login). Fall back to manual.
      res.clearCookie(ROLE_COOKIE, clearCookieOpts);
      return res.json({ ok: true, requiresLogin: true, message: "Account created. Please check your email to verify it, then sign in." });
    }

    const profile = await fetchUserInfo(tokens.access_token);

    // Create the local users + oauth_links rows up front, regardless of
    // verification status. If we wait until after the user verifies their
    // email, the intendedRole (which lives only in ROLE_COOKIE) is gone by
    // then â€” and the next /login call has no way to materialise the rows,
    // so it 404s with no_account. Creating now means step 1 (sub match) on
    // the next login finds the row immediately.
    let result: Awaited<ReturnType<typeof findOrCreateUserFromAuth0>>;
    try {
      result = await findOrCreateUserFromAuth0(profile, { intendedRole: parsedRole });
    } catch (e) {
      res.clearCookie(ROLE_COOKIE, clearCookieOpts);
      if (e instanceof UnverifiedEmailError) {
        return res.status(403).json({ error: "email_unverified", message: "Account created. Please verify your email before signing in." });
      }
      throw e;
    }

    res.clearCookie(ROLE_COOKIE, clearCookieOpts);

    // First / middle / surname exactly as typed on the form.
    await applyNameParts("users", result.user.id, readNameParts(req.body?.name_parts));
    if (parsedRole === "member") await getMemberFirm(result.user.id); // moves the firm details onto the profile if it's linked already

    // Persist the declared MRN + directory-match flag on the freshly-created
    // users row so the branch admin sees it on Sign-up approvals. Applies to
    // members only; other roles never populate these fields.
    if (parsedRole === "member" && (signupMrn !== null || signupMrnInDirectory !== null)) {
      await db.update(users)
        .set({ signup_mrn: signupMrn, signup_mrn_in_directory: signupMrnInDirectory })
        .where(eq(users.id, result.user.id));
      // Link the MRN now (so the member isn't asked again) only when it's
      // safe: the ICAI list doesn't name a different email for it. Otherwise
      // they confirm it with a code to that email when they first book.
      if (signupMrnCanLink) await ensureMemberProfileFromSignup(result.user.id);
    }

    // Tell the admins (in the background — never blocks the sign-up).
    if ((result as { created?: boolean }).created) {
      if (parsedRole === "member" && signupMrn && signupMrnInDirectory === false) {
        alertUnlistedMember(result.user, signupMrn, "Sign-up form (email)");
      }
      if (result.user.status === "pending_approval") {
        alertStudentAwaitingApproval(result.user, "Sign-up form (email)");
      }
    }

    // Rows are in place. Only mint a session if the email is verified â€”
    // unverified users can't reach /dashboard until they click the link and
    // sign in again, but their account is fully provisioned and waiting.
    if (profile.email_verified === false) {
      return res.json({
        ok: true,
        requiresVerification: true,
        message: "Account created. Please check your email for a verification link before signing in.",
      });
    }

    const { user, isNew } = result;

    // Self-signups are now gated behind branch-admin approval. We do NOT
    // mint a session — the user must come back and sign in after the admin
    // has activated them. The frontend turns `requiresApproval` into a
    // dialog explaining how to get verified.
    if (user.status === "pending_approval") {
      return res.json({
        ok: true,
        requiresApproval: true,
        message: PENDING_APPROVAL_MESSAGE,
      });
    }

    const token = signSessionToken(user.id);
    res.cookie(SESSION_COOKIE, token, sessionCookieOptions);
    const redirect = await getPostLoginPath(user.id, isNew);
    res.json({ ok: true, redirect });
  } catch (err) {
    next(err);
  }
});

// â”€â”€â”€ POST /api/auth/forgot-password â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Always returns 200 to avoid leaking which emails are registered.
// POST /api/auth/resend-verification — "Resend verification email" on the
// sign-in page. Always returns 200 so it never reveals whether an email is
// registered or already verified.
authRouter.post("/resend-verification", resendVerificationLimiter, sameOrigin, async (req, res, next) => {
  try {
    const email = typeof req.body?.email === "string" ? req.body.email.trim() : "";
    if (!email || !email.includes("@")) {
      return res.status(400).json({ error: "missing_email", message: "Please enter your email." });
    }
    try {
      await resendVerificationEmail(email);
    } catch (e) {
      // Usually means the Auth0 Management API isn't authorised yet
      // (read:users + update:users). Logged for the admin; user sees ok.
      console.warn("[auth] resend-verification failed:", e instanceof Error ? e.message : e); // eslint-disable-line no-console
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// An account with no login yet (booked an event with only a membership
// number, or added by the branch office) has no password to reset. Create
// its Auth0 login with a random password nobody knows, so the normal
// "Reset your password" email below lets the person set their own password
// and sign in directly. Completing that reset also marks the email as
// verified in Auth0, so the first sign-in links to this existing account.
async function prepareLoginForReset(rawEmail: string): Promise<void> {
  const e = rawEmail.trim();
  const [u] = await db.select({ id: users.id, name: users.name, email: users.email, status: users.status })
    .from(users)
    .where(sql`lower(${users.email}) = lower(${e}) AND ${users.deleted_at} IS NULL`).limit(1);
  if (!u || u.status === "suspended") return;
  if (await hasLogin(u.id)) return; // already has a login — the reset email applies as is
  const throwaway = `${crypto.randomBytes(24).toString("base64url")}Aa1!`;
  try {
    await signupWithPassword({ email: u.email, password: throwaway, name: u.name || undefined });
  } catch (err) {
    // "user already exists" in Auth0 (e.g. signed up but never finished) is
    // fine — the reset email still reaches them. Anything else is logged.
    const code = err instanceof Auth0Error ? `${err.code ?? ""} ${err.message ?? ""}` : String(err);
    if (!/exist|invalid_signup/i.test(code)) console.warn("[auth] create login for reset failed:", code); // eslint-disable-line no-console
  }
}

// ─── POST /api/auth/set-new-password ───────────────────────────────────
// First sign-in after a temporary password: set their own. Only for
// accounts that still have a temporary password.
authRouter.post("/set-new-password", sameOrigin, requireUser, async (req: AuthedRequest, res, next) => {
  try {
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (password.length < 8 || !/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password)) {
      return res.status(400).json({ error: "weak_password", message: "Use at least 8 characters with a capital letter, a small letter and a number." });
    }
    if (!(await mustChangePassword(req.user!.id))) {
      return res.status(400).json({ error: "not_needed", message: "Your password is already set. Use “Forgot password” to change it." });
    }
    try {
      await completeTempLogin(req.user!.id, password);
    } catch (e) {
      const msg = e instanceof Auth0Error ? (e.message || "Password not accepted") : (e instanceof Error ? e.message : String(e));
      return res.status(400).json({ error: "password_rejected", message: /PasswordStrength|too weak|strength/i.test(msg) ? "That password is too weak. Try a longer one with letters, numbers and a symbol." : msg });
    }
    res.json({ ok: true });
  } catch (err) { next(err); }
});

authRouter.post("/forgot-password", forgotPasswordLimiter, sameOrigin, async (req, res, next) => {
  try {
    const { email } = req.body ?? {};
    if (typeof email !== "string" || !email) {
      return res.status(400).json({ error: "missing_email", message: "Please enter your email." });
    }
    // No login yet → create it first, so the reset email below works for
    // everyone and they can sign in directly with their new password.
    await prepareLoginForReset(email).catch(() => { /* never reveal anything */ });
    await requestPasswordReset(email).catch(() => {
      /* swallow â€” never reveal whether the email exists */
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// â”€â”€â”€ GET /api/auth/social/:provider â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Kicks off the redirect-based flow for social IdPs (Google, Microsoft, â€¦).
// Social logins inherently require leaving the site â€” Auth0 can't proxy them
// invisibly. The callback below handles the round-trip back.
authRouter.get("/social/:provider", (req, res) => {
  const connection = SOCIAL_CONNECTIONS[req.params.provider];
  if (!connection) {
    return redirectWithError(res, "/login", "Unsupported sign-in provider.");
  }

  const state = crypto.randomBytes(16).toString("hex");
  res.cookie(STATE_COOKIE, state, tempCookieOpts);

  const signup = req.query.mode === "signup";
  if (signup) {
    const role = parseRoleParam(req.query.role);
    if (role) res.cookie(ROLE_COOKIE, role, tempCookieOpts);
  }

  res.redirect(buildAuthorizeUrl(state, { signup, connection, forceAccountPicker: true }));
});

// â”€â”€â”€ GET /api/auth/callback â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Only used by the social flow now. Embedded email/password never hits this.
authRouter.get("/callback", async (req, res, next) => {
  const clearTempCookies = () => {
    res.clearCookie(STATE_COOKIE, clearCookieOpts);
    res.clearCookie(ROLE_COOKIE,  clearCookieOpts);
  };

  try {
    const { code, state, error, error_description } = req.query as Record<string, string>;

    if (error) {
      clearTempCookies();
      return redirectWithError(res, "/login", error_description ?? error);
    }
    if (!code || !state) {
      clearTempCookies();
      return redirectWithError(res, "/login", "Login was interrupted. Please try again.");
    }

    const cookieState = req.cookies?.[STATE_COOKIE];
    if (!cookieState || cookieState !== state) {
      clearTempCookies();
      return redirectWithError(res, "/login", "Your sign-in session expired. Please sign in again.");
    }

    // Code â†’ tokens â†’ profile
    const tokens = await exchangeCodeForTokens(code);
    const profile = await fetchUserInfo(tokens.access_token);

    const intendedRole = parseRoleParam(req.cookies?.[ROLE_COOKIE]);

    let result: Awaited<ReturnType<typeof findOrCreateUserFromAuth0>>;
    try {
      result = await findOrCreateUserFromAuth0(profile, { intendedRole });
    } catch (e) {
      clearTempCookies();
      if (e instanceof MissingEmailError) {
        return redirectWithError(res, "/login", "Your identity provider did not share an email address. Please try a different sign-in method.");
      }
      if (e instanceof UnverifiedEmailError) {
        return redirectWithError(res, "/login", "Please verify your email address with your identity provider before signing in.");
      }
      if (e instanceof NoAccountError) {
        return redirectWithError(res, "/signup", "No account exists for this email yet. Please create one.");
      }
      throw e;
    }

    const { user, isNew } = result;

    // Social sign-up of a student → let the admins know it's waiting.
    // (Members give their MRN on the onboarding form; checked there.)
    if ((result as { created?: boolean }).created && user.status === "pending_approval") {
      alertStudentAwaitingApproval(user, "Google / social sign-in");
    }

    // Self-signups (incl. social) are gated until the branch admin approves.
    // Bounce back to /login with the message — same UX as the embedded flow.
    if (user.status === "pending_approval") {
      clearTempCookies();
      return redirectWithError(res, "/login", PENDING_APPROVAL_MESSAGE);
    }

    const token = signSessionToken(user.id);

    clearTempCookies();
    res.cookie(SESSION_COOKIE, token, sessionCookieOptions);

    const redirect = await getPostLoginPath(user.id, isNew);
    res.redirect(`${appUrl()}${redirect}`);
  } catch (err) {
    next(err);
  }
});

// â”€â”€â”€ GET /api/auth/me â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Returns the logged-in user PLUS their currently-active role assignments
// (the real source of truth â€” primary_role is just a UI hint).
authRouter.get("/me", requireUser, async (req: AuthedRequest, res, next) => {
  try {
    if (!req.user) return res.status(401).json({ error: "unauthenticated" });
    const { id, name, email, phone, primary_role, locale, avatar_id, branch_id } = req.user;

    const now = new Date();
    const assignments = await db
      .select({
        code: roles.code,
        name: roles.name,
        scope_committee_id: userRoleAssignments.scope_committee_id,
        effective_from: userRoleAssignments.effective_from,
        effective_to: userRoleAssignments.effective_to,
      })
      .from(userRoleAssignments)
      .innerJoin(roles, eq(roles.id, userRoleAssignments.role_id))
      .where(
        and(
          eq(userRoleAssignments.user_id, id),
          or(
            isNull(userRoleAssignments.effective_to),
            gte(userRoleAssignments.effective_to, now.toISOString().slice(0, 10)),
          ),
        ),
      );

    let [mp]: Array<{ mrn: string } | undefined> = await db.select({ mrn: memberProfiles.mrn }).from(memberProfiles)
      .where(and(eq(memberProfiles.user_id, id), isNull(memberProfiles.deleted_at))).limit(1);
    // Members who gave their MRN on the sign-up form but never reached the
    // profile form had no member profile, so booking asked for the MRN
    // again. Create it from the sign-up MRN (once).
    if (!mp && primary_role === "member") {
      mp = await ensureMemberProfileFromSignup(id) ?? undefined;
    }

    res.json({
      id, name, email, phone, primary_role, locale, avatar_id, branch_id,
      mrn: mp?.mrn ?? null,
      roles: assignments,
      // Login created by the branch with a temporary password → the site
      // asks them to set their own before anything else.
      must_change_password: await mustChangePassword(id).catch(() => false),
    });
  } catch (err) {
    next(err);
  }
});

// â”€â”€â”€ POST /api/auth/logout â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// We only clear our own session cookie. We don't redirect to Auth0's /v2/logout
// because (a) password users never opened an Auth0 browser session in the
// embedded flow, and (b) social users hit /authorize with prompt=login next
// time, so a stale Auth0 SSO cookie wouldn't be silently reused anyway.
authRouter.post("/logout", sameOrigin, async (_req, res, next) => {
  try {
    res.clearCookie(SESSION_COOKIE, clearCookieOpts);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
