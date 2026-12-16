// Email transport. Order: Resend → Brevo → Amazon SES (each only if configured).
// Uses the Resend HTTP API (https://resend.com) first.
// The verified sending domain for this tenant is icainagpur.in — set in the
// Resend dashboard alongside the SPF/DKIM/DMARC DNS records on Hostinger.
//
// Behaviour when RESEND_API_KEY is not configured:
//   • In development, mail is logged to stdout and treated as "skipped". This
//     lets the rest of the pipeline (notification rows, delivery audit) run
//     end-to-end without a real API key.
//   • In production, missing credentials cause sendEmail() to return a
//     "failed" result, so the delivery row is recorded as failed and the
//     admin can see the gap.
//
// The Resend SDK is loaded lazily so a missing dependency in dev does not
// crash the import graph at boot.

import "dotenv/config";
import { renderEmailHtml } from "./emailTemplate.js";

// ── Backup provider: Brevo ────────────────────────────────────────────
// Resend's free plan allows 100 emails/day. When Resend refuses (daily
// limit or any other error), the same email goes out through Brevo
// (free plan: 300/day) if BREVO_API_KEY is set. After Resend reports its
// daily limit we skip it until the limit resets (midnight UTC = 5:30 AM IST).
// The Brevo account must have the same sending domain as EMAIL_FROM verified.
let resendQuotaHitUntil = 0;

