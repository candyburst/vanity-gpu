#!/usr/bin/env bash
# Launches the vanity-gpu local server + opens the browser.
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -d node_modules ]; then
  echo "installing dependencies..."
  npm install --silent
fi

PORT="${PORT:-5777}"
URL="http://127.0.0.1:${PORT}"

# Start server, capture pid, open browser, wait.
PORT="$PORT" node server.js &
PID=$!
trap 'kill "$PID" 2>/dev/null || true' INT TERM EXIT

sleep 1
( xdg-open "$URL" 2>/dev/null || open "$URL" 2>/dev/null || true ) >/dev/null 2>&1 || true
echo
echo "vanity-gpu running at $URL"
echo "Ctrl+C to stop."
wait "$PID"
