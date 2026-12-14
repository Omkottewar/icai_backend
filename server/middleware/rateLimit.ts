import rateLimit from "express-rate-limit";

// Rate limits sit in front of Auth0's own throttling. Auth0 will throttle too,
// but we want to fail fast at the edge before burning Auth0 quota, and to
// return a friendlier "try again in a moment" response.
//
// Limits are per-IP. behind a reverse proxy you'll want app.set("trust proxy", 1)
// in server/index.ts so req.ip resolves correctly.

const minutes = (n: number) => n * 60 * 1000;
const hours   = (n: number) => n * 60 * 60 * 1000;

const baseOpts = {
  standardHeaders: "draft-7" as const,
  legacyHeaders: false,
  message: { error: "Too many requests. Please wait a bit and try again.", message: "Too many requests. Please wait a bit and try again.", code: "rate_limited" },
};

/** Sign-in: 10 attempts per 15 min per IP. Tighter than Auth0 to fail fast. */
export const loginLimiter = rateLimit({
  ...baseOpts,
  windowMs: minutes(15),
  limit: 10,
});

/** Sign-up: 5 per hour per IP. Stops the most basic bot signup attempts. */
export const signupLimiter = rateLimit({
  ...baseOpts,
  windowMs: hours(1),
  limit: 5,
});

/** Forgot password: 3 per hour per IP. Prevents email-bombing via our endpoint. */
export const forgotPasswordLimiter = rateLimit({
  ...baseOpts,
  windowMs: hours(1),
  limit: 3,
});

/** "Resend verification email" on the sign-in page — 3 per hour per IP. */
export const resendVerificationLimiter = rateLimit({
  ...baseOpts,
  windowMs: hours(1),
  limit: 3,
});

/**
 * Booking / registration write endpoints — 20 write attempts per 5 min per IP.
 * Legitimate students never hit this ceiling (booking is a one-time action per
 * month per event); it exists so a script can't brute-book / bulk-register /
 * flood the UTR-submit endpoint and saturate the DB pool.
 */
export const bookingWriteLimiter = rateLimit({
  ...baseOpts,
  windowMs: minutes(5),
  limit: 20,
});
