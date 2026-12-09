#!/bin/sh
# Starts the Daily Tasks server.
#
#   ./start.sh          # port from $PORT, or 3000
#   ./start.sh 8080     # port 8080
set -eu

cd "$(dirname "$0")"

PORT="${1:-${PORT:-3000}}"
case "$PORT" in
  '' | *[!0-9]*)
    echo "Invalid port: $PORT" >&2
    exit 1
    ;;
esac
export PORT

# Optional settings (see README):
# export HOST=0.0.0.0
# export DATA_DIR=/var/lib/daily-tasks
# export VAPID_SUBJECT=mailto:you@example.com
# export TRUST_PROXY=1

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 20 or newer is required: https://nodejs.org" >&2
  exit 1
fi
if [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  echo "Node.js 20 or newer is required (found $(node --version))" >&2
  exit 1
fi

exec node server.js
