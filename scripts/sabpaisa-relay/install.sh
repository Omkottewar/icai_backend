#!/bin/bash
# Installs the SabPaisa forwarder on the Mumbai relay (Lightsail).
# Safe to run again: keeps the existing token and certificate.
set -e
IP="${1:-15.206.13.246}"
PORT=8443
DIR=/etc/sabpaisa-forwarder
APP=/opt/sabpaisa-forwarder
[ "$(id -u)" = 0 ] || { echo "Run with sudo"; exit 1; }
command -v curl >/dev/null && command -v openssl >/dev/null || apt-get install -y curl openssl >/dev/null
command -v node >/dev/null || { apt-get update -y >/dev/null; apt-get install -y nodejs >/dev/null; }
echo "node $(node -v), $(curl --version | head -1 | cut -d' ' -f1-2)"
id spfwd >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin spfwd
mkdir -p "$DIR" "$APP"
[ -s "$DIR/token" ] || openssl rand -hex 32 > "$DIR/token"
if [ ! -s "$DIR/cert.pem" ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=$IP" \
    -addext "subjectAltName=IP:$IP" -keyout "$DIR/key.pem" -out "$DIR/cert.pem" 2>/dev/null
fi
chown -R spfwd:spfwd "$DIR"; chmod 700 "$DIR"; chmod 600 "$DIR"/*
cat > "$APP/forwarder.mjs" <<'JS'
// SabPaisa forwarder — runs on our Mumbai relay (AWS Lightsail, fixed IP).
//
// SabPaisa's Cloudflare blocks the API calls our Fly server makes (Node 22),
// even through the relay tunnel, but lets curl through. So instead of only
// tunnelling, the relay makes the call itself with curl and hands back the
// answer.
//
//   Fly server --HTTPS (our own certificate, pinned) + token--> this service
//   this service --curl, from the relay's fixed IP--> *.sabpaisa.in
//
// Safety:
//   - HTTPS only, with a self-signed certificate the Fly server pins.
//   - Every request needs the shared token (X-Relay-Token).
//   - Only https://sabpaisa.in / *.sabpaisa.in URLs, GET or POST, ≤ 1 MB.
//   - Nothing is logged except method, host, path and status (no keys, no bodies).
//
// No npm packages. Needs node (18+) and curl. Installed by install.sh.

import https from "node:https";
import { spawn } from "node:child_process";
import fs from "node:fs";
import crypto from "node:crypto";

const DIR = process.env.FWD_DIR || "/etc/sabpaisa-forwarder";
const PORT = Number(process.env.FWD_PORT || 8443);
const TOKEN = fs.readFileSync(`${DIR}/token`, "utf8").trim();
const ALLOWED = (host) => host === "sabpaisa.in" || host.endsWith(".sabpaisa.in");
const SKIP_HEADERS = new Set(["host", "content-length", "connection", "transfer-encoding", "expect"]);
const MARK = "\n__SP_STATUS__";

function send(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

function tokenOk(given) {
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function runCurl(method, url, headers, body) {
  return new Promise((resolve) => {
    const args = ["-sS", "--proto", "=https", "--max-time", "25", "-X", method, "-w", `${MARK}%{http_code}`];
    for (const [k, v] of Object.entries(headers || {})) {
      if (SKIP_HEADERS.has(String(k).toLowerCase())) continue;
      if (/[\r\n]/.test(String(k) + String(v))) continue;
      args.push("-H", `${k}: ${v}`);
    }
    if (method === "POST") args.push("--data-binary", "@-");
    args.push(url);
    const p = spawn("curl", args, { stdio: ["pipe", "pipe", "pipe"] });
    const out = []; const err = [];
    p.stdout.on("data", (c) => out.push(c));
    p.stderr.on("data", (c) => err.push(c));
    p.on("close", () => {
      const text = Buffer.concat(out).toString("utf8");
      const i = text.lastIndexOf(MARK);
      const curlErr = Buffer.concat(err).toString("utf8").trim().slice(0, 300) || "curl failed";
      if (i < 0) return resolve({ status: 0, body: "", error: curlErr });
      const status = Number(text.slice(i + MARK.length)) || 0;
      resolve(status ? { status, body: text.slice(0, i) } : { status: 0, body: "", error: curlErr });
    });
    p.on("error", (e) => resolve({ status: 0, body: "", error: e.message }));
    if (method === "POST") p.stdin.end(body || ""); else p.stdin.end();
  });
}

const server = https.createServer({
  key: fs.readFileSync(`${DIR}/key.pem`),
  cert: fs.readFileSync(`${DIR}/cert.pem`),
}, (req, res) => {
  if (req.method !== "POST" || req.url !== "/forward") return send(res, 404, { error: "not_found" });
  if (!tokenOk(req.headers["x-relay-token"])) return send(res, 401, { error: "bad_token" });
  const chunks = []; let size = 0;
  req.on("data", (c) => {
    size += c.length;
    if (size > 1_000_000) { send(res, 413, { error: "too_large" }); req.destroy(); } else chunks.push(c);
  });
  req.on("end", async () => {
    if (res.writableEnded) return;
    let j;
    try { j = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return send(res, 400, { error: "bad_json" }); }
    let u;
    try { u = new URL(String(j.url)); } catch { return send(res, 400, { error: "bad_url" }); }
    if (u.protocol !== "https:" || !ALLOWED(u.hostname)) return send(res, 403, { error: "host_not_allowed" });
    const method = j.method === "GET" ? "GET" : "POST";
    const r = await runCurl(method, u.toString(), j.headers, typeof j.body === "string" ? j.body : "");
    console.log(new Date().toISOString(), method, u.hostname + u.pathname, r.status || r.error);
    send(res, 200, r);
  });
});

server.listen(PORT, "0.0.0.0", () => console.log(`sabpaisa-forwarder listening on ${PORT}`));
JS
cat > /etc/systemd/system/sabpaisa-forwarder.service <<UNIT
[Unit]
Description=SabPaisa forwarder for ICAI Nagpur portal
After=network-online.target

[Service]
User=spfwd
Environment=FWD_DIR=$DIR FWD_PORT=$PORT
ExecStart=$(command -v node) $APP/forwarder.mjs
Restart=always
RestartSec=3
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable sabpaisa-forwarder >/dev/null 2>&1
systemctl restart sabpaisa-forwarder
command -v ufw >/dev/null && ufw status | grep -q "Status: active" && ufw allow $PORT/tcp >/dev/null || true
sleep 2
echo; echo "== Self-test (relay -> SabPaisa through curl) =="
R=$(curl -sk --max-time 30 "https://127.0.0.1:$PORT/forward" -H "X-Relay-Token: $(cat $DIR/token)" \
  -H "Content-Type: application/json" -d '{"method":"GET","url":"https://merchant-api.sabpaisa.in/"}' || true)
ST=$(echo "$R" | grep -o '"status":[0-9]*' | head -1 | cut -d: -f2)
if echo "$R" | grep -qi "Attention Required\|you have been blocked"; then echo "SabPaisa answered $ST - BLOCKED by Cloudflare";
elif [ -n "$ST" ] && [ "$ST" != "0" ]; then echo "SabPaisa answered HTTP $ST - not blocked (OK)";
else echo "Forwarder problem: $(echo "$R" | head -c 300)"; systemctl status sabpaisa-forwarder --no-pager | tail -5; fi
echo; echo "== Run this on your PC (copy the whole line) =="
echo "fly secrets set SABPAISA_FORWARDER_URL=https://$IP:$PORT SABPAISA_FORWARDER_TOKEN=$(cat $DIR/token) SABPAISA_FORWARDER_CERT=$(base64 -w0 $DIR/cert.pem) -a icai"
echo; echo "Also open TCP port $PORT in Lightsail > Networking > IPv4 Firewall."
