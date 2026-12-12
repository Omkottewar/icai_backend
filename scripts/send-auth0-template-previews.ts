// Sends a preview of every Auth0 email template in docs/auth0-email-templates
// to one address, with sample values filled in ({{ url }}, {{ code }}, …).
// Uses the portal's normal email path (Resend, then Brevo as backup).
//
//   npx tsx scripts/send-auth0-template-previews.ts you@example.com
import "dotenv/config";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sendEmail } from "../server/lib/email.js";

const to = process.argv[2];
if (!to || !to.includes("@")) {
  console.error("Usage: npx tsx scripts/send-auth0-template-previews.ts you@example.com");
  process.exit(1);
}

const dir = join(process.cwd(), "docs", "auth0-email-templates");
const readme = readFileSync(join(dir, "README.md"), "utf8");
const subjects = new Map<string, string>();
for (const m of readme.matchAll(/^\| (\S+\.html) \| (.+) \|$/gm)) subjects.set(m[1], m[2]);

const files = readdirSync(dir).filter((f) => /^\d\d-.*\.html$/.test(f)).sort();
for (const f of files) {
  const html = readFileSync(join(dir, f), "utf8")
    .replace(/\{\{\s*url\s*\}\}/g, "https://nagpur.icai.org/?preview=auth0-template")
    .replace(/\{\{\s*code\s*\}\}/g, "482913")
    .replace(/\{\{\s*user\.email\s*\}\}/g, to);
  const subject = `[PREVIEW] ${subjects.get(f) ?? f}`;
  const r = await sendEmail({ to, subject, body: `${subject}\n\n(Preview of the Auth0 template ${f})`, html });
  console.log(`${r.status === "sent" ? "✓" : "✗"} ${f} → ${r.status}${"error" in r ? `: ${r.error}` : ""}${"messageId" in r && r.messageId ? ` (${r.messageId})` : ""}`);
  await new Promise((res) => setTimeout(res, 700));
}
process.exit(0);
