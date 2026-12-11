#!/usr/bin/env bash
# Installs or updates my-service + mstack auth + Caddy on one Ubuntu 22.04 x86_64 server, as systemd units.
# Low-RAM alternative to mstack's Uncloud/Docker deploy. Run as root:
#   sudo bash install.sh <mcp-host> <auth-host>
# e.g. sudo bash install.sh brooks-mcp.duckdns.org brooks-auth.duckdns.org
# Set GITHUB_TOKEN if the repo is private. Safe to re-run: keeps data and the auth secret.
set -euo pipefail

MCP_HOST="${1:?usage: install.sh <mcp-host> <auth-host>}"
AUTH_HOST="${2:?usage: install.sh <mcp-host> <auth-host>}"
REPO="Dessolate/my-service"
NODE_VERSION="v26.15.0"
BASE="https://github.com/$REPO/releases/download/latest"

[ "$(id -u)" = 0 ] || { echo "Run as root (sudo)." >&2; exit 1; }
[ "$(uname -m)" = x86_64 ] || { echo "Expected x86_64, got $(uname -m)." >&2; exit 1; }

echo "== Checking ports 80/443 and 3080/3081 are free (or already ours)"
for p in 80 443 3080 3081; do
  owner=$(ss -ltnpH "sport = :$p" | grep -oP 'users:\(\("\K[^"]+' | head -1 || true)
  case "$owner" in ""|caddy|my-service|node) ;; *) echo "Port $p is used by $owner. Stopping." >&2; exit 1;; esac
done

fetch() {
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    id=$(curl -fsSL -H "Authorization: Bearer $GITHUB_TOKEN" "https://api.github.com/repos/$REPO/releases/tags/latest" \
      | python3 -c "import json,sys; print(next(a['id'] for a in json.load(sys.stdin)['assets'] if a['name']=='$1'))")
    curl -fsSL -H "Authorization: Bearer $GITHUB_TOKEN" -H "Accept: application/octet-stream" \
      "https://api.github.com/repos/$REPO/releases/assets/$id" -o "$2"
  else
    curl -fsSL "$BASE/$1" -o "$2"
  fi
}

echo "== Users and folders"
id mstack >/dev/null 2>&1 || useradd --system --home /var/lib/mstack --shell /usr/sbin/nologin mstack
install -d -o mstack -g mstack /var/lib/my-service /var/lib/mstack-auth

echo "== Node $NODE_VERSION (for the auth service only, in /opt/node26)"
if [ "$(/opt/node26/bin/node --version 2>/dev/null)" != "$NODE_VERSION" ]; then
  tmp=$(mktemp -d)
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-x64.tar.xz" -o "$tmp/node.tar.xz"
  rm -rf /opt/node26 && mkdir -p /opt/node26
  tar -xJf "$tmp/node.tar.xz" -C /opt/node26 --strip-components=1
  rm -rf "$tmp"
fi

echo "== Downloading release bundles"
tmp=$(mktemp -d)
fetch my-service-linux-amd64.tar.gz "$tmp/ms.tgz"
fetch mstack-auth.tar.gz "$tmp/auth.tgz"
rm -rf /opt/my-service.new /opt/mstack-auth.new
mkdir -p /opt/my-service.new /opt/mstack-auth.new
tar -xzf "$tmp/ms.tgz" -C /opt/my-service.new --strip-components=1
tar -xzf "$tmp/auth.tgz" -C /opt/mstack-auth.new --strip-components=1
rm -rf "$tmp"

echo "== Config"
if [ ! -f /etc/mstack-auth.env ]; then
  umask 077
  echo "BETTER_AUTH_SECRET=$(head -c 32 /dev/urandom | base64 | tr -d '\n')" > /etc/mstack-auth.env
fi

cat > /etc/systemd/system/mstack-auth.service <<UNIT
[Unit]
Description=mstack auth (Better Auth) for my-service
After=network-online.target

[Service]
User=mstack
WorkingDirectory=/opt/mstack-auth
EnvironmentFile=/etc/mstack-auth.env
Environment=PORT=3081
Environment=AUTH_URL=https://$AUTH_HOST
Environment=AUTH_BRAND=my-service
Environment=AUTH_DB_PATH=/var/lib/mstack-auth/auth.db
Environment=AUTH_WEB_DIR=/opt/mstack-auth/web
Environment=MCP_RESOURCES=https://$MCP_HOST/mcp
Environment=NODE_OPTIONS=--max-old-space-size=96
ExecStart=/opt/node26/bin/node server.mjs
Restart=on-failure
MemoryMax=160M

[Install]
WantedBy=multi-user.target
UNIT

