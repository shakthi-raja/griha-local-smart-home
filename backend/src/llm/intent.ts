import { z } from "zod";
import { config } from "../config";
import { logger } from "../logger";
import type { DeviceName, DeviceState, IntentKind, SensorType } from "@smarthome/shared";
import {
  detectPeriod,
  detectSensor,
  isObviousRefusal,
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
    "MULTI_CONTROL",
    "TOGGLE",
    "TIMED_ACTION",
    "TIMED_EFFECT",
    "ROOM_STATUS",
    "DEVICE_STATUS",
    "SCENE",
    "CANCEL_EFFECT",
    "HELP",
    "CREATE_AUTOMATION",
    "QUERY_SENSOR",
    "QUERY_HISTORY",
    "EXPLAIN_ACTION",
    "LIST_RULES",
    "MANAGE_RULE",
    "QUERY_STATS",
    "CHAT",
    "UNKNOWN",
  ]),
  confidence: z.number().min(0).max(1).optional(),
  device: z.string().optional(),
  targets: z.array(z.string()).max(8).optional(),
  state: z.enum(["ON", "OFF"]).optional(),
  sensor: z.enum(["temperature", "humidity", "brightness", "occupancy", "distance"]).optional(),
  period: z.string().optional(),
  effect_mode: z.enum(["blink", "auto_off", "delayed"]).optional(),
  cycles: z.number().int().min(1).max(20).optional(),
  on_ms: z.number().int().min(250).max(10_000).optional(),
  off_ms: z.number().int().min(250).max(10_000).optional(),
  delay_ms: z.number().int().min(1000).max(86_400_000).optional(),
  initial_state: z.enum(["ON", "OFF"]).optional(),
  final_state: z.enum(["ON", "OFF"]).optional(),
  scene: z.enum(["all_off", "all_on", "cozy", "focus"]).optional(),
  rule_action: z.enum(["delete", "disable", "enable"]).optional(),
  rule_query: z.string().max(80).optional(),
  stat: z.enum(["avg", "min", "max"]).optional(),
  reply: z.string().max(400).optional(),
});

type RawIntent = z.infer<typeof intentSchema>;

const SENSORS: readonly SensorType[] = ["temperature", "humidity", "brightness", "occupancy", "distance"];
const PERIODS = new Set(["now", "today", "yesterday", "last_hour", "last_24_hours", "last_7_days"]);

export interface ParsedIntent {
  intent: IntentKind;
  confidence: number;
  device?: string;
  devices?: string[];
  state?: DeviceState;
  sensor?: SensorType;
  period?: string;
  effect_mode?: "blink" | "auto_off" | "delayed";
  cycles?: number;
  on_ms?: number;
  off_ms?: number;
  delay_ms?: number;
  initial_state?: DeviceState;
  final_state?: DeviceState;
  restore?: boolean;
  scene?: "all_off" | "all_on" | "cozy" | "focus";
  /** MANAGE_RULE: what to do with the matched rule(s). */
  rule_action?: "delete" | "disable" | "enable";
  /** MANAGE_RULE: words used to find the rule (name, device or sensor). */
  rule_query?: string;
  /** QUERY_STATS: aggregate over the period. */
  stat?: "avg" | "min" | "max";
  reply?: string;
}

export interface IntentParseResult {
  parsed: ParsedIntent;
  source: "llm" | "fallback" | "fast";
  latencyMs: number;
}

