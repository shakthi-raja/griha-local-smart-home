import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError } from "../errors";
import { logger } from "../logger";
import { synthesizeSpeech, transcribeAudio, voiceHealth } from "../voice/voiceService";
import { recordVoice } from "../services/metricsService";
import { parseWith } from "./util";

const speakBodySchema = z.object({
  text: z.string().min(1).max(600),
});

const MAX_AUDIO_BYTES = 20 * 1024 * 1024;

export async function voiceRoutes(app: FastifyInstance): Promise<void> {
  app.get("/voice/health", async () => voiceHealth());

  /**
   * Offline STT. The frontend records with MediaRecorder and POSTs the raw
   * bytes (Content-Type: audio/webm). whisper.cpp converts + transcribes.
   */
  app.post("/voice/transcribe", { bodyLimit: MAX_AUDIO_BYTES }, async (request) => {
    const body: unknown = request.body;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      throw AppError.badRequest(
        "Send raw audio as the request body with Content-Type: audio/webm (or audio/wav)",
        "AUDIO_REQUIRED",
      );
    }
    const mimeType = String(request.headers["content-type"] ?? "application/octet-stream");
    try {
      const result = await transcribeAudio(body, mimeType);
      recordVoice("stt", result.latencyMs, true);
      return { text: result.text, latency_ms: result.latencyMs };
    } catch (err) {
      recordVoice("stt", 0, false);
      logger.warn(
        {
          err,
          bytes: body.length,
          mimeType,
          message: err instanceof Error ? err.message : String(err),
        },
        "Speech recognition failed",
      );
      throw AppError.serviceUnavailable(
        `Speech recognition failed: ${err instanceof Error ? err.message : String(err)}`,
        "STT_FAILED",
      );
    }
  });

  /** Offline TTS: returns a 22.05 kHz mono WAV the browser can play directly. */
  app.post("/voice/speak", async (request, reply) => {
    const { text } = parseWith(speakBodySchema, request.body);
    const started = Date.now();
    try {
      const result = await synthesizeSpeech(text);
      recordVoice("tts", result.latencyMs, true);
      reply
        .header("content-type", "audio/wav")
        .header("content-length", String(result.audio.length))
        .header("cache-control", "no-store")
        .header("x-tts-latency-ms", String(result.latencyMs));
      return reply.send(result.audio);
    } catch (err) {
      recordVoice("tts", Date.now() - started, false);
      logger.warn({ err, textLength: text.length }, "Speech synthesis failed");
      throw AppError.serviceUnavailable(
        `Speech synthesis failed: ${err instanceof Error ? err.message : String(err)}`,
        "TTS_FAILED",
      );
    }
  });
}
