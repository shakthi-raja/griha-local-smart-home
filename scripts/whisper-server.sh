#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Optional persistent whisper.cpp HTTP server (not used by the backend).
#
# Usage: scripts/whisper-server.sh [port]
#
# Runs whisper-server in the foreground with the same model/threads/decoder
# settings as scripts/stt.sh, so consecutive requests skip model load and
# process start (~50-90 ms saved per request, ~190 MB RSS while running).
# Stop with Ctrl-C. Send audio with:
#
#   curl -s -F file=@clip.wav http://127.0.0.1:8080/inference
#
# Env overrides: WHISPER_MODEL, WHISPER_THREADS, WHISPER_PROMPT,
#                WHISPER_AUDIO_CTX, WHISPER_BEAM, WHISPER_SERVER_PORT.
# The backend keeps calling scripts/stt.sh; wire this server in only when
# sub-500 ms speech-to-text becomes a requirement.
# ---------------------------------------------------------------------------
set -euo pipefail

script_path="$(readlink -f "${BASH_SOURCE[0]}")"
script_dir="$(cd "$(dirname "$script_path")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"

server_bin="$repo_root/llm/whisper.cpp/build/bin/whisper-server"
tiny_model="$repo_root/llm/models/ggml-tiny.en.bin"
base_model="$repo_root/llm/models/ggml-base.en.bin"

if [[ -n "${WHISPER_MODEL:-}" ]]; then
  model="$WHISPER_MODEL"
elif [[ -e "$tiny_model" ]]; then
  model="$tiny_model"
else
  model="$base_model"
fi

if [[ ! -e "$server_bin" || ! -e "$model" ]]; then
  echo "error: missing $server_bin or $model" >&2
  echo "error: whisper.cpp/Piper files missing under llm/ (one-time offline setup needed)" >&2
  exit 1
fi

_nproc="$(nproc 2>/dev/null || echo 4)"
if [[ -z "${WHISPER_THREADS:-}" ]]; then
  if (( _nproc > 3 )); then threads=3; else threads=$_nproc; fi
else
  threads="$WHISPER_THREADS"
fi
beam="${WHISPER_BEAM:-1}"
audio_ctx="${WHISPER_AUDIO_CTX:-768}"
port="${1:-${WHISPER_SERVER_PORT:-8080}}"
# Reuse the stt.sh prompt so the HTTP server biases the same vocabulary.
initial_prompt="${WHISPER_PROMPT:-$(sed -n 's/^initial_prompt="\${WHISPER_PROMPT-\(.*\)}"$/\1/p' "$script_dir/stt.sh")}"
if [[ -z "$initial_prompt" ]]; then
  echo "error: could not read the default prompt from scripts/stt.sh" >&2
  exit 1
fi

server_args=(
  --model "$model"
  --threads "$threads"
  --language en
  --beam-size "$beam"
  --no-timestamps
  --host 127.0.0.1
  --port "$port"
  --prompt "$initial_prompt"
)
if [[ "$audio_ctx" != "0" ]]; then
  server_args+=(--audio-ctx "$audio_ctx")
fi

echo "whisper-server: $(basename "$model"), ${threads} threads, beam ${beam}, audio_ctx ${audio_ctx}, http://127.0.0.1:${port}/inference" >&2
exec "$server_bin" "${server_args[@]}"
