// One-off: tell people whose emails failed on 12 Dec 2026 (Resend daily
// limit) that email is working again and what to do next.
//
//   npx tsx scripts/notify-email-outage.ts --verify a@x.com,b@y.com --code c@z.com
//
//   --verify  people whose "Verify your email" (Auth0) email failed.
//             Resend their verification email from Auth0 FIRST
//             (User Management → Users → user → Send verification email).
//   --code    people whose 6-digit verification code email failed.
//   --dry     print what would be sent, send nothing.
import "dotenv/config";
import { sendEmail } from "../server/lib/email.js";

const args = process.argv.slice(2);
const list = (flag: string) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1].split(",").map((s) => s.trim().toLowerCase()).filter((s) => s.includes("@")) : [];
};
const dry = args.includes("--dry");
const verify = [...new Set(list("--verify"))];
const code = [...new Set(list("--code"))].filter((e) => !verify.includes(e));
if (!verify.length && !code.length) {
  console.error("Usage: npx tsx scripts/notify-email-outage.ts --verify a@x.com,b@y.com --code c@z.com [--dry]");
  process.exit(1);
}

const SUBJECT = "Sorry for the delay — ICAI Nagpur Branch portal emails are working again";
const VERIFY_BODY = `Hello,

Thank you for signing up on the ICAI Nagpur Branch portal. Earlier today a temporary problem with our email service stopped your verification email from reaching you. We're sorry for the inconvenience.

The problem is now fixed and we've sent you a fresh verification email. Please open it, click **Verify email address**, and then sign in.

Sign in: https://nagpur.icai.org/login

If you can't find it, please check your Spam or Promotions folder. Still stuck? Write to nagpur@icai.in.

— ICAI Nagpur Branch (WIRC)`;

const CODE_BODY = `Hello,

Earlier today a temporary problem with our email service stopped your 6-digit verification code from reaching you. We're sorry for the inconvenience.

The problem is now fixed. Codes are valid for only 10 minutes, so please sign in and request a new code — it will arrive within a minute.

Sign in: https://nagpur.icai.org/login

If you can't find it, please check your Spam or Promotions folder. Still stuck? Write to nagpur@icai.in.

— ICAI Nagpur Branch (WIRC)`;

const jobs = [
  ...verify.map((to) => ({ to, body: VERIFY_BODY, kind: "verify" })),
  ...code.map((to) => ({ to, body: CODE_BODY, kind: "code" })),
];
for (const j of jobs) {
  if (dry) { console.log(`[dry] ${j.kind.padEnd(6)} → ${j.to}`); continue; }
  const r = await sendEmail({ to: j.to, subject: SUBJECT, body: j.body });
  console.log(`${r.status === "sent" ? "✓" : "✗"} ${j.kind.padEnd(6)} → ${j.to} ${r.status}${"error" in r ? `: ${r.error}` : ""}`);
  await new Promise((res) => setTimeout(res, 700));
}
process.exit(0);