function clampConfidence(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function normalizeTargets(raw: RawIntent, text: string): string[] {
  const source = raw.targets && raw.targets.length > 0 ? raw.targets : [];
  const values = source.length > 0 ? source : [raw.device ?? "", text];
  const targets: string[] = [];
  for (const value of values) {
    const normalized = value ? (normalizeDevice(value) ?? undefined) : undefined;
    if (normalized && !targets.includes(normalized)) targets.push(normalized);
  }
  return targets;
}

/** Cross-check and normalise a raw LLM intent against the utterance. */
function normalizeIntent(raw: RawIntent, text: string): ParsedIntent | null {
  // Prefer a device explicitly named in the utterance over the model field.
  const device = normalizeDevice(text) ?? (raw.device ? normalizeDevice(raw.device) : undefined);
  const state = raw.state ?? normalizeState(text);
  const sensor = raw.sensor ?? detectSensor(text);
  const period = raw.period && PERIODS.has(raw.period) ? raw.period : detectPeriod(text);
  const confidence = clampConfidence(raw.confidence, 0.6);

  switch (raw.intent) {
    case "DEVICE_CONTROL":
      if (!device || !state) return null;
      return { intent: "DEVICE_CONTROL", confidence, device, state, reply: raw.reply };

    case "MULTI_CONTROL": {
      if (!state) return null;
      const targets = normalizeTargets(raw, text);
      if (targets.length === 0) return null;
      if (targets.length === 1) {
        return { intent: "DEVICE_CONTROL", confidence, device: targets[0], state, reply: raw.reply };
      }
      return { intent: "MULTI_CONTROL", confidence, devices: targets, state, reply: raw.reply };
    }

    case "TOGGLE": {
      const target = device ?? normalizeTargets(raw, text)[0];
      if (!target) return null;
      return { intent: "TOGGLE", confidence, device: target, reply: raw.reply };
    }

    case "TIMED_ACTION": {
      const target = device ?? normalizeTargets(raw, text)[0];
      const delayMs = raw.delay_ms;
      if (!target || delayMs === undefined) return null;
      const finalState: DeviceState | undefined = raw.final_state ?? (state === "ON" ? "OFF" : state);
      if (!finalState) return null;
      return {
        intent: "TIMED_ACTION",
        confidence,
        device: target,
        delay_ms: Math.min(86_400_000, Math.max(1000, Math.round(delayMs))),
        initial_state: raw.initial_state,
        final_state: finalState,
        reply: raw.reply,
      };
    }

    case "TIMED_EFFECT": {
      const mode = raw.effect_mode ?? "blink";
      if (mode !== "blink") {
        // auto_off/delayed from the LLM is still a timed action.
        if (raw.delay_ms !== undefined) {
          return {
            intent: "TIMED_ACTION",
            confidence,
            device: device ?? "all_lights",
            delay_ms: raw.delay_ms,
            initial_state: raw.initial_state,
            final_state: raw.final_state ?? "OFF",
            reply: raw.reply,
          };
        }
        return null;
      }
      const allLights = /\ball\s+(?:the\s+)?lights?\b/i.test(text) || /\bthe\s+lights\b/i.test(text);
      return {
        intent: "TIMED_EFFECT",
        confidence,
        device: allLights ? "all_lights" : (device ?? "all_lights"),
        effect_mode: "blink",
        cycles: raw.cycles ?? 3,
        on_ms: raw.on_ms ?? 1000,
        off_ms: raw.off_ms ?? 1000,
        restore: true,
        reply: raw.reply,
      };
    }

    case "ROOM_STATUS":
      return { intent: "ROOM_STATUS", confidence, reply: raw.reply };
    case "DEVICE_STATUS": {
      if (!device) return { intent: "ROOM_STATUS", confidence, reply: raw.reply };
      return { intent: "DEVICE_STATUS", confidence, device, reply: raw.reply };
    }
    case "SCENE":
      if (!raw.scene) return null;
      return { intent: "SCENE", confidence, scene: raw.scene, reply: raw.reply };
    case "CANCEL_EFFECT":
      return { intent: "CANCEL_EFFECT", confidence, device, reply: raw.reply };
    case "HELP":
      return { intent: "HELP", confidence, reply: raw.reply };

    case "QUERY_SENSOR":
      if (!sensor || !SENSORS.includes(sensor)) return null;
      return { intent: "QUERY_SENSOR", confidence, sensor, reply: raw.reply };
    case "QUERY_HISTORY":
      return { intent: "QUERY_HISTORY", confidence, device, period, reply: raw.reply };
    case "EXPLAIN_ACTION":
      return { intent: "EXPLAIN_ACTION", confidence, device, reply: raw.reply };
    case "CREATE_AUTOMATION":
      return { intent: "CREATE_AUTOMATION", confidence, device, reply: raw.reply };
    case "LIST_RULES":
      return { intent: "LIST_RULES", confidence };
    case "MANAGE_RULE":
      if (!raw.rule_action) return null;
      return { intent: "MANAGE_RULE", confidence, rule_action: raw.rule_action, rule_query: raw.rule_query ?? text };
    case "QUERY_STATS":
      if (!sensor || !SENSORS.includes(sensor)) return null;
      return { intent: "QUERY_STATS", confidence, sensor, period, stat: raw.stat ?? "avg" };
    case "CHAT":
      // The model's own reply is ignored: CHAT replies come from the chat path.
      return { intent: "CHAT", confidence: Math.max(confidence, 0.6) };
    case "UNKNOWN":
    default:
      return {
        intent: "UNKNOWN",
        confidence,
        reply:
          raw.reply ??
          "I can switch or toggle devices, read sensors and room status, turn things on then off after a delay, blink lights, create automations, explain decisions, and cancel timers.",
      };
  }
}

const EXPLAIN_PATTERN = /^(?:why|how come|explain|what caused|what made)\b|\bwhy (?:did|was|is)\b/i;

/**
 * True when the utterance clearly does not ask the home to do anything. Keeps
 * greetings/opinions/questions out of the intent model (they are answered by
 * the chat model directly), while every device/action word still goes through
 * the deterministic parser or the intent model.
 */
function looksConversational(text: string): boolean {
  const value = text.toLowerCase();
  if (value.length > 220) return false;
  if (
    /\b(?:light|lights|lamp|lamps|fan|light[123]|ceiling|desk|ambient|turn|switch|toggle|blink|flash|timer|delay|automation|automations|rule|rules|status|temperature|hot|cold|warm|dark|bright|dim|cozy|average|humidity|brightness|occupancy|motion|sensor|scene|everything|good night|explain|why)\b/.test(
      value,
    )
  ) {
    return false;
  }
  return true;
}

/**
 * Unambiguous utterances are handled instantly by the deterministic parser.
 * The LLM is kept for natural-language rules, explanations and anything
 * ambiguous — which is where it actually adds value.
 */
function isFastPathCandidate(parsed: ParsedIntent, text: string): boolean {
  if (!config.LLM_FAST_PATH) return false;
  if (text.length > 160) return false;
  switch (parsed.intent) {
    case "DEVICE_CONTROL":
      return Boolean(parsed.device && parsed.state);
    case "MULTI_CONTROL":
      return Boolean(parsed.devices?.length && parsed.state);
    case "TOGGLE":
      return Boolean(parsed.device);
    case "TIMED_ACTION":
      return Boolean(parsed.delay_ms && parsed.final_state);
    case "TIMED_EFFECT":
      return Boolean(parsed.effect_mode);
    case "ROOM_STATUS":
    case "DEVICE_STATUS":
    case "SCENE":
    case "CANCEL_EFFECT":
    case "HELP":
    case "CHAT":
      return true;
    case "QUERY_SENSOR":
      return Boolean(parsed.sensor);
    case "QUERY_HISTORY":
      return Boolean(parsed.period);
    case "LIST_RULES":
      return true;
    case "MANAGE_RULE":
      return Boolean(parsed.rule_action);
    case "QUERY_STATS":
      return Boolean(parsed.sensor && parsed.stat);
    case "CREATE_AUTOMATION":
      return parseRuleFallback(text) !== null;
    case "UNKNOWN":
      return isObviousRefusal(text);
    default:
      return false;
  }
}

/**
 * Parse one utterance into an intent. `signal` is optional: when supplied (the
 * streaming assistant passes the client-disconnect signal) it is forwarded to
 * the local model call so a cancelled request cancels the in-flight HTTP call.
 */
export async function parseUserIntent(text: string, signal?: AbortSignal): Promise<IntentParseResult> {
  const fallback: IntentParseResult = {
    parsed: parseIntentFallback(text) as ParsedIntent,
    source: "fallback",
    latencyMs: 0,
  };

  if (isFastPathCandidate(fallback.parsed, text)) {
    return { ...fallback, source: "fast" };
  }

  // "Why did X happen?" is unambiguous: skip the intent LLM call and let the
  // explainability service do the one LLM call it needs.
  if (EXPLAIN_PATTERN.test(text) && fallback.parsed.intent === "EXPLAIN_ACTION") {
    return fallback;
  }

  // Everything that mentions a device, an action, a sensor, a timer or a rule
  // belongs to the LLM intent parser or the deterministic fallback. Anything
  // else (small talk, general questions) goes straight to the chat model: one
  // model call instead of two, so "tell me a joke" does not wait twice.
  if (looksConversational(text)) {
    return { parsed: { intent: "CHAT", confidence: 0.7 }, source: "fast", latencyMs: 0 };
  }

  if (!shouldUseLlm()) return fallback;

  try {
    // The fast model is ~3x quicker on this CPU; the compact prompt and a
    // small output budget keep the interactive parse around 1-3 s warm.
    const result = await ollamaJson({
      model: config.OLLAMA_FAST_MODEL,
      system: INTENT_SYSTEM_PROMPT,
      user: text,
      schema: intentSchema,
      numPredict: 80,
      timeoutMs: config.LLM_INTENT_TIMEOUT_MS,
      signal,
    });
    const normalized = normalizeIntent(result.data, text);
    if (!normalized) {
      logger.warn({ raw: result.data }, "LLM intent missing required fields - using fallback");
      return { ...fallback, latencyMs: result.latencyMs };
    }
    return { parsed: normalized, source: "llm", latencyMs: result.latencyMs };
  } catch (err) {
    // A caller abort is deliberate; do not degrade to the deterministic parser
    // (the streaming route must stop, not execute a guessed fallback intent).
    if (signal?.aborted) throw err;
    logger.warn({ err }, "LLM intent parsing failed - using fallback");
    return { ...fallback, latencyMs: 0 };
  }
}
