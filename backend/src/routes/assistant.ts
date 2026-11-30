import type { FastifyInstance } from "fastify";
import { z } from "zod";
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
