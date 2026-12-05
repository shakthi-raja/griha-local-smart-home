#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Offline speech-to-text (whisper.cpp).
#
# Usage: scripts/stt.sh <input-audio-file>
#
# Accepts any audio/video container ffmpeg can decode, converts it to
# 16 kHz mono 16-bit PCM in a temp file and prints the transcript on stdout.
# All diagnostics go to stderr; a non-zero exit means transcription failed.
#
# Env overrides:
#   WHISPER_MODEL      ggml model (default ggml-tiny.en.bin; falls back to
#                      ggml-base.en.bin when tiny.en is not downloaded)
#   WHISPER_THREADS    CPU threads for inference (default 3, or nproc if smaller)
#   WHISPER_PROMPT     initial prompt / vocabulary bias (domain device names)
#   WHISPER_AUDIO_CTX  encoder window in 20 ms frames (default 768 = 15.36 s,
#                      0 = model default 1500 = 30 s). Smaller = faster encoder,
#                      less acoustic context; command clips are 2-6 s.
#   WHISPER_BEAM       beam size (default 1 = greedy decoding; 5 = cli default)
# ---------------------------------------------------------------------------
set -euo pipefail

script_path="$(readlink -f "${BASH_SOURCE[0]}")"
script_dir="$(cd "$(dirname "$script_path")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"

usage() {
  sed -n '2,21p' "$script_path" | sed 's/^# \{0,1\}//' >&2
}

if [[ $# -eq 1 && ( "$1" == "-h" || "$1" == "--help" ) ]]; then
  usage
  exit 0
fi
if [[ $# -ne 1 ]]; then
  echo "error: expected exactly 1 argument (input audio file)" >&2
  usage
  exit 2
fi

input="$1"
if [[ ! -f "$input" ]]; then
  echo "error: input audio file not found: $input" >&2
  exit 1
fi

whisper_bin="$repo_root/llm/whisper.cpp/build/bin/whisper-cli"
tiny_model="$repo_root/llm/models/ggml-tiny.en.bin"
base_model="$repo_root/llm/models/ggml-base.en.bin"

# Default to tiny.en: device words (light1/light2/light3/fan/ceiling light)
# survive the same as with base.en on the command benchmark, at roughly half the
# latency. Fall back to base.en when tiny.en is missing, so a checkout without
# the optional tiny download still works out of the box.
if [[ -n "${WHISPER_MODEL:-}" ]]; then
  model="$WHISPER_MODEL"
elif [[ -e "$tiny_model" ]]; then
  model="$tiny_model"
else
  model="$base_model"
fi

for required in "$whisper_bin" "$model"; do
  if [[ ! -e "$required" ]]; then
    echo "error: missing $required" >&2
    echo "error: whisper.cpp/Piper files missing under llm/ (one-time offline setup needed)" >&2
    exit 1
  fi
done
if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "error: ffmpeg not found in PATH" >&2
  exit 1
fi

_nproc="$(nproc 2>/dev/null || echo 4)"
# 3 threads by default: the CPU is shared with the local LLM/dashboard, and
# benchmarked faster than 4 threads when the machine is not idle.
if [[ -z "${WHISPER_THREADS:-}" ]]; then
  if (( _nproc > 3 )); then threads=3; else threads=$_nproc; fi
else
  threads="$WHISPER_THREADS"
fi

# Decoder is greedy by default: whisper-cli's beam search (5 beams) costs real
# time on longer clips and changed none of the benchmark transcripts.
beam="${WHISPER_BEAM:-1}"

# ~15.4 s encoder window (768 * 20 ms): enough for a spoken command plus
# pauses, and roughly halves the encoder cost vs the model's 30 s window.
# Set WHISPER_AUDIO_CTX=0 for the full 30 s window if a clip is longer.
audio_ctx="${WHISPER_AUDIO_CTX:-768}"

# Bias the decoder towards this project's vocabulary: without it the model
# hears "fan one" as "FAM 1"; with it it prints "fan1", which matches the
# device names the backend expects. The example commands also stop tiny.en
# from hearing "blink the ceiling light three times" as "ceiling late".
initial_prompt="${WHISPER_PROMPT-Smart home voice commands. Devices: light1, light2, light3, ceiling light, desk lamp, ambient light, fan. Commands: turn on the ceiling light, turn off the ceiling light, blink the ceiling light three times, set brightness, what is the temperature, why did.}"

tmp_wav="$(mktemp "${TMPDIR:-/tmp}/whisper-stt.XXXXXX.wav")"
cleanup() { rm -f "$tmp_wav"; }
trap cleanup EXIT INT TERM

# whisper-cli only reads 16-bit PCM WAV -> normalise everything through ffmpeg.
if ! ffmpeg -nostdin -hide_banner -loglevel error -y \
      -i "$input" -vn -ac 1 -ar 16000 -c:a pcm_s16le "$tmp_wav"; then
  echo "error: ffmpeg could not decode input audio: $input" >&2
  exit 1
fi

# --no-prints keeps stdout to the transcript alone; --no-timestamps gives plain text.
whisper_args=(
  --model "$model"
  --file "$tmp_wav"
  --language en
  --threads "$threads"
  --no-timestamps
  --no-prints
  --beam-size "$beam"
)
if [[ "$audio_ctx" != "0" ]]; then
  whisper_args+=(--audio-ctx "$audio_ctx")
fi
if [[ -n "$initial_prompt" ]]; then
  whisper_args+=(--prompt "$initial_prompt")
fi

if ! "$whisper_bin" "${whisper_args[@]}" 2>/dev/null \
      | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' \
      | awk 'NF'; then   # drop blank lines and always terminate the transcript with \n
  echo "error: whisper-cli failed to transcribe: $input" >&2
  echo "error: try WHISPER_MODEL=$base_model or WHISPER_AUDIO_CTX=0" >&2
  exit 1
fi
