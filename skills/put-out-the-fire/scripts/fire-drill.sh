#!/usr/bin/env bash
# Rehearses the put-out-the-fire skill against a running ToggleShield app (npm run dev).
set -euo pipefail

APP_URL="${APP_URL:-http://localhost:4321}"
FLAG_NAME="${FLAGSMITH_FEATURE_NAME:-v2_checkout}"
ENVIRONMENT="${FLAGSMITH_ENVIRONMENT:-${FLAGSMITH_ENV_KEY:-}}"

# Owner key lets the drill switch the real flag; without it the app uses its sandbox copy.
CURL_ARGS=(-s -H "Content-Type: application/json")
if [ -n "${TOGGLESHIELD_OWNER_KEY:-}" ]; then
  CURL_ARGS+=(-H "x-toggleshield-owner: ${TOGGLESHIELD_OWNER_KEY}")
fi

pretty() {
  if command -v jq > /dev/null 2>&1; then jq "${1:-.}"; else cat; echo; fi
}

now_ms() {
  python3 -c 'import time; print(int(time.time()*1000))' 2> /dev/null \
    || node -e 'console.log(Date.now())' 2> /dev/null \
    || echo "$(date +%s)000"
}

if ! curl -s -o /dev/null "$APP_URL/api/status"; then
  echo "ToggleShield is not reachable at $APP_URL. Start it with 'npm run dev' or set APP_URL." >&2
  exit 1
fi

echo "🔥 [ToggleShield Fire-Drill] Simulating automated anomaly detection..."

echo "📍 Step 1: Checking current flag status for '$FLAG_NAME'..."
if command -v flagsmith > /dev/null 2>&1 && [ -n "$ENVIRONMENT" ]; then
  flagsmith flag get "$FLAG_NAME" -e "$ENVIRONMENT" --no-input --jq '{feature, enabled}'
else
  curl "${CURL_ARGS[@]}" "$APP_URL/api/status" | pretty '{feature: .feature, enabled: .enabled, mode: .mode}'
fi

echo "🚨 Step 2: Anomaly detected! Tripping emergency Flagsmith kill-switch..."
START=$(now_ms)
curl "${CURL_ARGS[@]}" -X POST "$APP_URL/api/killswitch" -d '{}' | pretty '{action, feature, mode, newState, mitigationTimeMs}'
END=$(now_ms)
DIFF=$((END - START))

echo "✅ Step 3: Circuit breaker tripped in ${DIFF}ms (round trip through the app)."
echo "🛡️ Step 4: Probing fallback path..."
curl "${CURL_ARGS[@]}" "$APP_URL/api/status" | pretty '{activePath: .activePath, enabled: .enabled, tripped: .breaker.tripped}'
CODE=$(curl "${CURL_ARGS[@]}" -o /dev/null -w '%{http_code}' -X POST "$APP_URL/api/checkout" -d '{}')
echo "   Test checkout returned HTTP $CODE"

echo "🎉 Fire put out. Restore only after a human fixes the cause: POST $APP_URL/api/restore"
