#!/usr/bin/env bash
# Rehearses the put-out-the-fire skill against a running ToggleShield app.
# Usage: bash fire-drill.sh [app-url]   (default http://localhost:4321)
# Set TOGGLESHIELD_OWNER_KEY to switch the real Flagsmith flag; without it the app uses a sandbox copy.
set -euo pipefail

APP_URL="${1:-${APP_URL:-http://localhost:4321}}"
APP_URL="${APP_URL%/}"

CURL_ARGS=(-s -H "Content-Type: application/json")
if [ -n "${TOGGLESHIELD_OWNER_KEY:-}" ]; then
  CURL_ARGS+=(-H "x-toggleshield-owner: ${TOGGLESHIELD_OWNER_KEY}")
fi

# Reads one field from a JSON string: field "$json" 'breaker.tripped'
field() {
  node -e 'const o=JSON.parse(process.argv[1]);let v=o;for(const k of process.argv[2].split("."))v=v==null?v:v[k];console.log(v)' "$1" "$2"
}

now_ms() { node -e 'console.log(Date.now())'; }

if ! command -v node > /dev/null 2>&1; then
  echo "This drill needs Node.js (it reads the app's JSON replies)." >&2
  exit 1
fi
if ! STATUS=$(curl "${CURL_ARGS[@]}" -f "$APP_URL/api/status"); then
  echo "ToggleShield is not reachable at $APP_URL. Start it with 'npm run dev' or pass the URL." >&2
  exit 1
fi

FLAG=$(field "$STATUS" feature)
MODE=$(field "$STATUS" mode)
OWNER=$(field "$STATUS" owner)

echo
echo "  ToggleShield fire drill"
echo "  App:  $APP_URL"
if [ "$MODE" = "live" ]; then
  echo "  Mode: LIVE (switches the real Flagsmith flag)"
else
  echo "  Mode: sandbox (a practice copy of the flag; set TOGGLESHIELD_OWNER_KEY for the real one)"
  [ "$OWNER" = "rejected" ] && echo "  Note: the owner key was rejected."
fi
echo

if [ "$(field "$STATUS" enabled)" = "true" ]; then
  echo "  1. Check the flag     $FLAG is ON, users get $(field "$STATUS" activePath)"
else
  echo "  1. Check the flag     $FLAG is already OFF, the fire is already out. Nothing to do."
  exit 0
fi

echo "  2. Errors spike       turning $FLAG off..."
START=$(now_ms)
KILL=$(curl "${CURL_ARGS[@]}" -X POST "$APP_URL/api/killswitch" -d '{}')
END=$(now_ms)
if [ "$(field "$KILL" success)" != "true" ]; then
  echo "     Could not switch the flag off: $(field "$KILL" error)" >&2
  exit 1
fi
echo "     Done. Switched off in $(field "$KILL" mitigationTimeMs) ms ($((END - START)) ms round trip)."

AFTER=$(curl "${CURL_ARGS[@]}" "$APP_URL/api/status")
echo "  3. Check again        $FLAG is $( [ "$(field "$AFTER" enabled)" = "true" ] && echo ON || echo OFF ), users get $(field "$AFTER" activePath)"

CODE=$(curl "${CURL_ARGS[@]}" -o /dev/null -w '%{http_code}' -X POST "$APP_URL/api/checkout" -d '{}')
if [ "$CODE" = "200" ]; then
  echo "  4. Test a checkout    HTTP $CODE, it works on the old code"
else
  echo "  4. Test a checkout    HTTP $CODE, still failing. Escalate to a human."
  exit 1
fi

echo
echo "  Fire is out. Only a person turns $FLAG back on, after fixing the bug:"
echo "  click Restore on $APP_URL/app"
echo
