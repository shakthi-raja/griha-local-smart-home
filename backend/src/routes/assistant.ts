import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { SSE_HEADERS, type AssistantStreamEvent } from "@smarthome/shared";
import { config } from "../config";
import { AppError } from "../errors";
import { llmHealth, prewarmLlm } from "../llm/ollama";
import { handleAssistantUtterance, createAutomationFromText } from "../llm/assistantService";
import { parseUserIntent } from "../llm/intent";
import { recordAssistantError, recordRateLimited } from "../services/metricsService";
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

interface AssistantSseSession {
  writeEvent: (event: AssistantStreamEvent) => void;
  isDisconnected: () => boolean;
  end: () => void;
}

/**
 * Take over the reply for an SSE assistant stream: HTTP 200
 * with streaming headers, headers flushed immediately and a disconnect flag
 * wired to the raw connection. `request.raw` "close" also fires when its POST
 * body has been consumed (Node >= 16), so only a dead socket counts as the
 * client leaving; `reply.raw` "close" is the reliable disconnect signal.
 */
function openAssistantSse(request: FastifyRequest, reply: FastifyReply): AssistantSseSession {
  // A hijacked response bypasses Fastify's own header writing: carry over the
  // CORS headers @fastify/cors already set on the reply (origin: true), then
  // add the SSE contract headers. Without this the browser blocks the stream
  // cross-origin (dashboard on :3000 -> API on :8000).
  const headers: Record<string, string> = { ...SSE_HEADERS };
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (name.startsWith("access-control-") || name === "vary") {
      headers[name] = Array.isArray(value) ? value.join(", ") : String(value);
    }
  }
  reply.hijack();
  reply.raw.writeHead(200, headers);
  reply.raw.flushHeaders();

  let disconnected = false;
  const markDisconnected = (): void => {
    if (!reply.raw.writableEnded) disconnected = true;
  };
  request.raw.on("aborted", markDisconnected);
  request.raw.on("close", () => {
    if (request.raw.socket?.destroyed !== false) markDisconnected();
  });
  reply.raw.on("close", markDisconnected);

  return {
    writeEvent: (event) => {
      if (reply.raw.writableEnded || reply.raw.destroyed) return;
      reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    },
    isDisconnected: () => disconnected,
    end: () => {
      if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
    },
  };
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
   */
  app.post("/assistant/stream", async (request, reply) => {
    const { text, session_id } = parseWith(textBodySchema, request.body);
    const sse = openAssistantSse(request, reply);
    sse.writeEvent({ type: "accepted", text });

    if (isRateLimited(session_id ?? request.ip)) {
      recordRateLimited();
      sse.writeEvent({
        type: "error",
        message: "Slow down a little - too many assistant requests. Try again in a few seconds.",
      });
      sse.end();
      return reply;
    }

    const started = Date.now();
    try {
      const replyDto = await handleAssistantUtterance(text, session_id, 0, (phase) => {
        sse.writeEvent({ type: "phase", phase });
      });
      sse.writeEvent({
        type: "reply",
        reply: replyDto,
        latency_ms: replyDto.latency_ms ?? Date.now() - started,
      });
    } catch (err) {
      recordAssistantError();
      request.log.error({ err }, "Streaming assistant request failed");
      if (!sse.isDisconnected()) {
        sse.writeEvent({
          type: "error",
          message:
            err instanceof AppError
              ? err.message
              : "The assistant failed to handle that request. Please try again.",
        });
      }
    } finally {
      sse.end();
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
    return { warmed: true, took_ms: Date.now() - started, model: config.OLLAMA_MODEL };
  });

  app.get("/assistant/health", async () => {
    const health = await llmHealth(true);
    return {
      enabled: config.LLM_ENABLED,
      mode: config.LLM_MODE,
      model: config.OLLAMA_MODEL,
      ...health,
    };
  });
}
