#!/usr/bin/env bash
# =====================================================================
#  Engineering quality gate for the local smart-home stack.
#
#  One command that proves the server side is still healthy. It never
#  stops/restarts containers, never reseeds databases and never touches
#  product code: it only runs the existing checks against the currently
#  running stack.
#
#  Usage:
#    ./scripts/verify.sh            # full gate: fast steps + every smoke suite
#    ./scripts/verify.sh --fast     # fast gate: typecheck + unit tests + evals
#    make verify / make verify-fast
#
#  Prerequisites:
#    * Docker stack up           (make up)
#    * backend API answering     (make api, http://127.0.0.1:8000/api/health)
#    * dashboard on :3000 is only required for the voice-test step.
#
#  touch-smoke is deliberately NOT part of the gate: it needs both real
#  ESP32 boards connected. Run it manually when the hardware is available.
# =====================================================================
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# Shell colours (same palette as the other scripts).
C_RESET=$'\033[0m'
C_BOLD=$'\033[1m'
C_DIM=$'\033[2m'
C_CYAN=$'\033[36m'
C_GREEN=$'\033[32m'
C_RED=$'\033[31m'
C_YELLOW=$'\033[33m'

FAST=0
case "${1:-}" in
  --fast | -f) FAST=1 ;;
  --full) FAST=0 ;;
  -h | --help)
    cat <<'EOF'
Engineering quality gate for the local smart-home stack.

Usage:
  ./scripts/verify.sh            full gate: typecheck, unit tests, evals and every
                                 smoke/voice/offline suite (needs the whole stack)
  ./scripts/verify.sh --fast     fast gate: typecheck + unit tests + assistant-eval
                                 + explanation-eval (about a minute)
  make verify / make verify-fast

Prerequisites: Docker stack up (make up) and the backend API on :8000
(make api). The dashboard on :3000 is only required for the voice-test step.
touch-smoke is not part of the gate (it needs the real ESP32 boards).
EOF
    exit 0
    ;;
  "")
    ;;
  *)
    printf 'Unknown option: %s (use --fast, --full or --help)\n' "$1" >&2
    exit 2
    ;;
esac

# shellcheck disable=SC1091
set -a; source .env 2>/dev/null; set +a
API="http://127.0.0.1:${API_PORT:-8000}"
WEB="http://127.0.0.1:${WEB_PORT:-3000}"

LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/smarthome-verify.XXXXXX")" || exit 1

PASS=0
FAIL=0
SKIP=0
TOTAL_START=$(date +%s)
declare -a ROWS=() # "name|status|duration|log"

