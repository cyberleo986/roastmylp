#!/bin/bash
# RoastMyLP Keepalive — pure bash, no model call
# Only restarts cloudflared if local server is dead AND tunnel is broken.
# Designed to complete in <15s in the happy path.

set -u

LOG=/root/.openclaw/workspace/revenue/roastmylp/tunnel.log
MEM=/root/.openclaw/workspace/MEMORY.md
WORKDIR=/root/.openclaw/workspace/revenue/roastmylp
TMP=$(mktemp)

log() { echo "$1" | tee -a "$WORKDIR/keepalive.log"; }

# --- 1. Check local server ---
if ! curl -sf -m 3 http://localhost:3000/health >/dev/null 2>&1; then
  log "[$(date -u +%H:%M:%S)] local server DOWN, restarting"
  cd "$WORKDIR" && setsid bash -c 'node server.js > server.log 2>&1' < /dev/null &
  disown
  sleep 3
  if ! curl -sf -m 3 http://localhost:3000/health >/dev/null 2>&1; then
    log "  FAILED to restart local server"
    rm -f "$TMP"
    exit 1
  fi
  log "  local server back UP"
fi

# --- 2. Get active tunnel URL from running cloudflared process ---
ACTIVE_PID=$(ps -eo pid,cmd | grep "cloudflared tunnel" | grep -v grep | head -1 | awk '{print $1}')
if [ -z "$ACTIVE_PID" ]; then
  log "[$(date -u +%H:%M:%S)] no cloudflared running, starting fresh"
  pkill -9 cloudflared 2>/dev/null
  sleep 2
  cd "$WORKDIR"
  : > "$LOG"
  setsid bash -c 'cloudflared tunnel --url http://localhost:3000 --no-autoupdate > tunnel.log 2>&1' < /dev/null &
  disown
  sleep 12
  ACTIVE_URL=$(grep -oE 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' "$LOG" | tail -1)
  if [ -z "$ACTIVE_URL" ]; then
    log "  FAILED to start cloudflared"
    exit 1
  fi
  log "  RESTARTED: $ACTIVE_URL"
  sed -i "s|URL: https://[a-zA-Z0-9.-]*trycloudflare\.com/|URL: $ACTIVE_URL/|" "$MEM" 2>/dev/null
  exit 0
fi

ACTIVE_URL=$(grep -oE 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' "$LOG" | tail -1)
if [ -z "$ACTIVE_URL" ]; then
  log "[$(date -u +%H:%M:%S)] cloudflared running but no URL in log, killing+restarting"
  pkill -9 cloudflared
  sleep 3
  cd "$WORKDIR"
  : > "$LOG"
  setsid bash -c 'cloudflared tunnel --url http://localhost:3000 --no-autoupdate > tunnel.log 2>&1' < /dev/null &
  disown
  sleep 12
  ACTIVE_URL=$(grep -oE 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' "$LOG" | tail -1)
  if [ -z "$ACTIVE_URL" ]; then
    log "  FAILED to restart"
    exit 1
  fi
  log "  RESTARTED: $ACTIVE_URL"
  sed -i "s|URL: https://[a-zA-Z0-9.-]*trycloudflare\.com/|URL: $ACTIVE_URL/|" "$MEM" 2>/dev/null
  exit 0
fi

# --- 3. Test active tunnel ---
if ! curl -sf -m 5 "$ACTIVE_URL/health" >/dev/null 2>&1; then
  log "[$(date -u +%H:%M:%S)] tunnel $ACTIVE_URL DEAD (curl failed), restarting"
  pkill -9 cloudflared
  sleep 3
  cd "$WORKDIR"
  : > "$LOG"
  setsid bash -c 'cloudflared tunnel --url http://localhost:3000 --no-autoupdate > tunnel.log 2>&1' < /dev/null &
  disown
  sleep 12
  ACTIVE_URL=$(grep -oE 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' "$LOG" | tail -1)
  if [ -z "$ACTIVE_URL" ] || ! curl -sf -m 5 "$ACTIVE_URL/health" >/dev/null 2>&1; then
    log "  FAILED after restart"
    exit 1
  fi
  log "  RESTARTED: $ACTIVE_URL"
  sed -i "s|URL: https://[a-zA-Z0-9.-]*trycloudflare\.com/|URL: $ACTIVE_URL/|" "$MEM" 2>/dev/null
  exit 0
fi

# Happy path: silent (no log entry, no Telegram message)
rm -f "$TMP"
exit 0
