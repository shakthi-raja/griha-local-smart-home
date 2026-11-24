#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Offline text-to-speech (Piper).
#
# Usage: scripts/tts.sh "<text>" <output.wav>
#
# Synthesises the text with a Piper voice and writes a 22.05 kHz mono 16-bit
# PCM WAV. Creates the output directory if needed. On success the output path
# is echoed on stdout; all diagnostics go to stderr and a non-zero exit means
# synthesis failed.
#
# Env overrides:
#   PIPER_VOICE  voice name in llm/voices/       (default en_US-lessac-medium)
# ---------------------------------------------------------------------------
set -euo pipefail

script_path="$(readlink -f "${BASH_SOURCE[0]}")"
script_dir="$(cd "$(dirname "$script_path")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"

usage() {
  sed -n '2,14p' "$script_path" | sed 's/^# \{0,1\}//' >&2
}

if [[ $# -eq 1 && ( "$1" == "-h" || "$1" == "--help" ) ]]; then
  usage
  exit 0
fi
if [[ $# -ne 2 ]]; then
  echo "error: expected exactly 2 arguments (<text> <output.wav>)" >&2
  usage
  exit 2
fi

text="$1"
output="$2"

if [[ -z "${text//[[:space:]]/}" ]]; then
  echo "error: text is empty" >&2
  exit 2
fi
if [[ -z "$output" ]]; then
  echo "error: output path is empty" >&2
  exit 2
fi

piper_bin="$repo_root/llm/piper/piper"
voice_name="${PIPER_VOICE:-en_US-lessac-medium}"
voice_model="$repo_root/llm/voices/${voice_name}.onnx"

for required in "$piper_bin" "$voice_model"; do
  if [[ ! -e "$required" ]]; then
    echo "error: missing $required" >&2
    echo "error: whisper.cpp/Piper files missing under llm/ (one-time offline setup needed)" >&2
    exit 1
  fi
done

# Piper needs <voice>.onnx next to <voice>.onnx.json (config auto-discovered).
if [[ ! -e "${voice_model}.json" ]]; then
  echo "error: missing voice config ${voice_model}.json" >&2
  exit 1
fi

out_dir="$(dirname "$output")"
mkdir -p "$out_dir"

# Piper prints the produced filename to stdout; route that to stderr so this
# wrapper's stdout stays a single, predictable line (the output path).
if ! printf '%s\n' "$text" | "$piper_bin" \
      --model "$voice_model" \
      --output_file "$output" >&2; then
  echo "error: piper synthesis failed" >&2
  exit 1
fi

if [[ ! -s "$output" ]]; then
  echo "error: piper did not produce audio at $output" >&2
  exit 1
fi

printf '%s\n' "$output"
