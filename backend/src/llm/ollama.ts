import { z } from "zod";
import { config } from "../config";
import { CHAT_SYSTEM_PROMPT, EXPLAIN_SYSTEM_PROMPT, INTENT_SYSTEM_PROMPT } from "./prompts";
import { logger } from "../logger";

/**
 * Minimal Ollama client (HTTP, no SDK) so the backend keeps zero cloud
 * dependencies. The model is loaded from the local Docker container.
 */

export type OllamaFailureKind = "unreachable" | "timeout" | "http" | "bad_json" | "aborted";

export class OllamaError extends Error {
  public readonly kind: OllamaFailureKind;

  constructor(kind: OllamaFailureKind, message: string) {
    super(message);
    this.name = "OllamaError";
    this.kind = kind;
  }
}

export interface OllamaChatResult {
  content: string;
  latencyMs: number;
  evalCount?: number;
  evalMs?: number;
}

interface ChatResponse {
  message?: { content?: string };
  eval_count?: number;
  eval_duration?: number;
  total_duration?: number;
}

export interface ChatOptions {
  system: string;
  user: string;
  /** Model override (the fast model is used for interactive intent/chat). */
  model?: string;
  json?: boolean;
  /** JSON Schema for Ollama structured outputs (grammar-constrained decoding). */
  formatSchema?: unknown;
  temperature?: number;
  numPredict?: number;
  timeoutMs?: number;
  /**
   * Aborted when the caller goes away (e.g. an SSE client disconnect). It is
   * forwarded to `fetch`, so an in-flight generation is actually cancelled
   * instead of merely ignored.
   */
  signal?: AbortSignal;
}

