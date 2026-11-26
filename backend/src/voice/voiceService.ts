import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { config } from "../config";
import { logger } from "../logger";

/**
 * Offline voice pipeline.
 *
 * Whisper.cpp and Piper are wrapped by scripts/stt.sh and scripts/tts.sh so the
 * backend stays language-agnostic and the exact binaries can be swapped without
 * touching the API. No audio ever leaves the machine.
 */

const MIME_EXTENSIONS: Record<string, string> = {
  "audio/webm": ".webm",
  "audio/ogg": ".ogg",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".mp4",
  "audio/x-m4a": ".m4a",
  "audio/aac": ".aac",
  "audio/flac": ".flac",
  "application/octet-stream": ".bin",
};

export interface VoiceServiceHealth {
  ok: boolean;
  stt: { ok: boolean; detail: string };
  tts: { ok: boolean; detail: string };
}

function resolveScript(relativePath: string): string {
  return path.isAbsolute(relativePath) ? relativePath : path.join(config.REPO_ROOT, relativePath);
}

function runScript(
  script: string,
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; durationMs: number }> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(script, args, {
      cwd: config.REPO_ROOT,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`voice command timed out after ${timeoutMs} ms`));
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr, durationMs: Date.now() - started });
      } else {
        reject(new Error(`voice command failed (exit ${code}): ${stderr.slice(-400).trim()}`));
      }
    });
  });
}

export async function transcribeAudio(
  buffer: Buffer,
  mimeType: string,
): Promise<{ text: string; latencyMs: number }> {
  if (buffer.length === 0) throw new Error("empty audio body");
  if (buffer.length > 20 * 1024 * 1024) throw new Error("audio body is larger than 20 MB");

  const baseMime = mimeType.split(";")[0]?.trim().toLowerCase() ?? "application/octet-stream";
  const extension = MIME_EXTENSIONS[baseMime] ?? ".bin";
  const dir = await mkdtemp(path.join(os.tmpdir(), "smarthome-voice-"));
  const input = path.join(dir, `input${extension}`);

  try {
    await writeFile(input, buffer);
    const result = await runScript(resolveScript(config.STT_SCRIPT), [input], config.VOICE_TIMEOUT_MS);
    const text = result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .join(" ")
      .trim();
    if (!text) throw new Error("speech recognition returned no text");
    logger.info(
      { bytes: buffer.length, mime: baseMime, latencyMs: result.durationMs, text },
      "Voice transcription finished",
    );
    return { text, latencyMs: result.durationMs };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function synthesizeSpeech(
  text: string,
): Promise<{ audio: Buffer; mimeType: "audio/wav"; latencyMs: number }> {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new Error("text must not be empty");
  if (trimmed.length > 600) throw new Error("text is too long for speech synthesis (max 600 chars)");

  const dir = await mkdtemp(path.join(os.tmpdir(), "smarthome-voice-"));
  const output = path.join(dir, "reply.wav");
  try {
    const started = Date.now();
    await runScript(resolveScript(config.TTS_SCRIPT), [trimmed, output], 30_000);
    const audio = await readFile(output);
    if (audio.length === 0) throw new Error("speech synthesis produced an empty file");
    const latencyMs = Date.now() - started;
    logger.info({ chars: trimmed.length, bytes: audio.length, latencyMs }, "Voice synthesis finished");
    return { audio, mimeType: "audio/wav", latencyMs };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function voiceHealth(): VoiceServiceHealth {
  const whisperBin = path.join(config.REPO_ROOT, "llm/whisper.cpp/build/bin/whisper-cli");
  const whisperModel = path.join(config.REPO_ROOT, "llm/models/ggml-base.en.bin");
  const piperBin = path.join(config.REPO_ROOT, "llm/piper/piper");
  const voiceName = process.env.PIPER_VOICE ?? "en_US-lessac-medium";
  const piperVoice = path.join(config.REPO_ROOT, `llm/voices/${voiceName}.onnx`);

  const sttOk = existsSync(resolveScript(config.STT_SCRIPT)) && existsSync(whisperBin) && existsSync(whisperModel);
  const ttsOk = existsSync(resolveScript(config.TTS_SCRIPT)) && existsSync(piperBin) && existsSync(piperVoice);

  return {
    ok: sttOk && ttsOk,
    stt: {
      ok: sttOk,
      detail: sttOk ? "whisper.cpp + ggml-base.en ready" : "missing whisper.cpp build or model under llm/ - run scripts/stt.sh for details",
    },
    tts: {
      ok: ttsOk,
      detail: ttsOk ? `Piper ${voiceName} ready` : "missing Piper binary or voice under llm/ - run scripts/tts.sh for details",
    },
  };
}
