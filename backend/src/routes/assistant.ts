import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AssistantStreamEvent } from "@smarthome/shared";
import { config } from "../config";
import { AppError } from "../errors";
import { llmHealth, prewarmLlm } from "../llm/ollama";
import { handleAssistantUtterance, createAutomationFromText } from "../llm/assistantService";
import { parseUserIntent } from "../llm/intent";
import { recordAssistantError, recordRateLimited } from "../services/metricsService";
import { openSse } from "./sse";
import { parseWith } from "./util";

const textBodySchema = z.object({
  text: z.string().min(1).max(500),
  /** Optional conversation key for follow-ups ("turn it off", "do that again"). */
  session_id: z.string().min(1).max(80).optional(),
});

const parseBodySchema = z.object({
  text: z.string().min(1).max(500),
});

const RATE_LIMIT = 30;
const RATE_WINDOW_MS = 10_000;
const rateBuckets = new Map<string, number[]>();

function isRateLimited(key: string): boolean {
  const now = Date.now();
  const recent = (rateBuckets.get(key) ?? []).filter((timestamp) => now - timestamp < RATE_WINDOW_MS);
  if (recent.length >= RATE_LIMIT) {
    rateBuckets.set(key, recent);
    return true;
  }
  recent.push(now);
  rateBuckets.set(key, recent);
  return false;
}

export async function assistantRoutes(app: FastifyInstance): Promise<void> {
  /** Parse one typed/spoken utterance and execute the resulting intent. */
  app.post("/assistant/intent", async (request) => {
    const { text, session_id } = parseWith(textBodySchema, request.body);
    if (isRateLimited(session_id ?? request.ip)) {
      recordRateLimited();
      throw AppError.tooManyRequests(
        "Slow down a little - too many assistant requests. Try again in a few seconds.",
        "RATE_LIMITED",
      );
    }
    try {
      return await handleAssistantUtterance(text, session_id);
    } catch (err) {
      recordAssistantError();
      throw err;
    }
  });

  /**
   * Progressive assistant handling over SSE: an immediate `accepted` (so the UI
   * can lock the input), phase events while the local pipeline works, then the
   * same AssistantIntentDto the non-streaming endpoint returns. Rate limits and
   * execution failures are `error` events so the stream contract holds.
   *
   * The shared SSE helper provides the headers/CORS, the 10 s `: keep-alive`
   * comments and the abort signal; that signal is plumbed all the way into the
   * Ollama HTTP calls so a Cancel in the UI really stops the generation. A
   * client that goes away never gets a `reply`/`error` event and is logged at
   * debug level, because cancellation is expected control flow, not a failure.
   */
  app.post("/assistant/stream", async (request, reply) => {
    const { text, session_id } = parseWith(textBodySchema, request.body);
    const sse = openSse<AssistantStreamEvent>(request, reply);
    sse.send({ type: "accepted", text });

    if (isRateLimited(session_id ?? request.ip)) {
      recordRateLimited();
      sse.send({
        type: "error",
        message: "Slow down a little - too many assistant requests. Try again in a few seconds.",
      });
      sse.close();
      return reply;
    }

    const started = Date.now();
    try {
      const replyDto = await handleAssistantUtterance(
        text,
        session_id,
        0,
        (phase) => {
          sse.send({ type: "phase", phase });
        },
        sse.signal,
        (token) => {
          if (!sse.signal.aborted) sse.send({ type: "token", text: token });
        },
      );
      // The client may have gone away while the last step was finishing: the
      // contract forbids a reply after cancellation.
      if (sse.signal.aborted || sse.isDisconnected()) {
        request.log.debug({ text }, "Assistant stream cancelled before reply");
        return reply;
      }
      sse.send({
        type: "reply",
        reply: replyDto,
        latency_ms: replyDto.latency_ms ?? Date.now() - started,
      });
    } catch (err) {
      if (sse.signal.aborted || sse.isDisconnected()) {
        request.log.debug({ text }, "Assistant stream cancelled by the client");
        return reply;
      }
      recordAssistantError();
      request.log.error({ err }, "Streaming assistant request failed");
      sse.send({
        type: "error",
        message:
          err instanceof AppError
            ? err.message
            : "The assistant failed to handle that request. Please try again.",
      });
    } finally {
      sse.close();
    }
    return reply;
  });

  /** Dry-run parse endpoint: no side effects, used by the evaluation tooling. */
  app.post("/assistant/parse", async (request) => {
    const { text } = parseWith(parseBodySchema, request.body);
    const parsed = await parseUserIntent(text);
    return { parsed: parsed.parsed, source: parsed.source, latency_ms: parsed.latencyMs };
  });

  /** Parse a natural-language automation request and persist the rule. */
  app.post("/assistant/rule", async (request, reply) => {
    const { text } = parseWith(textBodySchema, request.body);
    const result = await createAutomationFromText(text);
    reply.code(201);
    return result;
  });

  /** Load the model + explanation prompt into RAM (useful after a restart). */
  app.post("/assistant/warm", async () => {
    const started = Date.now();
    await prewarmLlm();
    return {
      warmed: true,
      took_ms: Date.now() - started,
      model: config.OLLAMA_FAST_MODEL,
      explain_model: config.OLLAMA_EXPLAIN_MODEL,
    };
  });

  app.get("/assistant/health", async () => {
    const health = await llmHealth(true);
    return {
      enabled: config.LLM_ENABLED,
      mode: config.LLM_MODE,
      model: config.OLLAMA_FAST_MODEL,
      quality_model: config.OLLAMA_MODEL,
      explain_model: config.OLLAMA_EXPLAIN_MODEL,
      ...health,
    };
  });
}