export async function ollamaChat(options: ChatOptions): Promise<OllamaChatResult> {
  const body = {
    model: options.model ?? config.OLLAMA_MODEL,
    messages: [
      { role: "system", content: options.system },
      { role: "user", content: options.user },
    ],
    stream: false,
    format: options.formatSchema ?? (options.json === false ? undefined : "json"),
    keep_alive: "30m",
    options: {
      temperature: options.temperature ?? 0,
      num_predict: options.numPredict ?? 384,
      num_thread: config.OLLAMA_NUM_THREAD,
      // The prompts in this project never exceed ~1.5k tokens; a smaller
      // context is faster to evaluate and uses less RAM.
      num_ctx: 2048,
      num_batch: 512,
    },
  };

  const started = Date.now();
  // Both the request deadline and a caller disconnect must stop the fetch.
  // Composing the two signals keeps the existing timeout translation intact
  // while letting a cancelled request kill the in-flight HTTP call.
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 60_000);
  const signal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;
  const abortError = (): OllamaError => new OllamaError("aborted", "Ollama call aborted by the caller");
  let response: Response;
  try {
    response = await fetch(`${config.OLLAMA_URL}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (options.signal?.aborted) throw abortError();
    const message = err instanceof Error ? err.message : String(err);
    const kind: OllamaFailureKind = message.toLowerCase().includes("timeout") ? "timeout" : "unreachable";
    throw new OllamaError(kind, `Ollama is not reachable at ${config.OLLAMA_URL}: ${message}`);
  }

  if (!response.ok) {
    const text = await response.text().catch((err: unknown) => {
      if (options.signal?.aborted) throw abortError();
      return "";
    });
    throw new OllamaError("http", `Ollama HTTP ${response.status}: ${text.slice(0, 300)}`);
  }

  let data: ChatResponse;
  try {
    data = (await response.json()) as ChatResponse;
  } catch (err) {
    // The caller can abort while the response body is still being read.
    if (options.signal?.aborted) throw abortError();
    throw err;
  }
  const content = data.message?.content ?? "";
  const latencyMs = Date.now() - started;
  logger.debug(
    { model: body.model, latencyMs, evalCount: data.eval_count, evalMs: (data.eval_duration ?? 0) / 1e6 },
    "LLM call finished",
  );
  return {
    content,
    latencyMs,
    evalCount: data.eval_count,
    evalMs: data.eval_duration ? data.eval_duration / 1e6 : undefined,
  };
}

export interface ChatStreamOptions {
  system: string;
  /** Model override; defaults to the configured quality model. */
  model?: string;
  user: string;
  temperature?: number;
  numPredict?: number;
  timeoutMs?: number;
  /** Aborted when the SSE client disconnects; stops reading from Ollama. */
  signal?: AbortSignal;
}

/** Called for every content delta of a streamed completion. */
export type OllamaTokenHandler = (text: string) => void;

interface ChatStreamChunk {
  message?: { content?: string };
  done?: boolean;
  eval_count?: number;
  eval_duration?: number;
}

/**
 * Streaming counterpart of {@link ollamaChat}: requests plain prose
 * (`stream: true`, no JSON `format`) and forwards every content delta to
 * `onToken`. The promise resolves only once the stream is complete, with the
 * assembled content, so callers can still validate the full answer (the tokens
 * are provisional) without a second model call. The non-streaming path above is
 * deliberately untouched.
 */
export async function ollamaChatStream(
  options: ChatStreamOptions,
  onToken?: OllamaTokenHandler,
): Promise<OllamaChatResult> {
  const body = {
    model: options.model ?? config.OLLAMA_MODEL,
    messages: [
      { role: "system", content: options.system },
      { role: "user", content: options.user },
    ],
    stream: true,
    keep_alive: "30m",
    options: {
      temperature: options.temperature ?? 0,
      num_predict: options.numPredict ?? 384,
      num_thread: config.OLLAMA_NUM_THREAD,
      num_ctx: 2048,
      num_batch: 512,
    },
  };

  const started = Date.now();
  // Both the request deadline and a client disconnect must stop the fetch;
  // remember which one fired so the error kind stays accurate.
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs ?? 60_000);
  const forwardAbort = (): void => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener("abort", forwardAbort, { once: true });
  }
  const abortedError = (): OllamaError =>
    timedOut
      ? new OllamaError("timeout", `Ollama streaming call timed out after ${options.timeoutMs ?? 60_000} ms`)
      : new OllamaError("aborted", "Ollama streaming call aborted by the caller");

  let content = "";
  let evalCount: number | undefined;
  let evalMs: number | undefined;
  try {
    let response: Response;
    try {
      response = await fetch(`${config.OLLAMA_URL}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) throw abortedError();
      const message = err instanceof Error ? err.message : String(err);
      throw new OllamaError("unreachable", `Ollama is not reachable at ${config.OLLAMA_URL}: ${message}`);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new OllamaError("http", `Ollama HTTP ${response.status}: ${text.slice(0, 300)}`);
    }
    if (!response.body) {
      throw new OllamaError("bad_json", "Ollama returned an empty streaming response");
    }

    // Ollama emits one JSON object per line (NDJSON); deltas are in
    // `message.content` and the final line carries the eval counters.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex >= 0) {
          const line = buffer.slice(0, newlineIndex).trim();
          buffer = buffer.slice(newlineIndex + 1);
          newlineIndex = buffer.indexOf("\n");
          if (line.length === 0) continue;
          let chunk: ChatStreamChunk;
          try {
            chunk = JSON.parse(line) as ChatStreamChunk;
          } catch {
            logger.debug({ line: line.slice(0, 200) }, "Ignoring malformed Ollama stream line");
            continue;
          }
          const delta = chunk.message?.content;
          if (typeof delta === "string" && delta.length > 0) {
            content += delta;
            onToken?.(delta);
          }
          if (typeof chunk.eval_count === "number") evalCount = chunk.eval_count;
          if (typeof chunk.eval_duration === "number") evalMs = chunk.eval_duration / 1e6;
        }
      }
    } catch (err) {
      if (controller.signal.aborted) throw abortedError();
      const message = err instanceof Error ? err.message : String(err);
      throw new OllamaError("unreachable", `Ollama token stream failed: ${message}`);
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", forwardAbort);
  }

  const latencyMs = Date.now() - started;
  logger.debug(
    { model: body.model, latencyMs, evalCount, evalMs, chars: content.length },
    "LLM streaming call finished",
  );
  return { content, latencyMs, evalCount, evalMs };
}

/** Extract the first JSON object from an LLM response (handles code fences). */
export function extractJson(text: string): unknown | null {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    /* fall through */
  }
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(cleaned.slice(first, last + 1));
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Chat with the LLM and validate the JSON response with zod. Retries once
 * with a repair instruction before giving up.
 */
