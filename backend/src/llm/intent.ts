import { z } from "zod";
import { config } from "../config";
import { logger } from "../logger";
import type { IntentKind, SensorType } from "@smarthome/shared";
import {
  detectPeriod,
  detectSensor,
  normalizeDevice,
  normalizeState,
  parseIntentFallback,
  parseRuleFallback,
} from "./fallback";
import { ollamaJson, shouldUseLlm } from "./ollama";
import { INTENT_SYSTEM_PROMPT } from "./prompts";

const intentSchema = z.object({
  intent: z.enum([
    "DEVICE_CONTROL",
    "TIMED_EFFECT",
    "QUERY_SENSOR",
    "QUERY_HISTORY",
    "EXPLAIN_ACTION",
    "CREATE_AUTOMATION",
    "UNKNOWN",
  ]),
  confidence: z.number().min(0).max(1).optional(),
  device: z.string().optional(),
  state: z.enum(["ON", "OFF"]).optional(),
  sensor: z.enum(["temperature", "humidity", "brightness", "occupancy", "distance"]).optional(),
  period: z.string().optional(),
  effect_mode: z.enum(["blink"]).optional(),
  cycles: z.number().int().min(1).max(20).optional(),
  on_ms: z.number().int().min(250).max(10_000).optional(),
  off_ms: z.number().int().min(250).max(10_000).optional(),
  restore: z.boolean().optional(),
  reply: z.string().max(400).optional(),
});

type RawIntent = z.infer<typeof intentSchema>;

const SENSORS: readonly SensorType[] = ["temperature", "humidity", "brightness", "occupancy", "distance"];
const PERIODS = new Set(["now", "today", "yesterday", "last_hour", "last_24_hours", "last_7_days"]);

export interface IntentParseResult {
  parsed: {
    intent: IntentKind;
    confidence: number;
    device?: string;
    state?: "ON" | "OFF";
    sensor?: SensorType;
    period?: string;
    effect_mode?: "blink";
    cycles?: number;
    on_ms?: number;
    off_ms?: number;
    restore?: boolean;
    reply?: string;
  };
  source: "llm" | "fallback" | "fast";
  latencyMs: number;
}

function clampConfidence(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

/** Cross-check and normalise a raw LLM intent against the utterance. */
function normalizeIntent(raw: RawIntent, text: string): IntentParseResult["parsed"] | null {
  const device = (raw.device ? normalizeDevice(raw.device) : undefined) ?? normalizeDevice(text);
  const state = raw.state ?? normalizeState(text);
  const sensor = raw.sensor ?? detectSensor(text);
  const period = raw.period && PERIODS.has(raw.period) ? raw.period : detectPeriod(text);
  const confidence = clampConfidence(raw.confidence, 0.6);

  switch (raw.intent) {
    case "DEVICE_CONTROL":
      if (!device || !state) return null;
      return { intent: "DEVICE_CONTROL", confidence, device, state, reply: raw.reply };
    case "TIMED_EFFECT": {
      const mode = raw.effect_mode ?? "blink";
      if (mode !== "blink") return null;
      const allLights = /\ball\s+(?:the\s+)?lights?\b/i.test(text) || /\bthe\s+lights\b/i.test(text);
      return {
        intent: "TIMED_EFFECT",
        confidence,
        device: allLights ? "all_lights" : (device ?? "all_lights"),
        effect_mode: "blink",
        cycles: raw.cycles ?? 3,
        on_ms: raw.on_ms ?? 1000,
        off_ms: raw.off_ms ?? 1000,
        restore: raw.restore ?? true,
        reply: raw.reply,
      };
    }
    case "QUERY_SENSOR":
      if (!sensor || !SENSORS.includes(sensor)) return null;
      return { intent: "QUERY_SENSOR", confidence, sensor, reply: raw.reply };
    case "QUERY_HISTORY":
      return { intent: "QUERY_HISTORY", confidence, device, period, reply: raw.reply };
    case "EXPLAIN_ACTION":
      return { intent: "EXPLAIN_ACTION", confidence, device, reply: raw.reply };
    case "CREATE_AUTOMATION":
      return { intent: "CREATE_AUTOMATION", confidence, device, reply: raw.reply };
    case "UNKNOWN":
    default:
      return {
        intent: "UNKNOWN",
        confidence,
        reply:
          raw.reply ??
          "I can switch the lights or fan, read the sensors, create automations, or explain why something happened.",
      };
  }
}

const EXPLAIN_PATTERN = /^(?:why|how come|explain|what caused|what made)\b|\bwhy (?:did|was|is)\b/i;

/**
 * Simple, unambiguous utterances (turn on/off a device, read a sensor, ask for
 * recent activity, blink effect) are handled instantly by the deterministic
 * parser. The LLM is kept for natural-language rules, explanations and
 * anything ambiguous - which is where it actually adds value.
 */
function isFastPathCandidate(parsed: IntentParseResult["parsed"], text: string): boolean {
  if (!config.LLM_FAST_PATH) return false;
  if (text.length > 140) return false;
  switch (parsed.intent) {
    case "DEVICE_CONTROL":
      return Boolean(parsed.device && parsed.state);
    case "QUERY_SENSOR":
      return Boolean(parsed.sensor);
    case "QUERY_HISTORY":
      return Boolean(parsed.period);
    case "TIMED_EFFECT":
      return Boolean(parsed.effect_mode);
    case "CREATE_AUTOMATION":
      // Only skip the LLM when the deterministic rule parser fully understands
      // the sentence (common phrasings: motion + dark, temperature, humidity...).
      return parseRuleFallback(text) !== null;
    default:
      return false;
  }
}

export async function parseUserIntent(text: string): Promise<IntentParseResult> {
  const fallback: IntentParseResult = {
    parsed: parseIntentFallback(text),
    source: "fallback",
    latencyMs: 0,
  };

  if (isFastPathCandidate(fallback.parsed, text)) {
    return { ...fallback, source: "fast" };
  }

  // "Why did X happen?" is unambiguous: skip the intent LLM call and let the
  // explainability service do the one LLM call it needs. Saves ~5 s per voice
  // question and keeps the spoken round-trip usable.
  if (EXPLAIN_PATTERN.test(text) && fallback.parsed.intent === "EXPLAIN_ACTION") {
    return fallback;
  }

  if (!shouldUseLlm()) return fallback;

  try {
    const result = await ollamaJson({
      system: INTENT_SYSTEM_PROMPT,
      user: text,
      schema: intentSchema,
      numPredict: 120,
      timeoutMs: 25_000,
    });
    const normalized = normalizeIntent(result.data, text);
    if (!normalized) {
      logger.warn({ raw: result.data }, "LLM intent missing required fields - using fallback");
      return { ...fallback, latencyMs: result.latencyMs };
    }
    return { parsed: normalized, source: "llm", latencyMs: result.latencyMs };
  } catch (err) {
    if (config.LLM_MODE === "llm") throw err;
    logger.warn({ err }, "LLM intent parsing failed - using deterministic fallback");
    return fallback;
  }
}
