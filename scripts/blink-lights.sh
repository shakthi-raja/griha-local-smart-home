#!/usr/bin/env bash
# =====================================================================
#  Demo effect: blink all lights (ON/OFF cycles)
#
#  Usage:  ./scripts/blink-lights.sh [cycles] [on_ms] [off_ms]
#  Examples:
#    ./scripts/blink-lights.sh                 # 3 cycles, 1 s on / 1 s off
#    ./scripts/blink-lights.sh 5 1000 1000     # "for 5 seconds" version
#    make blink CYCLES=2 ON_MS=700 OFF_MS=700
#
#  Sends normal all-lights commands through the backend (so each switch is
#  validated, acked by the real control board and recorded in the action log),
#  then turns the lights off and clears the manual overrides.
# =====================================================================
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# shellcheck disable=SC1091
set -a; source .env; set +a

CYCLES="${1:-3}"
ON_MS="${2:-1000}"
OFF_MS="${3:-1000}"
API="http://127.0.0.1:${API_PORT:-8000}"

sleep_ms() {
  sleep "$(awk -v ms="$1" 'BEGIN { printf "%.3f", ms / 1000 }')"
}

send_state() {
  local state="$1"
  curl -s -o /dev/null -w '%{http_code}' -X POST "$API/api/devices/all_lights/commands" \
    -H 'content-type: application/json' -d "{\"state\":\"${state}\"}" || echo "000"
}

cleanup() {
  send_state OFF >/dev/null 2>&1 || true
  curl -s -o /dev/null -X DELETE "$API/api/system/overrides" || true
  echo "done - lights OFF, manual overrides cleared"
}
trap cleanup EXIT INT TERM

curl -s --max-time 3 "$API/api/health" | grep -q '"status":"ok"' || {
  echo "ERROR: backend is not running at $API (start it with 'make api')"
  exit 1
}

echo "Blinking all lights: ${CYCLES} cycle(s), ${ON_MS} ms on / ${OFF_MS} ms off"
for ((i = 1; i <= CYCLES; i++)); do
  code=$(send_state ON)
  echo "  cycle ${i}: ON  (HTTP ${code})"
  sleep_ms "$ON_MS"
  code=$(send_state OFF)
  echo "  cycle ${i}: OFF (HTTP ${code})"
  sleep_ms "$OFF_MS"
done