function nextUtcMidnight(): number {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

function isQuotaError(msg: string): boolean {
  return /quota|daily_quota|rate.?limit|too many|sending limit|limit exceeded|not enough credits|out of credits/i.test(msg);
}

function parseFrom(from: string): { name?: string; email: string } {
  const m = from.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  return m ? { name: m[1].trim() || undefined, email: m[2].trim() } : { email: from.trim() };
}

async function sendViaBrevo(from: string, input: { to: string; subject: string; text: string; html: string }): Promise<SendEmailResult> {
  try {
    const r = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": process.env.BREVO_API_KEY!, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        sender: parseFrom(from),
        to: [{ email: input.to }],
        subject: input.subject,
        textContent: input.text,
        htmlContent: input.html,
      }),
    });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) return { status: "failed", error: `brevo: ${j?.message || `HTTP ${r.status}`}` };
    return { status: "sent", messageId: j?.messageId ? `brevo:${j.messageId}` : "brevo" };
  } catch (err) {
    return { status: "failed", error: `brevo: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// ── Third provider: Amazon SES (SMTP) ─────────────────────────────────
// Used when Resend and Brevo both refuse (quota or error). Pay-per-use:
// about $0.10 per 1,000 emails, no daily cap once SES production access
// is granted. Uses SES SMTP credentials (SES console → SMTP settings →
// "Create SMTP credentials"), not the AWS access keys.
//   SES_SMTP_USER, SES_SMTP_PASS   — the SMTP credentials
//   SES_REGION                     — default ap-south-1 (Mumbai)
// The domain in EMAIL_FROM must be verified in SES (DKIM records).
let brevoQuotaHitUntil = 0;
let sesTransport: any = null;

function sesConfigured(): boolean {
  return Boolean(process.env.SES_SMTP_USER && process.env.SES_SMTP_PASS);
}

async function sendViaSes(from: string, input: { to: string; subject: string; text: string; html: string }): Promise<SendEmailResult> {
  try {
    if (!sesTransport) {
      const nodemailer = (await import("nodemailer")).default;
      const region = (process.env.SES_REGION || "ap-south-1").trim();
      sesTransport = nodemailer.createTransport({
        host: (process.env.SES_SMTP_HOST || `email-smtp.${region}.amazonaws.com`).trim(),
        port: Number(process.env.SES_SMTP_PORT) || 587,
        secure: false,          // STARTTLS
        requireTLS: true,
        auth: { user: process.env.SES_SMTP_USER!, pass: process.env.SES_SMTP_PASS! },
        connectionTimeout: 15_000,
        socketTimeout: 20_000,
      });
    }
    const info = await sesTransport.sendMail({ from, to: input.to, subject: input.subject, text: input.text, html: input.html });
    return { status: "sent", messageId: info?.messageId ? `ses:${info.messageId}` : "ses" };
  } catch (err) {
    return { status: "failed", error: `ses: ${err instanceof Error ? err.message : String(err)}` };
  }
}

let clientPromise: Promise<any> | null = null;
let clientDisabled = false;

function resendConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY);
}

async function getClient() {
  if (clientDisabled) return null;
  if (!resendConfigured()) return null;
  if (clientPromise) return clientPromise;

  clientPromise = (async () => {
    let Resend: any;
    try {
      const mod = await import("resend");
      Resend = mod.Resend;
    } catch (err) {
      clientDisabled = true;
      // eslint-disable-next-line no-console
      console.warn("[email] resend SDK not installed; emails will be logged only");
      return null;
    }
    return new Resend(process.env.RESEND_API_KEY);
  })();

  return clientPromise;
}

export type SendEmailInput = {
  to: string;
  subject: string;
  body: string;          // plain-text body
  html?: string;          // optional HTML body
};

export type SendEmailResult =
  | { status: "sent"; messageId?: string }
  | { status: "skipped"; reason: string }
  | { status: "failed"; error: string };

// Hard blocklist — recipients matching ANY of these domain suffixes are
// rejected before Resend ever sees them, regardless of NODE_ENV. Belt-and-
// braces protection against accidentally emailing the real ICAI organisation
// while developing or after a config flip.
//
// To send to one of these in production (after auditing the recipient list),
// remove the entry or set ALLOW_ICAI_OUTBOUND=1.
//
// Ordered MOST-SPECIFIC first so the audit log shows the closest match
// (e.g. "blocked_domain:nagpur.icai.org" instead of the broader "icai.org").
const BLOCKED_DOMAINS = [
  "nagpur.icai.org",
  "wirc-icai.org",
  "icai.org",
  "icai.in",
];

function isBlockedRecipient(addr: string): string | null {
  if (process.env.ALLOW_ICAI_OUTBOUND === "1") return null;
  const m = addr.match(/<([^>]+)>|([^\s<>]+@[^\s<>]+)/);
  const email = (m?.[1] ?? m?.[2] ?? addr).toLowerCase().trim();
  const host = email.split("@")[1];
  if (!host) return null;
  for (const blocked of BLOCKED_DOMAINS) {
    if (host === blocked || host.endsWith("." + blocked)) return blocked;
  }
  return null;
}

/**
 * Send a single transactional email.
 *
 * Returns a structured result instead of throwing — the caller (notify())
 * records this on the delivery audit row regardless of outcome.
 */
export async function sendEmail(input: SendEmailInput): Promise<SendEmailResult> {
  const from = process.env.EMAIL_FROM || "ICAI Nagpur <no-reply@icainagpur.in>";

  // Safety net — runs before client setup so even a totally misconfigured
  // path can't slip through. Logs loudly so the admin log makes it obvious
  // why a delivery was refused.
  const blockedDomain = isBlockedRecipient(input.to);
  if (blockedDomain) {
    // eslint-disable-next-line no-console
    console.warn(`[email] BLOCKED outbound to '${input.to}' — domain '${blockedDomain}' is on the safety blocklist. Set ALLOW_ICAI_OUTBOUND=1 to override.`);
    return { status: "skipped", reason: `blocked_domain:${blockedDomain}` };
  }

  const client = await getClient();
  const brevoOn = Boolean(process.env.BREVO_API_KEY);
  const sesOn = sesConfigured();
  if (!client && (brevoOn || sesOn)) {
    const html0 = input.html ?? renderEmailHtml({ subject: input.subject, body: input.body });
    return sendBackups(from, { to: input.to, subject: input.subject, text: input.body, html: html0 }, brevoOn, sesOn, null);
  }
  if (!client) {
    if (process.env.NODE_ENV === "production") {
      return { status: "failed", error: "resend_not_configured" };
    }
    // dev fallback — log and pretend it sent
    // eslint-disable-next-line no-console
    console.log(`[email:dev] from=${from} to=${input.to}\n  subject=${input.subject}\n  body=${input.body.slice(0, 200)}${input.body.length > 200 ? "…" : ""}`);
    return { status: "skipped", reason: "resend_not_configured_dev" };
  }

  // Auto-render a branded HTML envelope when the caller didn't pass one.
  // Plain-text body still ships in the `text` field as a fallback for
  // accessibility / text-only clients. Callers that already build HTML
  // (e.g. the Resend smoke test) keep their custom layout.
  const html = input.html
    ?? renderEmailHtml({ subject: input.subject, body: input.body });

  const backup = (prev: SendEmailResult | null) =>
    sendBackups(from, { to: input.to, subject: input.subject, text: input.body, html }, brevoOn, sesOn, prev);

  // Resend's daily limit already hit today → go straight to the backups.
  if ((brevoOn || sesOn) && Date.now() < resendQuotaHitUntil) return backup(null);

  let result: SendEmailResult;
  try {
    const { data, error } = await client.emails.send({
      from,
      to:      input.to,
      subject: input.subject,
      text:    input.body,
      html,
    });
    if (error) {
      const msg = typeof error === "string" ? error : `${error.name ?? ""} ${error.message || JSON.stringify(error)}`;
      result = { status: "failed", error: msg.trim() };
    } else {
      return { status: "sent", messageId: data?.id };
    }
  } catch (err) {
    result = { status: "failed", error: err instanceof Error ? err.message : String(err) };
  }

  if (isQuotaError(result.error)) {
    if (Date.now() >= resendQuotaHitUntil) {
      // eslint-disable-next-line no-console
      console.warn(`[email] Resend daily limit reached — ${brevoOn || sesOn ? "using the backup providers until 5:30 AM IST" : "no backup provider set, emails will fail until 5:30 AM IST"}`);
    }
    resendQuotaHitUntil = nextUtcMidnight();
  }
  if (!brevoOn && !sesOn) return result;
  return backup(result);
}

// Brevo first, then Amazon SES. A Brevo daily-limit refusal skips Brevo
// until midnight UTC (5:30 AM IST), like Resend.
async function sendBackups(
  from: string,
  msg: { to: string; subject: string; text: string; html: string },
  brevoOn: boolean, sesOn: boolean,
  prev: SendEmailResult | null,
): Promise<SendEmailResult> {
  const errors: string[] = prev && prev.status === "failed" ? [prev.error] : [];
  if (brevoOn && Date.now() >= brevoQuotaHitUntil) {
    const b = await sendViaBrevo(from, msg);
    if (b.status === "sent") return b;
    if (b.status === "failed") {
      errors.push(b.error);
      if (isQuotaError(b.error)) {
        if (Date.now() >= brevoQuotaHitUntil) {
          // eslint-disable-next-line no-console
          console.warn(`[email] Brevo daily limit reached — ${sesOn ? "using Amazon SES until 5:30 AM IST" : "no SES set up"}`);
        }
        brevoQuotaHitUntil = nextUtcMidnight();
      }
    }
  }
  if (sesOn) {
    const s = await sendViaSes(from, msg);
    if (s.status === "sent") return s;
    if (s.status === "failed") errors.push(s.error);
  }
  return { status: "failed", error: errors.join(" | ") || "no email provider available" };
}
