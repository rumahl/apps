#!/usr/bin/env bash
# Install the home-server update bot in dispatch mode.
#
# Run as root on the server:
#   RUMAHL_DISPATCH_TOKEN=github_pat_... ./bootstrap.sh
#
# The token needs Contents: write on rumahl/apps. It never signs packages;
# signing stays in GitHub Actions.
set -euo pipefail

REPO="${RUMAHL_APPS_REPO:-https://github.com/rumahl/apps.git}"
DIR="${RUMAHL_APPS_DIR:-/srv/rumahl/apps}"
ACCOUNT="${RUMAHL_USER:-rumahl}"
TOKEN="${RUMAHL_DISPATCH_TOKEN:-}"
ENV_FILE=/etc/rumahl/apps-dispatch.env

if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root (sudo)." >&2
  exit 1
fi
for command in git tar systemctl; do
  command -v "$command" >/dev/null || { echo "Missing $command." >&2; exit 1; }
done
if ! command -v node >/dev/null; then
  echo "Node.js 22.14 or newer is required. Install it, then rerun." >&2
  exit 1
fi
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 14)) process.exit(1)' \
  || { echo "Node.js $(node --version) is too old; 22.14 or newer is required." >&2; exit 1; }

if ! id "$ACCOUNT" >/dev/null 2>&1; then
  useradd --system --create-home --shell /bin/bash "$ACCOUNT"
fi

if [ ! -d "$DIR/.git" ]; then
  mkdir -p "$(dirname "$DIR")"
  git clone "$REPO" "$DIR"
fi
git -C "$DIR" pull --ff-only
chown -R "$ACCOUNT:$ACCOUNT" "$DIR"

install -d -m 0700 /etc/rumahl
if [ ! -f "$ENV_FILE" ]; then
  if [ -z "$TOKEN" ]; then
    read -rsp "GitHub token (Contents: write on rumahl/apps): " TOKEN
    echo
  fi
  if [ -z "$TOKEN" ]; then
    echo "A dispatch token is required." >&2
    exit 1
  fi
  umask 077
  cat > "$ENV_FILE" <<EOF
RUMAHL_DISPATCH_TOKEN=$TOKEN
RUMAHL_DISPATCH_REPOSITORY=rumahl/apps
RUMAHL_OS_FEATURES=container,container-services
RUMAHL_REQUIRED_PLATFORMS=linux/amd64,linux/arm64
EOF
  chmod 0600 "$ENV_FILE"
fi

install -m 0644 "$DIR/deploy/home-server/rumahl-apps-dispatch.service" /etc/systemd/system/
install -m 0644 "$DIR/deploy/home-server/rumahl-apps-dispatch.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now rumahl-apps-dispatch.timer

echo
echo "Installed. The timer runs daily."
echo "Test now:"
echo "  sudo systemctl start rumahl-apps-dispatch.service"
echo "  journalctl -u rumahl-apps-dispatch.service -f"
echo
echo "Check-only run:"
echo "  sudo -u $ACCOUNT env \$(grep -v '^#' $ENV_FILE | xargs) node $DIR/scripts/auto-update.mjs --check"
