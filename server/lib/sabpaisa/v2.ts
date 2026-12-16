// SabPaisa Merchant API v2 (https://devdocs.sabpaisa.in) — TEST ONLY for now.
//
// Used only by the admin "SabPaisa v2 test" panel. The live site still uses
// the older API in client.ts. Test payments live in their own table
// (sabpaisa_v2_tests), so they never touch real payments, reports or the
// automatic pending-payment checker.
//
// Env (set on Fly):
//   SABPAISA_V2_ENV            "staging" (default) or "production"
//   SABPAISA_V2_API_KEY        sent as X-Api-Key
//   SABPAISA_V2_SECRET_KEY     HMAC key for checksum + return signature
//   SABPAISA_V2_MERCHANT_ID    merchantId / clientCode / X-Merchant-Id
//   SABPAISA_V2_CLIENT_CODE    optional, if different from the merchant id
//   SABPAISA_V2_WEBHOOK_SECRET optional, defaults to the secret key
//   SABPAISA_V2_RETURN_URL     optional, defaults to <site>/api/payments/sabpaisa-v2/return
//
// Calls go through the Mumbai relay when SABPAISA_PROXY_URL is set (same as
// the old API) — production needs a whitelisted IP, staging doesn't.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "../../../db/client.js";
import { sabpaisaForwarder, sabpaisaRequest } from "./relay.js";

const BASE = {
  staging:    "https://staging-sb-merchant-api.sabpaisa.in",
  production: "https://merchant-api.sabpaisa.in",
} as const;

export interface V2Config {
  env: "staging" | "production";
  baseUrl: string;
  apiKey: string;
  secretKey: string;
  merchantId: string;
  clientCode: string;
  webhookSecret: string;
  returnUrl: string;
}

const env = (k: string) => (process.env[k] ?? "").trim();

function siteOrigin(): string {
  for (const k of ["SABPAISA_CALLBACK_URL", "SABPAISA_RETURN_URL", "APP_URL"]) {
    const v = env(k);
    if (v) { try { return new URL(v).origin; } catch { /* next */ } }
  }
  return "https://nagpur.icai.org";
}

/** What's set (never the secret values) — for the admin panel. */
export function v2Status() {
  const e = env("SABPAISA_V2_ENV") === "production" ? "production" : "staging";
  return {
    env: e,
    base_url: env("SABPAISA_V2_BASE_URL") || BASE[e],   // override only for local testing
    api_key_set: Boolean(env("SABPAISA_V2_API_KEY")),
    secret_key_set: Boolean(env("SABPAISA_V2_SECRET_KEY")),
    merchant_id: env("SABPAISA_V2_MERCHANT_ID") || null,
    client_code: env("SABPAISA_V2_CLIENT_CODE") || env("SABPAISA_V2_MERCHANT_ID") || null,
    webhook_secret_set: Boolean(env("SABPAISA_V2_WEBHOOK_SECRET")),
    return_url: env("SABPAISA_V2_RETURN_URL") || `${siteOrigin()}/api/payments/sabpaisa-v2/return`,
    webhook_url: `${siteOrigin()}/api/payments/sabpaisa-v2/webhook`,
    via_relay: Boolean(env("SABPAISA_PROXY_URL")) || Boolean(sabpaisaForwarder()),
    // 'forwarder' = the relay makes the call with curl; 'tunnel' = relay only passes it through.
    relay_mode: sabpaisaForwarder() ? "forwarder" : env("SABPAISA_PROXY_URL") ? "tunnel" : null,
  };
}

export function v2Config(): V2Config {
  const s = v2Status();
  const missing = [
    !s.api_key_set && "SABPAISA_V2_API_KEY",
    !s.secret_key_set && "SABPAISA_V2_SECRET_KEY",
    !s.merchant_id && "SABPAISA_V2_MERCHANT_ID",
  ].filter(Boolean);
  if (missing.length) throw new Error(`Missing ${missing.join(", ")}`);
  return {
    env: s.env as V2Config["env"],
    baseUrl: s.base_url,
    apiKey: env("SABPAISA_V2_API_KEY"),
    secretKey: env("SABPAISA_V2_SECRET_KEY"),
    merchantId: s.merchant_id!,
    clientCode: s.client_code!,
    webhookSecret: env("SABPAISA_V2_WEBHOOK_SECRET") || env("SABPAISA_V2_SECRET_KEY"),
    returnUrl: s.return_url,
  };
}

