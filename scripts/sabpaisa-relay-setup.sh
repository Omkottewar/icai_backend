#!/usr/bin/env bash
# SabPaisa relay — run ONCE on the AWS Lightsail server in Mumbai (Ubuntu).
#
#   sudo bash sabpaisa-relay-setup.sh
#
# Installs tinyproxy as a password-protected HTTPS tunnel that can reach
# ONLY SabPaisa (*.sabpaisa.in, port 443). Our server's SabPaisa calls go
# through it, so SabPaisa always sees this server's fixed Indian IP.
# Traffic stays encrypted end to end — the relay can't read it.
#
# At the end it prints the SABPAISA_PROXY_URL to set on Fly.
set -euo pipefail

PORT=8888
USER_NAME=relay
PASS="${RELAY_PASSWORD:-$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 28)}"

apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq tinyproxy curl >/dev/null

cat >/etc/tinyproxy/filter <<'EOF'
(^|\.)sabpaisa\.in$
EOF

cat >/etc/tinyproxy/tinyproxy.conf <<EOF
User tinyproxy
Group tinyproxy
Port ${PORT}
Timeout 60
MaxClients 50
LogLevel Notice
Syslog On
DisableViaHeader Yes
# Password needed for every request.
BasicAuth ${USER_NAME} ${PASS}
# Only HTTPS tunnels (CONNECT) to port 443...
ConnectPort 443
# ...and only to SabPaisa's hosts.
Filter "/etc/tinyproxy/filter"
FilterType ere
FilterURLs Off
FilterDefaultDeny Yes
EOF

systemctl enable tinyproxy >/dev/null 2>&1
systemctl restart tinyproxy
sleep 1
systemctl is-active --quiet tinyproxy || { echo "tinyproxy failed to start:"; journalctl -u tinyproxy -n 20 --no-pager; exit 1; }

IP=$(curl -s https://checkip.amazonaws.com || echo "<this-server-ip>")

echo
echo "Relay is running."
echo
echo "1) Test from this server (should print an HTTP status line, not 'Forbidden'/'407'):"
echo "   curl -sI -x http://${USER_NAME}:${PASS}@127.0.0.1:${PORT} https://txnenquiry.sabpaisa.in | head -1"
echo
echo "2) Give SabPaisa this IP to whitelist:  ${IP}"
echo
echo "3) Set this secret on Fly (keep it private):"
echo "   fly secrets set -a icai SABPAISA_PROXY_URL=http://${USER_NAME}:${PASS}@${IP}:${PORT}"
echo