export async function ollamaJson<T>(options: {
  system: string;
  user: string;
  model?: string;
  schema: z.ZodType<T>;
  numPredict?: number;
  timeoutMs?: number;
  retries?: number;
  /** Aborted when the caller goes away; forwarded to the HTTP call so it cancels. */
  signal?: AbortSignal;
}): Promise<{ data: T; latencyMs: number; raw: string }> {
  const retries = options.retries ?? 1;
  let lastProblem = "";
  // Use Ollama structured outputs (JSON-schema grammar) when possible: the
  // decoder can only emit a valid shape, which cuts retries and malformed output.
  let formatSchema: unknown;
  try {
    formatSchema = z.toJSONSchema(options.schema, { io: "output" });
  } catch (err) {
    logger.debug({ err }, "Could not derive a JSON schema - falling back to plain JSON mode");
  }

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const user =
      attempt === 0
        ? options.user
        : `${options.user}\n\nYour previous answer was invalid (${lastProblem}). Return ONLY one valid JSON object that matches the schema exactly.`;
    const result = await ollamaChat({
      system: options.system,
      user,
      model: options.model,
      json: true,
      formatSchema,
      numPredict: options.numPredict,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
    const parsed = extractJson(result.content);
    if (parsed !== null) {
      const validated = options.schema.safeParse(parsed);
      if (validated.success) {
        return { data: validated.data, latencyMs: result.latencyMs, raw: result.content };
      }
      lastProblem = validated.error.issues
        .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
        .join("; ");
    } else {
      lastProblem = "response was not valid JSON";
    }
    logger.warn({ attempt, problem: lastProblem }, "LLM JSON response rejected");
  }

  throw new OllamaError("bad_json", `LLM did not return valid JSON: ${lastProblem}`);
}

interface OllamaHealth {
  ok: boolean;
  detail?: string;
  models?: string[];
}

let cachedHealth: { at: number; value: OllamaHealth } | null = null;

/** Health check with a 20 s cache so API calls are not slowed down. */
export async function llmHealth(force = false): Promise<OllamaHealth> {
  if (!config.LLM_ENABLED) {
    return { ok: false, detail: "LLM disabled (LLM_ENABLED=false)" };
  }
  if (!force && cachedHealth && Date.now() - cachedHealth.at < 20_000) {
    return cachedHealth.value;
  }
  let value: OllamaHealth;
  try {
    const response = await fetch(`${config.OLLAMA_URL}/api/tags`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) {
      value = { ok: false, detail: `HTTP ${response.status} from Ollama` };
    } else {
      const data = (await response.json()) as { models?: Array<{ name?: string }> };
      const models = (data.models ?? []).map((model) => model.name ?? "").filter(Boolean);
      const missing = [config.OLLAMA_FAST_MODEL, config.OLLAMA_MODEL].filter(
        (model) => !models.includes(model),
      );
      value = {
        ok: missing.length === 0,
        models,
        detail:
          missing.length === 0
            ? `${config.OLLAMA_FAST_MODEL} (fast) and ${config.OLLAMA_MODEL} (quality) ready`
            : `model(s) ${missing.join(", ")} not pulled (available: ${models.join(", ") || "none"})`,
      };
    }
  } catch (err) {
    value = { ok: false, detail: `Ollama unreachable: ${err instanceof Error ? err.message : String(err)}` };
  }
  cachedHealth = { at: Date.now(), value };
  return value;
}

/** Load the models into RAM so the first real request is fast. */
export async function prewarmLlm(): Promise<void> {
  if (!config.LLM_ENABLED || config.LLM_MODE === "fallback") return;
  const started = Date.now();
  // Warm the fast model with both interactive prompts (intent + chat). The
  // prompts are byte-identical between calls, so Ollama can reuse the KV cache
  // for the prefix and the first real request only evaluates the user turn.
  try {
    await ollamaChat({
      model: config.OLLAMA_FAST_MODEL,
      system: INTENT_SYSTEM_PROMPT,
      user: "turn on the desk lamp",
      json: true,
      numPredict: 12,
      timeoutMs: 180_000,
    });
    await ollamaChat({
      model: config.OLLAMA_FAST_MODEL,
      system: CHAT_SYSTEM_PROMPT,
      user: "hi",
      json: false,
      numPredict: 12,
      timeoutMs: 180_000,
    });
    logger.info(
      { model: config.OLLAMA_FAST_MODEL, tookMs: Date.now() - started },
      "Fast local LLM pre-warmed (intent + chat prompts cached)",
    );
  } catch (err) {
    logger.warn({ err }, "Could not pre-warm the fast local LLM");
  }

  // The quality model is only needed for explanations/rules; warm its prompt
  // as well so the first "why..." question does not pay the prompt-eval cost.
  try {
    const explainStarted = Date.now();
    await ollamaChat({
      model: config.OLLAMA_EXPLAIN_MODEL,
      system: EXPLAIN_SYSTEM_PROMPT,
      user: "QUESTION: Why did the light turn on?\n\nFACTS:\n- Action #1: light1 changed OFF to ON at 20:30 because the automation rule matched.",
      json: true,
      numPredict: 24,
      timeoutMs: 180_000,
    });
    logger.info(
      { model: config.OLLAMA_EXPLAIN_MODEL, tookMs: Date.now() - explainStarted },
      "Explanation model pre-warmed",
    );
    cachedHealth = {
      at: Date.now(),
      value: {
        ok: true,
        detail: `${config.OLLAMA_FAST_MODEL} (fast) and ${config.OLLAMA_MODEL} (quality) ready`,
      },
    };
  } catch (err) {
    logger.warn({ err }, "Could not pre-warm the explanation model - deterministic explanations will be used");
  }
}

/** True when the LLM should be attempted at all for this request. */
export function shouldUseLlm(): boolean {
  return config.LLM_ENABLED && config.LLM_MODE !== "fallback";
}
