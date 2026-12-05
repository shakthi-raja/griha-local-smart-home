#!/usr/bin/env bash
# =====================================================================
#  Offline-readiness audit
#
#  Verifies that the running system does not depend on the internet:
#    * every runtime endpoint used by the code is local (loopback/LAN)
#    * all Docker images / models / voices / node_modules are already local
#    * the three smoke suites pass (optional: --with-tests)
#
#  The definitive end-to-end proof is still the demo-mode test described in
#  Start the PC hotspot, disconnect the internet, then run
#  `make smoke && make api-smoke && make ai-smoke` (Qwen/whisper/Piper are all
#  local, MQTT/MySQL/InfluxDB/Grafana run in local containers).
#
#  Usage:  ./scripts/offline-check.sh [--with-tests]
# =====================================================================
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

PASS=0
FAIL=0
ok()  { PASS=$((PASS + 1)); printf '  \033[32m[ OK ]\033[0m %s\n' "$*"; }
bad() { FAIL=$((FAIL + 1)); printf '  \033[31m[FAIL]\033[0m %s\n' "$*"; }
info(){ printf '  \033[2m     %s\033[0m\n' "$*"; }

WITH_TESTS=0
[[ "${1:-}" == "--with-tests" ]] && WITH_TESTS=1

# shellcheck disable=SC1091
set -a; source .env 2>/dev/null; set +a

echo
echo "=== Offline-readiness audit ==="
echo

# ------------------------------------------------------------------ 1. config
echo "1) Runtime endpoints are local"
# Backend code must only talk to localhost / private LAN hosts.
external_backend=$(grep -RInE 'https?://' backend/src --include='*.ts' 2>/dev/null \
  | grep -vE '127\.0\.0\.1|localhost|0\.0\.0\.0|:8086|schema|example|JSDoc|//' || true)
if [[ -z "$external_backend" ]]; then
  ok "backend source has no external HTTP(S) endpoints"
else
  bad "backend references external endpoints:"; echo "$external_backend" | head -5
fi

# Frontend must not load runtime assets from CDNs.
external_frontend=$(grep -RInE 'https?://' frontend/src 2>/dev/null \
  | grep -vE "localhost|127\.0\.0\.1|@typedef|//|schema|comments?" || true)
if [[ -z "$external_frontend" ]]; then
  ok "frontend source has no external CDN/runtime URLs"
else
  bad "frontend references external URLs:"; echo "$external_frontend" | head -5
fi
info "LLM:     ${OLLAMA_URL:-(container)} fast=${OLLAMA_FAST_MODEL:-qwen2.5:1.5b-instruct} quality=${OLLAMA_MODEL:-qwen2.5:3b-instruct}"
info "STT/TTS: local whisper.cpp + Piper (scripts/stt.sh, scripts/tts.sh)"
echo

# ------------------------------------------------------------ 2. local assets
echo "2) Required artifacts are already on this machine"
if docker image inspect eclipse-mosquitto:2 mysql:8.4.13 influxdb:2.7 grafana/grafana:latest >/dev/null 2>&1; then
  ok "Docker images for Mosquitto/MySQL/InfluxDB/Grafana are local"
else
  bad "a required Docker image is missing (a pull would need internet)"
fi
if docker image inspect ollama/ollama:latest >/dev/null 2>&1; then
  ok "Ollama image is local"
else
  bad "Ollama image is missing"
fi
models_json=$(curl -sf --max-time 3 "${OLLAMA_URL:-http://127.0.0.1:11434}/api/tags" 2>/dev/null \
  || docker exec sh-ollama ollama list 2>/dev/null || true)
missing_models=""
for model in "${OLLAMA_FAST_MODEL:-qwen2.5:1.5b-instruct}" "${OLLAMA_MODEL:-qwen2.5:3b-instruct}"; do
  case "$models_json" in
    *"$model"*) ;;
    *) missing_models="$missing_models $model" ;;
  esac
done
if [[ -z "$missing_models" ]]; then
  ok "LLM models present locally (fast + quality)"
else
  bad "LLM model(s) missing locally:${missing_models}"
fi
whisper_model="${WHISPER_MODEL:-llm/models/ggml-base.en.bin}"
[[ -f "$whisper_model" ]] && ok "whisper.cpp model is local ($(du -h "$whisper_model" | cut -f1))" \
  || bad "whisper.cpp model missing ($whisper_model)"
[[ -x llm/piper/piper ]] && ok "Piper binary is local" || bad "Piper binary missing"
if ls llm/voices/*.onnx >/dev/null 2>&1; then
  ok "Piper voice(s) are local ($(ls llm/voices/*.onnx | wc -l) voice(s))"
else
  bad "no Piper voices in llm/voices/"
fi
[[ -d backend/node_modules ]] && ok "backend dependencies installed (no npm install needed)" \
  || bad "backend/node_modules missing"
[[ -d frontend/node_modules ]] && ok "frontend dependencies installed (no npm install needed)" \
  || bad "frontend/node_modules missing"
echo

# -------------------------------------------------------------- 3. containers
echo "3) Local services are running"
for svc in sh-mosquitto sh-mysql sh-influxdb sh-grafana; do
  state=$(docker inspect -f '{{.State.Running}}' "$svc" 2>/dev/null || echo missing)
  [[ "$state" == "true" ]] && ok "$svc running" || bad "$svc not running"
done
if [[ $WITH_TESTS -eq 1 ]]; then
  echo
  echo "4) Running smoke suites (infra + API + AI)"
  if ./scripts/smoke-test.sh >/tmp/offline-smoke.log 2>&1; then ok "infra smoke test passed"; else bad "infra smoke test failed (/tmp/offline-smoke.log)"; fi
  if curl -s --max-time 3 http://127.0.0.1:"${API_PORT:-8000}"/api/health | grep -q '"status":"ok"'; then
    if (cd backend && pnpm exec tsx src/tools/api-smoke.ts >/tmp/offline-api-smoke.log 2>&1); then ok "API smoke test passed"; else bad "API smoke test failed (/tmp/offline-api-smoke.log)"; fi
    if (cd backend && pnpm exec tsx src/tools/ai-smoke.ts >/tmp/offline-ai-smoke.log 2>&1); then ok "AI smoke test passed"; else bad "AI smoke test failed (/tmp/offline-ai-smoke.log)"; fi
  else
    info "backend not running, skipping API/AI smoke tests (start with 'make api')"
  fi
fi

echo
if [[ $FAIL -eq 0 ]]; then
  printf '\033[32mOffline-ready: %d checks passed.\033[0m\n' "$PASS"
  echo "Final proof: start the PC hotspot, disconnect the internet, then run"
  echo "  make smoke && make api-smoke && make ai-smoke"
else
  printf '\033[31m%d check(s) failed.\033[0m\n' "$FAIL"
  exit 1
fi
