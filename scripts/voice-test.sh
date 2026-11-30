#!/usr/bin/env bash
# =====================================================================
#  Voice pipeline test: TTS -> STT round-trip, directly and through the
#  Next.js proxy (the same path the browser/phone uses).
#
#  Usage: ./scripts/voice-test.sh
#         make voice-test
# =====================================================================
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# shellcheck disable=SC1091
set -a; source .env; set +a
API="http://127.0.0.1:${API_PORT:-8000}"
WEB="http://127.0.0.1:${WEB_PORT:-3000}"
TEXT="Turn on the desk lamp please"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
pairs=0
fails=0
pass() { pairs=$((pairs + 1)); printf '  \033[32m[ OK ]\033[0m %s\n' "$*"; }
fail() { fails=$((fails + 1)); printf '  \033[31m[FAIL]\033[0m %s\n' "$*"; }
now_ms() { date +%s%3N; }

echo
echo "=== Voice pipeline test ==="

curl -s --max-time 5 "$API/api/voice/health" | grep -q '"ok":true' \
  || { echo "voice health not OK: $(curl -s --max-time 5 "$API/api/voice/health")"; exit 1; }
echo "  health: OK"

# 1. TTS
start=$(now_ms)
if ./scripts/tts.sh "$TEXT" "$TMP/speech.wav" >/dev/null 2>&1 && [[ -s "$TMP/speech.wav" ]]; then
  pass "TTS produced $(stat -c%s "$TMP/speech.wav") bytes in $(( $(now_ms) - start )) ms"
else
  fail "TTS failed"
  exit 1
fi

# 2. STT direct (backend)
start=$(now_ms)
result=$(curl -s --max-time 90 -X POST "$API/api/voice/transcribe" -H 'content-type: audio/wav' --data-binary @"$TMP/speech.wav")
ms=$(( $(now_ms) - start ))
text=$(printf '%s' "$result" | sed -n 's/.*"text":"\([^"]*\)".*/\1/p')
if [[ -n "$text" && "$text" != *"error"* ]]; then
  pass "STT direct: ${ms} ms -> \"${text}\""
else
  fail "STT direct failed: $result"
fi

# 3. Browser-style webm through the same-origin Next proxy
if command -v ffmpeg >/dev/null 2>&1; then
  ffmpeg -y -loglevel error -i "$TMP/speech.wav" -c:a libopus -b:a 32k "$TMP/speech.webm"
  if curl -s --max-time 5 "$WEB/api/health" | grep -q '"status":"ok"'; then
    start=$(now_ms)
    result=$(curl -s --max-time 120 -X POST "$WEB/api/voice/transcribe" -H 'content-type: audio/webm' --data-binary @"$TMP/speech.webm")
    ms=$(( $(now_ms) - start ))
    text=$(printf '%s' "$result" | sed -n 's/.*"text":"\([^"]*\)".*/\1/p')
    if [[ -n "$text" && "$text" != *"error"* ]]; then
      pass "STT via Next proxy (webm): ${ms} ms -> \"${text}\""
    else
      fail "STT via Next proxy failed: $result"
    fi
  else
    echo "  (dashboard not running on $WEB — skipped proxy test)"
  fi
fi

# 4. TTS through the proxy (what “Speak replies” uses)
if curl -s --max-time 5 "$WEB/api/health" | grep -q '"status":"ok"'; then
  code=$(curl -s -o "$TMP/proxy.wav" -w '%{http_code}' --max-time 60 \
    -X POST "$WEB/api/voice/speak" -H 'content-type: application/json' \
    -d '{"text":"Testing the local voice pipeline."}')
  if [[ "$code" == "200" && -s "$TMP/proxy.wav" ]]; then
    pass "TTS via Next proxy: $(stat -c%s "$TMP/proxy.wav") bytes"
  else
    fail "TTS via Next proxy returned HTTP $code"
  fi
fi

echo
if [[ $fails -eq 0 ]]; then
  printf '\033[32mVoice pipeline OK (%d checks).\033[0m\n' "$pairs"
else
  printf '\033[31m%d failure(s).\033[0m See the backend logs for the STT/TTS error detail.\n' "$fails"
  exit 1
fi