# Keep the logs when something failed (useful for CI artifacts / debugging),
# remove the scratch directory when everything passed.
cleanup() {
  if [[ $FAIL -gt 0 && ${#ROWS[@]} -gt 0 ]]; then
    printf '  %sFull logs kept in %s%s\n' "$C_DIM" "$LOG_DIR" "$C_RESET"
  else
    rm -rf "$LOG_DIR"
  fi
}
trap cleanup EXIT

section() { printf '\n%s=== %s ===%s\n' "$C_BOLD$C_CYAN" "$*" "$C_RESET"; }
step_line() { printf '  %s▶%s %s\n' "$C_DIM" "$C_RESET" "$*"; }
ok_line() { printf '  %s✔%s %s %s(%ss)%s\n' "$C_GREEN" "$C_RESET" "$1" "$C_DIM" "$2" "$C_RESET"; }
bad_line() { printf '  %s✘%s %s %s(%ss)%s\n' "$C_RED" "$C_RESET" "$1" "$C_DIM" "$2" "$C_RESET"; }
skip_line() { printf '  %s∅%s %s %s(skipped)%s\n' "$C_YELLOW" "$C_RESET" "$1" "$C_DIM" "$C_RESET"; }
info_line() { printf '  %s%s%s\n' "$C_DIM" "$*" "$C_RESET"; }

# run_step <name> <tail-lines-on-success> <command...>
# Runs one check, records PASS/FAIL, keeps full output in $LOG_DIR and on
# success prints the last <tail-lines> lines (used for eval summaries).
run_step() {
  local name="$1"
  local tail_lines="$2"
  shift 2
  local slug log start dur rc
  slug="$(printf '%s' "$name" | tr ' /()' '____')"
  log="$LOG_DIR/${slug}.log"
  step_line "$name"
  start=$(date +%s)
  "$@" >"$log" 2>&1
  rc=$?
  dur=$(( $(date +%s) - start ))
  if [[ $rc -eq 0 ]]; then
    ok_line "$name" "$dur"
    ROWS+=("$name|PASS|${dur}|$log")
    PASS=$((PASS + 1))
    if [[ "$tail_lines" -gt 0 ]]; then
      tail -n "$tail_lines" "$log" | sed -e "s/^/      ${C_DIM}/" -e "s/$/${C_RESET}/"
    fi
  else
    bad_line "$name" "$dur"
    ROWS+=("$name|FAIL|${dur}|$log")
    FAIL=$((FAIL + 1))
    printf '      %s--- last 30 log lines (%s) ---%s\n' "$C_RED" "$log" "$C_RESET"
    tail -n 30 "$log" | sed 's/^/      /'
  fi
  return 0
}

# skip_step <name> <reason>
skip_step() {
  local name="$1" reason="$2"
  step_line "$name"
  skip_line "$name"
  info_line "$reason"
  ROWS+=("$name|SKIP|0|")
  SKIP=$((SKIP + 1))
}

# Preflight: fail fast (with a clear message) when the stack is not up, so the
# gate is not run before the services it measures exist.
preflight() {
  section "Preflight"
  if [[ ! -f .env ]]; then
    bad_line ".env present" 0
    info_line "Run ./scripts/bootstrap.sh first."
    exit 1
  fi
  ok_line ".env present" 0

  local services_ok=1 svc state
  for svc in sh-mosquitto sh-mysql sh-influxdb sh-grafana; do
    state="$(docker inspect -f '{{.State.Running}}' "$svc" 2>/dev/null || echo missing)"
    if [[ "$state" == "true" ]]; then
      ok_line "$svc running" 0
    else
      bad_line "$svc not running" 0
      services_ok=0
    fi
  done

  local api_ok=0
  if curl -fsS --max-time 5 "$API/api/health" 2>/dev/null | grep -q '"status":"ok"'; then
    ok_line "API health 200 ($API)" 0
    api_ok=1
  else
    bad_line "API health ($API/api/health)" 0
  fi

  # The dashboard is only a prerequisite for the voice-test step of the full
  # gate; a missing dashboard does not fail the other steps.
  if curl -fsS --max-time 5 -o /dev/null "$WEB" 2>/dev/null; then
    ok_line "dashboard reachable ($WEB)" 0
  else
    info_line "dashboard not reachable on :3000 - voice-test will be skipped in full mode"
  fi

  if [[ $services_ok -eq 0 || $api_ok -eq 0 ]]; then
    printf '\n%sPrerequisites not met - start the stack with:%s\n' "$C_RED" "$C_RESET"
    echo "  make up && make api   # API in the foreground, or start it however you run it"
    exit 1
  fi
}

# ------------------------------------------------------------------ fast steps
fast_steps() {
  section "Typecheck, unit tests and evaluations"
  run_step "typecheck (pnpm -r typecheck)" 0 pnpm -r typecheck
  run_step "unit tests (fallback parsers)" 8 pnpm --filter @smarthome/api test:unit
  run_step "assistant-eval (golden set)" 8 make assistant-eval
  run_step "explanation-eval (grounding)" 12 make explanation-eval
}

# ------------------------------------------------------------- full-only steps
full_steps() {
  section "Integration smoke suites"
  run_step "smoke (Docker/MQTT/MySQL/InfluxDB/Grafana)" 0 make smoke
  run_step "api-smoke (API + MQTT + automation)" 0 make api-smoke
  run_step "ai-smoke (LLM intents + explain + voice)" 0 make ai-smoke
  run_step "resilience-smoke (failure modes)" 0 make resilience-smoke

  section "Assistant regression + offline audit"
  run_step "assistant-scan (natural-language scan)" 0 make assistant-scan

  # voice-test needs the dashboard on :3000 to exercise the same-origin proxy.
  if curl -fsS --max-time 5 -o /dev/null "$WEB" 2>/dev/null; then
    run_step "voice-test" 0 make voice-test
  else
    skip_step "voice-test" "dashboard not reachable on :3000 - start it with 'make web'"
  fi
  run_step "offline-check (no cloud dependencies)" 0 make offline-check
  info_line "touch-smoke intentionally skipped: it requires the real ESP32 boards."
}

summary() {
  local elapsed total
  elapsed=$(( $(date +%s) - TOTAL_START ))
  total=$((PASS + FAIL + SKIP))
  section "Summary"
  printf '  %-44s %-6s %s\n' "STEP" "RESULT" "TIME"
  printf '  %-44s %-6s %s\n' "--------------------------------------------" "------" "-----"
  local row name status dur colour dur_text
  for row in "${ROWS[@]}"; do
    IFS='|' read -r name status dur _ <<<"$row"
    case "$status" in
      PASS) colour="$C_GREEN"; dur_text="${dur}s" ;;
      SKIP) colour="$C_YELLOW"; dur_text="-" ;;
      *) colour="$C_RED"; dur_text="${dur}s" ;;
    esac
    printf '  %-44s %s%-6s%s %s\n' "$name" "$colour" "$status" "$C_RESET" "$dur_text"
  done
  printf '\n'
  if [[ $FAIL -eq 0 ]]; then
    printf '%s%sEngineering gate passed:%s %d passed, %d skipped, %d total in %ss.\n' \
      "$C_BOLD" "$C_GREEN" "$C_RESET" "$PASS" "$SKIP" "$total" "$elapsed"
  else
    printf '%s%sEngineering gate FAILED:%s %d passed, %d failed, %d skipped in %ss.\n' \
      "$C_BOLD" "$C_RED" "$C_RESET" "$PASS" "$FAIL" "$SKIP" "$elapsed"
  fi
  printf '\n'
}

echo
printf '%s Smart Home — engineering verification (%s mode) %s\n' "$C_BOLD$C_CYAN" \
  "$([[ $FAST -eq 1 ]] && echo fast || echo full)" "$C_RESET"
printf '%s Never stops containers or changes data; it only runs checks.%s\n' "$C_DIM" "$C_RESET"

preflight
fast_steps
if [[ $FAST -eq 1 ]]; then
  info_line "Fast mode: smoke/voice/offline suites skipped (run 'make verify' for the full gate)."
else
  full_steps
fi
summary

[[ $FAIL -eq 0 ]]
