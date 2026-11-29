#!/usr/bin/env bash
# =====================================================================
#  Demo effect: blink all lights (ON/OFF cycles)
#
#  Usage:  ./scripts/blink-lights.sh [cycles] [on_ms] [off_ms]
#  Examples:
#    ./scripts/blink-lights.sh                 # 3 cycles, 1 s on / 1 s off
#    ./scripts/blink-lights.sh 2 1000 1000     # ~4 s
#    make blink CYCLES=3 ON_MS=1000 OFF_MS=1000
#
#  Uses the backend timed-effect service: each switch is a normal validated
#  command (acked by the real control board, recorded in the action log), the
#  previous light states are restored afterwards and manual overrides cleared.
# =====================================================================
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# shellcheck disable=SC1091
set -a; source .env; set +a

CYCLES="${1:-3}"
ON_MS="${2:-1000}"
OFF_MS="${3:-1000}"
API="http://127.0.0.1:${API_PORT:-8000}"

curl -s --max-time 3 "$API/api/health" | grep -q '"status":"ok"' || {
  echo "ERROR: backend is not running at $API (start it with 'make api')"
  exit 1
}

effect=$(curl -s -X POST "$API/api/effects/blink" -H 'content-type: application/json' \
  -d "{\"device\":\"all_lights\",\"cycles\":${CYCLES},\"on_ms\":${ON_MS},\"off_ms\":${OFF_MS},\"restore\":true}")

effect_id=$(printf '%s' "$effect" | sed -n 's/.*"effect_id":\([0-9]*\).*/\1/p')
[[ -n "$effect_id" ]] || { echo "ERROR: could not start effect: $effect"; exit 1; }

echo "Blinking all lights: ${CYCLES} cycle(s), ${ON_MS} ms on / ${OFF_MS} ms off (effect #${effect_id})"
for _ in $(seq 1 200); do
  status=$(curl -s "$API/api/effects/${effect_id}" | sed -n 's/.*"status":"\([a-z]*\)".*/\1/p')
  case "$status" in
    completed|cancelled|failed)
      echo "effect ${status}"
      [[ "$status" == "completed" ]] || exit 1
      exit 0
      ;;
  esac
  sleep 0.2
done
echo "ERROR: effect did not finish in time"
exit 1
