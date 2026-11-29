#!/usr/bin/env bash
# =====================================================================
#  Local LLM speed diagnostic
#
#  Shows the machine load, the current CPU governor and how fast the
#  assistant answers (fast-path vs LLM). Use it before a demo.
#
#  Usage:  ./scripts/llm-speed.sh [--with-llm]
#          make llm-speed
# =====================================================================
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# shellcheck disable=SC1091
set -a; source .env; set +a
API="http://127.0.0.1:${API_PORT:-8000}"

WITH_LLM=0
[[ "${1:-}" == "--with-llm" ]] && WITH_LLM=1

threads=$(nproc)
load=$(cut -d' ' -f1-3 /proc/loadavg)
governor=$(cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor 2>/dev/null || echo unknown)

echo "=== Local LLM speed check ==="
echo "  CPU threads : $threads"
echo "  Load average: $load"
echo "  Governor    : $governor"
echo

curl -s --max-time 3 "$API/api/health" | grep -q '"status":"ok"' || {
  echo "ERROR: backend not running at $API (start with 'make api')"
  exit 1
}

measure() {
  local text="$1"
  local start end ms
  start=$(date +%s%3N)
  out=$(curl -s --max-time 180 -X POST "$API/api/assistant/intent" \
    -H 'content-type: application/json' --data-binary "$(printf '{"text":"%s"}' "$text")")
  end=$(date +%s%3N)
  ms=$((end - start))
  echo "$out" | jq -r --arg ms "$ms" '"  \($ms) ms | source=\(.source // "?") | intent=\(.intent // "?") | \(.reply // "")"' 2>/dev/null \
    || echo "  ${ms} ms | (unparseable response)"
}

echo "Fast path (deterministic, no LLM) — voice/dashboard style:"
measure "what is the temperature in my room?"
measure "how humid is the room?"
echo

if [[ $WITH_LLM -eq 1 ]]; then
  echo "LLM path (explanation, 3B model on CPU):"
  measure "why did light1 turn on?"
  echo
fi

echo "Tips if the numbers are slow:"
echo "  1. Close heavy desktop apps (Chrome/Zen tabs, VS Code) — they starve the model of CPU."
echo "     Aim for a load average well below $threads."
echo "  2. Run 'make cpu-performance' (one sudo command) to switch the laptop out of powersave."
echo "  3. Keep 'Speak replies' off while testing text, and wait for the model pre-warm after 'make api'."
echo "  4. Optional faster/smaller model: set OLLAMA_MODEL=qwen2.5:1.5b-instruct in .env and restart"
echo "     the backend (quicker replies, weaker rule parsing) — 'make cpu-performance' helps more."
