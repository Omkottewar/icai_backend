// SabPaisa only accepts server calls (transaction status, refunds) from a
// whitelisted Indian IP. Our Fly machines have no fixed IP, so these calls
// go through a small relay in Mumbai (AWS Lightsail, fixed IP) when
// SABPAISA_PROXY_URL is set, e.g. http://relay:<password>@13.234.x.x:8888
//
// The relay is a plain HTTPS "CONNECT" proxy: it opens a tunnel and our
// server speaks TLS straight to SabPaisa through it, so the relay never
// sees the request or the keys. Only SabPaisa's hosts are allowed through
// (enforced on the relay too). No extra npm packages needed.

import http from "node:http";
import https from "node:https";
import tls from "node:tls";

export function sabpaisaProxyUrl(): URL | null {
  const raw = (process.env.SABPAISA_PROXY_URL ?? "").trim();
  if (!raw) return null;
  try { return new URL(raw); } catch { return null; }
}

/** Is this URL one of SabPaisa's API hosts? (only those use the relay) */
function isSabPaisaHost(host: string) {
  return host === "sabpaisa.in" || host.endsWith(".sabpaisa.in");
}

function openTunnel(proxy: URL, host: string, port: number, timeoutMs: number): Promise<import("node:net").Socket> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: `${host}:${port}` };
    if (proxy.username) {
      const cred = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      headers["Proxy-Authorization"] = `Basic ${Buffer.from(cred).toString("base64")}`;
    }
    const req = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 8888,
      method: "CONNECT",
      path: `${host}:${port}`,
      headers,
      timeout: timeoutMs,
    });
    req.once("connect", (res, socket) => {
      if (res.statusCode === 200) return resolve(socket);
      socket.destroy();
      reject(new Error(`SabPaisa relay refused the connection (HTTP ${res.statusCode})`));
    });
    req.once("timeout", () => req.destroy(new Error("SabPaisa relay timed out")));
    req.once("error", (e) => reject(new Error(`SabPaisa relay unreachable: ${e.message}`)));
    req.end();
  });
}

/**
 * POST to a SabPaisa API URL — through the relay when configured, directly
 * otherwise. Returns the status and body text (callers parse JSON).
 */
export async function sabpaisaPost(url: string, headers: Record<string, string>, body: string, timeoutMs = 20_000): Promise<{ status: number; ok: boolean; text: string }> {
  return sabpaisaRequest("POST", url, headers, body, timeoutMs);
}

/** Any method (GET/POST) to a SabPaisa API URL — through the relay when configured. */
export async function sabpaisaRequest(method: "GET" | "POST", url: string, headers: Record<string, string>, body = "", timeoutMs = 20_000): Promise<{ status: number; ok: boolean; text: string }> {
  const proxy = sabpaisaProxyUrl();
  const u = new URL(url);
  const sendBody = method !== "GET";
  if (!proxy || !isSabPaisaHost(u.hostname)) {
    const res = await fetch(url, { method, headers, body: sendBody ? body : undefined, signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, ok: res.ok, text: await res.text() };
  }

  const port = Number(u.port) || 443;
  const socket = await openTunnel(proxy, u.hostname, port, timeoutMs);
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: u.hostname,
      port,
      path: u.pathname + u.search,
      method,
      headers: sendBody ? { ...headers, "Content-Length": Buffer.byteLength(body).toString() } : headers,
      // TLS to SabPaisa itself, inside the tunnel (certificate checked as usual).
      agent: false,
      createConnection: () => tls.connect({ socket, servername: u.hostname }),
      timeout: timeoutMs,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const status = res.statusCode ?? 0;
        resolve({ status, ok: status >= 200 && status < 300, text: Buffer.concat(chunks).toString("utf8") });
      });
      res.on("error", reject);
    });
    req.once("timeout", () => req.destroy(new Error("SabPaisa request timed out")));
    req.once("error", reject);
    if (sendBody) req.end(body); else req.end();
  });
}
