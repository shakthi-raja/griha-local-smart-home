import { z } from "zod";
import { config } from "../config";
import { logger } from "../logger";
import type { IntentKind, SensorType } from "@smarthome/shared";
import { detectPeriod, detectSensor, normalizeDevice, normalizeState, parseIntentFallback } from "./fallback";
import { ollamaJson, shouldUseLlm } from "./ollama";
import { INTENT_SYSTEM_PROMPT } from "./prompts";

const intentSchema = z.object({
  intent: z.enum([
    "DEVICE_CONTROL",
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
    reply?: string;
  };
  source: "llm" | "fallback";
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

export async function parseUserIntent(text: string): Promise<IntentParseResult> {
  const fallback: IntentParseResult = {
    parsed: parseIntentFallback(text),
    source: "fallback",
    latencyMs: 0,
  };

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
      numPredict: 220,
      timeoutMs: 45_000,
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