cat > /etc/systemd/system/my-service.service <<UNIT
[Unit]
Description=my-service (mstack Rust MCP)
After=network-online.target mstack-auth.service

[Service]
User=mstack
WorkingDirectory=/opt/my-service
Environment=HOST=127.0.0.1
Environment=PORT=3080
Environment=MSTACK_URL=https://$MCP_HOST
Environment=MSTACK_DATA_DIR=/var/lib/my-service
Environment=MSTACK_SKILLS_DIR=/opt/my-service/skills
Environment=MSTACK_WEB_DIR=/opt/my-service/web
Environment="AUTH_ISSUERS=https://$AUTH_HOST/api/auth|http://127.0.0.1:3081/api/auth/jwks"
Environment=RUST_LOG=my_service=info,warn
ExecStart=/opt/my-service/my-service
Restart=on-failure
KillSignal=SIGTERM
MemoryMax=64M

[Install]
WantedBy=multi-user.target
UNIT

echo "== Caddy (HTTPS via Let's Encrypt), official binary from GitHub, checksum-verified"
# An earlier version of this script added Caddy's apt repo, which failed key verification. Remove it so apt stays clean.
rm -f /etc/apt/sources.list.d/caddy-stable.list /usr/share/keyrings/caddy-stable-archive-keyring.gpg
if ! /usr/local/bin/caddy version >/dev/null 2>&1; then
  tmp=$(mktemp -d)
  ver=$(curl -fsSI https://github.com/caddyserver/caddy/releases/latest | grep -i '^location:' | tr -d '\r' | sed 's#.*/tag/v##')
  [ -n "$ver" ] || { echo "Could not find the latest Caddy version." >&2; exit 1; }
  echo "Caddy $ver"
  url="https://github.com/caddyserver/caddy/releases/download/v$ver"
  curl -fsSL "$url/caddy_${ver}_linux_amd64.tar.gz" -o "$tmp/caddy_${ver}_linux_amd64.tar.gz"
  curl -fsSL "$url/caddy_${ver}_checksums.txt" -o "$tmp/checksums.txt"
  (cd "$tmp" && grep " caddy_${ver}_linux_amd64.tar.gz\$" checksums.txt | sha512sum -c -)
  tar -xzf "$tmp/caddy_${ver}_linux_amd64.tar.gz" -C "$tmp" caddy
  install -m 755 "$tmp/caddy" /usr/local/bin/caddy
  rm -rf "$tmp"
fi
id caddy >/dev/null 2>&1 || useradd --system --home /var/lib/caddy --create-home --shell /usr/sbin/nologin caddy
mkdir -p /etc/caddy
cat > /etc/systemd/system/caddy.service <<UNIT
[Unit]
Description=Caddy reverse proxy for my-service
After=network-online.target

[Service]
User=caddy
Group=caddy
ExecStart=/usr/local/bin/caddy run --environ --config /etc/caddy/Caddyfile
ExecReload=/usr/local/bin/caddy reload --config /etc/caddy/Caddyfile --force
AmbientCapabilities=CAP_NET_BIND_SERVICE
Environment=XDG_DATA_HOME=/var/lib/caddy XDG_CONFIG_HOME=/var/lib/caddy
Restart=on-failure
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
UNIT
mkdir -p /etc/systemd/system/caddy.service.d
printf '[Service]\nMemoryMax=96M\n' > /etc/systemd/system/caddy.service.d/memory.conf
cat > /etc/caddy/Caddyfile <<CADDY
$MCP_HOST {
	reverse_proxy 127.0.0.1:3080
}

$AUTH_HOST {
	reverse_proxy 127.0.0.1:3081
}
CADDY

echo "== Swapping in new files and (re)starting"
systemctl stop my-service mstack-auth 2>/dev/null || true
rm -rf /opt/my-service.old /opt/mstack-auth.old
[ -d /opt/my-service ] && mv /opt/my-service /opt/my-service.old
[ -d /opt/mstack-auth ] && mv /opt/mstack-auth /opt/mstack-auth.old
mv /opt/my-service.new /opt/my-service
mv /opt/mstack-auth.new /opt/mstack-auth
systemctl daemon-reload
systemctl enable --now mstack-auth my-service caddy
systemctl restart mstack-auth my-service
systemctl reload caddy || systemctl restart caddy

sleep 3
echo "== Status"
systemctl --no-pager --lines=0 status mstack-auth my-service caddy | grep -E "●|Active|Memory"
curl -fsS http://127.0.0.1:3080/health && echo
free -m
echo "Done. Check https://$MCP_HOST/health in a browser in a minute (certificate issuance)."
echo "Sign-in links appear in: journalctl -u mstack-auth -f | grep magic-link-dev"