// ─── Storage for test payments ───────────────────────────────────────────
let ensured: Promise<void> | null = null;
export function ensureV2TestTable(): Promise<void> {
  ensured ??= db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS sabpaisa_v2_tests (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      merchant_txn_id text UNIQUE NOT NULL,
      env             text NOT NULL,
      amount_paise    integer NOT NULL,
      note            text,
      status          text NOT NULL DEFAULT 'created',
      sp_txn_id       text,
      payment_id      text,
      created_by      uuid,
      create_response jsonb,
      return_params   jsonb,
      return_sig_ok   boolean,
      enquiry         jsonb,
      refund          jsonb,
      refund_status   jsonb,
      webhooks        jsonb NOT NULL DEFAULT '[]'::jsonb,
      created_at      timestamptz NOT NULL DEFAULT now(),
      updated_at      timestamptz NOT NULL DEFAULT now()
    )`))
    .then(() => undefined)
    .catch((e) => { ensured = null; throw e; });
  return ensured;
}

// ─── HTTP helper ─────────────────────────────────────────────────────────
export interface V2Reply {
  http_status: number; ok: boolean; body: any; raw?: string;
  // Filled when SabPaisa's Cloudflare blocks the call — the Ray ID and the IP
  // Cloudflare saw are what SabPaisa needs to find and lift the block.
  cloudflare?: { ray_id: string | null; seen_ip: string | null; reason: string | null };
}

function cloudflareBlockInfo(html: string): V2Reply["cloudflare"] | undefined {
  if (!/cloudflare/i.test(html)) return undefined;
  const pick = (re: RegExp) => (html.match(re)?.[1] ?? "").replace(/<[^>]+>/g, "").trim() || null;
  return {
    ray_id:  pick(/Ray ID:?\s*(?:<[^>]*>\s*)*([0-9a-f]{12,20})/i),
    seen_ip: pick(/id="cf-footer-ip"[^>]*>\s*([0-9a-f.:]+)/i) ?? pick(/Your IP:?\s*(?:<[^>]*>\s*)*([0-9a-f.:]{7,45})/i),
    reason:  pick(/<h1[^>]*>([\s\S]*?)<\/h1>/i) ?? pick(/<h2[^>]*>([\s\S]*?)<\/h2>/i),
  };
}

async function call(cfg: V2Config, method: "GET" | "POST", path: string, payload?: unknown, extraHeaders: Record<string, string> = {}): Promise<V2Reply> {
  const headers: Record<string, string> = {
    "X-Api-Key": cfg.apiKey,
    // Every v2 call needs it (create order answered 401 "X-Merchant-Id header is required").
    "X-Merchant-Id": cfg.merchantId,
    "Accept": "application/json",
    // SabPaisa's Cloudflare blocks requests with no User-Agent (same header as client.ts).
    "User-Agent": "Mozilla/5.0 (compatible; ICAI-Nagpur-Portal/1.0; +https://nagpur.icai.org)",
    ...extraHeaders,
  };
  let body = "";
  if (payload !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(payload); }
  const res = await sabpaisaRequest(method, cfg.baseUrl + path, headers, body);
  let parsed: any = null;
  try { parsed = JSON.parse(res.text); } catch { /* not JSON */ }
  return parsed !== null
    ? { http_status: res.status, ok: res.ok, body: parsed }
    : { http_status: res.status, ok: res.ok, body: null, cloudflare: cloudflareBlockInfo(res.text), raw: res.text.replace(/\s+/g, " ").slice(0, 600) };
}

const hmacHex = (key: string, msg: string) => createHmac("sha256", key).update(msg, "utf8").digest("hex");

// ─── 1. Create payment ───────────────────────────────────────────────────
export function newMerchantTxnId(): string {
  return `NGPV2${Date.now().toString(36)}${randomBytes(4).toString("hex")}`.toUpperCase();
}

export async function createPaymentV2(cfg: V2Config, p: {
  merchantTxnId: string; amountPaise: number;
  name: string; email: string; phone: string; description: string;
}): Promise<{ request: Record<string, unknown>; reply: V2Reply }> {
  const timestamp = Math.floor(Date.now() / 1000);
  const currency = "INR";
  const checksum = hmacHex(cfg.secretKey, `${cfg.merchantId}|${p.merchantTxnId}|${p.amountPaise}|${currency}|${timestamp}`);
  const request = {
    merchantId: cfg.merchantId,
    merchantTxnId: p.merchantTxnId,
    amount: p.amountPaise,
    currency,
    customerName: p.name,
    customerEmail: p.email,
    customerPhone: p.phone,
    returnUrl: cfg.returnUrl,
    description: p.description,
    timestamp,
    checksum,
  };
  const reply = await call(cfg, "POST", "/api/v2/payments", request);
  // Never store the checksum alongside the request we keep for display.
  return { request: { ...request, checksum: "(hidden)" }, reply };
}

/** checkoutUrl from the create reply, with clientSecret appended as the API Reference shows. */
export function checkoutLinks(body: any): { withSecret: string | null; plain: string | null } {
  const d = body?.data ?? body ?? {};
  const url: string | undefined = d.checkoutUrl ?? d.checkout_url;
  const secret: string | undefined = d.clientSecret ?? d.client_secret;
  if (!url) return { withSecret: null, plain: null };
  if (!secret || /[?&]clientSecret=/.test(url)) return { withSecret: url, plain: url };
  return { withSecret: `${url}${url.includes("?") ? "&" : "?"}clientSecret=${encodeURIComponent(secret)}`, plain: url };
}

// ─── 2. Return URL signature ─────────────────────────────────────────────
// Sort the params (minus `signature`) by key, join key=value with "|",
// HMAC-SHA256 with the secret key, lowercase hex.
export function verifyReturnSignature(cfg: V2Config, params: Record<string, string>): boolean {
  const sig = String(params.signature ?? "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sig)) return false;
  const msg = Object.keys(params).filter((k) => k !== "signature").sort()
    .map((k) => `${k}=${params[k]}`).join("|");
  const want = hmacHex(cfg.secretKey, msg);
  return timingSafeEqual(Buffer.from(want, "hex"), Buffer.from(sig, "hex"));
}

// ─── 3. Transaction enquiry ──────────────────────────────────────────────
export function enquireV2(cfg: V2Config, merchantTxnId: string, spTxnId?: string | null): Promise<V2Reply> {
  return call(cfg, "POST", "/api/v2/payments/enquiry", {
    clientCode: cfg.clientCode,
    merchantTxnId,
    ...(spTxnId ? { spTxnId } : {}),
  });
}

// ─── 4. Refunds ──────────────────────────────────────────────────────────
export function refundV2(cfg: V2Config, txnId: string, amountPaise: number, reason: string): Promise<V2Reply> {
  return call(cfg, "POST", "/api/v2/refunds", { txnId, amount: amountPaise, reason: reason.slice(0, 500) },
    { "X-Merchant-Id": cfg.clientCode });
}

export function refundStatusV2(cfg: V2Config, refundId: string): Promise<V2Reply> {
  return call(cfg, "GET", `/api/v2/refunds/${encodeURIComponent(refundId)}`, undefined,
    { "X-Merchant-Id": cfg.clientCode });
}

// ─── 5. Webhook signature ────────────────────────────────────────────────
// X-SabPaisa-Signature: "{timestamp}.{base64 HMAC-SHA256(secret, `${timestamp}.${rawBody}`)}"
export function verifyWebhookSignature(cfg: V2Config, header: string, rawBody: string): { ok: boolean; reason?: string } {
  const h = String(header ?? "");
  const dot = h.indexOf(".");
  if (dot <= 0) return { ok: false, reason: "missing or malformed signature header" };
  const ts = h.slice(0, dot);
  const sig = h.slice(dot + 1);
  const n = Number(ts);
  if (!Number.isFinite(n)) return { ok: false, reason: "bad timestamp" };
  const ms = n < 1e12 ? n * 1000 : n;           // docs disagree on seconds vs milliseconds
  if (Math.abs(Date.now() - ms) > 5 * 60 * 1000) return { ok: false, reason: "timestamp older than 5 minutes" };
  const want = createHmac("sha256", cfg.webhookSecret).update(`${ts}.${rawBody}`, "utf8").digest();
  let got: Buffer;
  try { got = Buffer.from(sig, "base64"); } catch { return { ok: false, reason: "signature not base64" }; }
  if (got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, reason: "signature mismatch" };
  return { ok: true };
}

/** Pick a plain status word out of any v2 reply shape. */
export function statusOf(body: any): string | null {
  const d = body?.data ?? body ?? {};
  const s = d.status ?? d.paymentStatus ?? d.txnStatus;
  return typeof s === "string" ? s.toUpperCase() : null;
}
