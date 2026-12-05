import {
  isDeviceName,
  type AssistantIntentDto,
  type AssistantPhase,
  type DeviceName,
  type DeviceState,
  type IntentKind,
  type SensorLatestDto,
} from "@smarthome/shared";
import { config } from "../config";
import { rows } from "../db/mysql";
import { AppError } from "../errors";
import { logger } from "../logger";
import { sendCommand } from "../services/actionService";
import { automationEngine } from "../services/automationEngine";
import { deviceStore } from "../services/deviceStore";
import {
  cancelActiveEffect,
  getActiveEffect,
  startBlinkEffect,
  startTimedAction,
} from "../services/effectService";
import { fetchActionDetail } from "../services/historyService";
import { createRule } from "../services/ruleService";
import { sensorStore } from "../services/sensorStore";
import { getConversation, rememberConversation } from "../services/conversationService";
import { recordAssistant, recordAssistantError, recordClarification } from "../services/metricsService";
import { explainQuestion } from "./explainService";
import { ollamaChat, shouldUseLlm } from "./ollama";
import { CHAT_SYSTEM_PROMPT } from "./prompts";
import { parseUserIntent, type ParsedIntent } from "./intent";
import { describeRule, parseRuleText } from "./ruleParser";
import { localTime, parseExplicitTimeRange, parsePeriodToRange } from "./timeUtils";

const capitalize = (value: string): string => value.charAt(0).toUpperCase() + value.slice(1);
const targetLabel = (target: string): string => (target === "all_lights" ? "all the lights" : target);

const DEVICE_LABELS: Record<string, string> = {
  light1: "ceiling light",
  light2: "desk lamp",
  light3: "ambient light",
  fan: "fan",
};

const ALL_DEVICES: DeviceName[] = ["light1", "light2", "light3", "fan"];

function friendly(device: string): string {
  return DEVICE_LABELS[device] ?? targetLabel(device);
}

function deviceStateText(device: string): string {
  return `${friendly(device)} is ${deviceStore.get(device)?.state === "ON" ? "on" : "off"}`;
}

function sensorReply(sensor: string, latest: SensorLatestDto): string {
  const stale = latest.stale ? " The reading is a little old, though." : "";
  const valueText = (value: number | null, unit: string): string | null =>
    value === null ? null : `${value} ${unit}`.trim();
  switch (sensor) {
    case "temperature": {
      const text = valueText(latest.temperature, "degrees Celsius");
      return text ? `The current room temperature is ${text}.${stale}` : "I don't have a temperature reading yet.";
    }
    case "humidity": {
      const text = valueText(latest.humidity, "percent humidity");
      return text ? `The current humidity is ${text}.${stale}` : "I don't have a humidity reading yet.";
    }
    case "brightness": {
      const text = valueText(latest.brightness, "ADC raw brightness");
      return text ? `The raw brightness is ${text}.${stale}` : "I don't have a brightness reading yet.";
    }
    case "occupancy": {
      if (latest.occupancy === null) return "I don't have an occupancy reading yet.";
      return latest.occupancy ? `Yes, someone is in the room.${stale}` : `The room is empty right now.${stale}`;
    }
    case "distance": {
      return "There is no distance sensor on this hardware — brightness, temperature, humidity and motion are the recorded sensors.";
    }
    default:
      return "I can report temperature, humidity, brightness or occupancy.";
  }
}

/* --------------------------------------------------------------- room status */

function effectSummary(): string | null {
  const effect = getActiveEffect();
  if (!effect) return null;
  if (effect.mode === "blink") {
    return `A blink effect is running on ${friendly(effect.target)} (${effect.cycles ?? 0} blinks).`;
  }
  const seconds = Math.round((effect.delay_ms ?? 0) / 1000);
  return `A timer is running: ${friendly(effect.target)} will be ${String(effect.final_state ?? "OFF").toLowerCase()} in about ${seconds} seconds.`;
}

function roomStatus() {
  const latest = sensorStore.toDto();
  const sentences: string[] = [];
  const sensorParts: string[] = [];
  if (latest.temperature !== null) sensorParts.push(`${latest.temperature} °C`);
  if (latest.humidity !== null) sensorParts.push(`${latest.humidity}% humidity`);
  if (latest.brightness !== null) sensorParts.push(`raw brightness ${latest.brightness} ADC`);
  if (latest.occupancy !== null) sensorParts.push(latest.occupancy ? "the room is occupied" : "the room is empty");
  if (sensorParts.length > 0) {
    sentences.push(`It is ${sensorParts.join(", ")}${latest.stale ? " (readings a little old)" : ""}.`);
  } else {
    sentences.push("I don't have any sensor readings yet.");
  }

  const devices = deviceStore.list();
  const deviceText = devices.map((device) => `${DEVICE_LABELS[device.device] ?? device.name} ${device.state.toLowerCase()}`).join(", ");
  sentences.push(`Devices: ${deviceText}.`);

  const off = devices.filter((device) => device.state === "OFF").map((device) => device.device);
  const on = devices.filter((device) => device.state === "ON").map((device) => device.device);
  if (on.length === 0) sentences.push("Everything is off right now.");
  else if (off.length === 0) sentences.push("Everything is on right now.");
  else sentences.push(`${on.map(friendly).join(" and ")} ${on.length === 1 ? "is" : "are"} on.`);

  const effect = effectSummary();
  if (effect) sentences.push(effect);
  return {
    reply: sentences.join(" "),
    data: { sensors: latest, devices, active_effect: getActiveEffect() },
  };
}

/* -------------------------------------------------------------- conversation */

/** Compact room facts for the conversational model (kept tiny for CPU speed). */
function chatContextLine(): string {
  const latest = sensorStore.toDto();
  const parts: string[] = [];
  if (latest.temperature !== null) parts.push(`temperature ${latest.temperature} C`);
  if (latest.humidity !== null) parts.push(`humidity ${latest.humidity}%`);
  if (latest.brightness !== null) parts.push(`raw brightness ${latest.brightness} ADC`);
  if (latest.occupancy !== null) parts.push(latest.occupancy ? "room occupied" : "room empty");
  const devices = deviceStore
    .list()
    .map((device) => `${friendly(device.device)} ${device.state.toLowerCase()}`)
    .join(", ");
  const effect = effectSummary();
  return `${parts.length > 0 ? parts.join(", ") : "no sensor readings yet"}. Devices: ${devices}.${effect ? ` ${effect}` : ""}`;
}

/** Keep a conversational reply within one or two speakable sentences. */
function sanitizeChatReply(raw: string): string | null {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s*(?:assistant|griha)\s*:\s*/i, "")
    .replace(/[*_#>`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'"]|["'"]$/g, "")
    .trim();
  if (cleaned.length === 0) return null;
  return cleaned.length > 320 ? `${cleaned.slice(0, 317).trimEnd()}...` : cleaned;
}

function fallbackChatReply(): string {
  const latest = sensorStore.toDto();
  const on = deviceStore
    .list()
    .filter((device) => device.state === "ON")
    .map((device) => friendly(device.device));
  const temperature = latest.temperature !== null ? `${latest.temperature} °C` : "no temperature reading";
  const lights = on.length > 0 ? `${on.join(" and ")} on` : "everything off";
  return `I'm right here — it's ${temperature} and ${lights}. I can switch the lights or fan, read the sensors, set a timer, or explain a decision. What would you like?`;
}

/**
 * Natural answer for greetings, small talk and anything that is not a home
 * command. Uses the small fast model with a tight output budget; falls back to
 * a contextual sentence when the model is down or too slow.
 */
async function generateChatReply(text: string, signal?: AbortSignal): Promise<string> {
  const fallback = fallbackChatReply();
  if (!shouldUseLlm()) return fallback;
  try {
    const result = await ollamaChat({
      model: config.OLLAMA_FAST_MODEL,
      system: CHAT_SYSTEM_PROMPT,
      user: `ROOM CONTEXT: ${chatContextLine()}\n\nUSER: ${text}`,
      json: false,
      temperature: 0.4,
      numPredict: 80,
      timeoutMs: config.LLM_CHAT_TIMEOUT_MS,
      signal,
    });
    return sanitizeChatReply(result.content) ?? fallback;
  } catch (err) {
    if (signal?.aborted) throw err;
    logger.warn({ err }, "Chat model failed - using contextual fallback");
    return fallback;
  }
}

/**
 * Build the spoken reply for a command from what actually happened. The boards
 * can be offline or the MQTT link down; saying "turning it on" in that case is
 * a lie, so the reply reports the real status instead.
 */
function commandOutcomeReply(
  execution: CommandExecution,
  requested: string,
  state: DeviceState,
): string {
  const offline = execution.outcomes.filter((outcome) => outcome.error_code === "DEVICE_OFFLINE");
  if (offline.length > 0) {
    const labels = offline.map((outcome) => friendly(outcome.device));
    const names =
      labels.length > 1 ? `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}` : labels[0];
    return `I couldn't reach the board for the ${names} — it's offline, so the command was not confirmed. I'll be ready to try again once it reconnects.`;
  }
  if (execution.outcomes.some((outcome) => outcome.error_code === "MQTT_OFFLINE")) {
    return "I couldn't reach the MQTT broker, so the command wasn't sent.";
  }
  if (execution.deduped) {
    return `${capitalize(requested)} is already ${state.toLowerCase()}.`;
  }
  return `Turning ${state === "ON" ? "on" : "off"} ${requested}.`;
}

/* ------------------------------------------------------------- command helper */

interface CommandExecution {
  outcomes: Awaited<ReturnType<typeof sendCommand>>["outcomes"];
  actions: NonNullable<AssistantIntentDto["action"]>[];
  deduped: boolean;
}

async function executeCommands(
  targets: string[],
  state: DeviceState,
  reason: Record<string, unknown>,
): Promise<CommandExecution> {
  const outcomes: CommandExecution["outcomes"] = [];
  for (const target of targets) {
    const result = await sendCommand({
      target,
      state,
      source: "llm",
      reasonContext: { requested_via: "assistant", ...reason },
    });
    outcomes.push(...result.outcomes);
  }
  const actions: NonNullable<AssistantIntentDto["action"]>[] = [];
  for (const outcome of outcomes) {
    if (outcome.action_id === undefined || outcome.deduped) continue;
    const detail = await fetchActionDetail(outcome.action_id);
    if (detail?.action) actions.push(detail.action);
  }
  const deduped = outcomes.length > 0 && outcomes.every((outcome) => outcome.deduped);
  return { outcomes, actions, deduped };
}

function rememberTargets(
  sessionId: string | undefined,
  intentKind: IntentKind,
  text: string,
  targets: DeviceName[],
): void {
  rememberConversation(sessionId, {
    lastDevices: targets,
    lastIntent: intentKind,
    lastText: text,
  });
}

/* ------------------------------------------------------- follow-up resolution */

function parseDelayFromText(text: string): number | null {
  const match = /(?:after|in)\s+(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m)\b/.exec(text);
  if (!match) return null;
  const amount = Number.parseInt(match[1] ?? "", 10);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = match[2] ?? "s";
  const ms = unit.startsWith("m") ? amount * 60_000 : amount * 1_000;
  return Math.min(300_000, Math.max(1_000, ms));
}

interface FollowUp {
  parsed: ParsedIntent;
  source: "fast";
}

/** Resolve "turn it off", "do that again" etc. using the session memory. */
function resolveFollowUp(text: string, sessionId: string | undefined, depth: number): FollowUp | { repeat: string } | null {
  if (depth > 0) return null;
  const conversation = getConversation(sessionId);
  if (!conversation) return null;

  const cleaned = text.toLowerCase().trim().replace(/[.!?]+$/g, "");
  if (
    /^(?:please\s+)?(?:do (?:that|it) again|repeat (?:that|it)|again)$/.test(cleaned) &&
    conversation.lastText
  ) {
    return { repeat: conversation.lastText };
  }

  if (!/\b(?:it|that|them|those)\b/.test(cleaned) || conversation.lastDevices.length === 0) return null;
  const turn = /^(?:please\s+)?(?:turn|switch|put)\s+(?:it|that|them|those)\s+(on|off)\b(.*)$/.exec(cleaned);
  if (!turn) return null;

  const state: DeviceState = (turn[1] ?? "off").toUpperCase() === "ON" ? "ON" : "OFF";
  const tail = turn[2] ?? "";
  const delayMs = parseDelayFromText(tail);
  const label = conversation.lastDevices.map(friendly).join(" and ");
  if (delayMs !== null) {
    const target = conversation.lastDevices.length === 1 ? conversation.lastDevices[0]! : "all_lights";
    return {
      parsed: {
        intent: "TIMED_ACTION",
        confidence: 0.9,
        device: target,
        delay_ms: delayMs,
        final_state: state,
        reply: `I'll turn ${label} ${state === "ON" ? "on" : "off"} in ${Math.round(delayMs / 1000)} seconds.`,
      },
      source: "fast",
    };
  }
  if (conversation.lastDevices.length === 1) {
    return {
      parsed: {
        intent: "DEVICE_CONTROL",
        confidence: 0.9,
        device: conversation.lastDevices[0],
        state,
        reply: `Turning ${state === "ON" ? "on" : "off"} ${label}.`,
      },
      source: "fast",
    };
  }
  return {
    parsed: {
      intent: "MULTI_CONTROL",
      confidence: 0.9,
      devices: [...conversation.lastDevices],
      state,
      reply: `Turning ${state === "ON" ? "on" : "off"} ${label}.`,
    },
    source: "fast",
  };
}

/* ------------------------------------------------------------- activity summary */

interface ActivitySummary {
  reply: string;
  data: Record<string, unknown>;
}

async function summarizeActivity(text: string, period?: string): Promise<ActivitySummary> {
  const explicit = parseExplicitTimeRange(text);
  const range = explicit ?? parsePeriodToRange(period ?? "last_hour");

  const eventRows = await rows<{ event_type: string; count: number | string }>(
    `SELECT event_type, COUNT(*) AS count
       FROM events
      WHERE occurred_at >= ? AND occurred_at < ?
      GROUP BY event_type`,
    [range.from, range.to],
  );
  const actionRows = await rows<{
    total: number | string;
    on_count: number | string;
    automated: number | string;
  }>(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(new_state = 'ON'), 0) AS on_count,
            COALESCE(SUM(triggered_by = 'automation'), 0) AS automated
       FROM device_actions
      WHERE requested_at >= ? AND requested_at < ?`,
    [range.from, range.to],
  );
  const recent = await rows<{ occurred_at: Date; event_type: string; description: string }>(
    `SELECT occurred_at, event_type, description
       FROM events
      WHERE occurred_at >= ? AND occurred_at < ?
      ORDER BY occurred_at DESC
      LIMIT 4`,
    [range.from, range.to],
  );

  const counts = new Map<string, number>();
  let totalEvents = 0;
  for (const row of eventRows) {
    const count = Number(row.count);
    counts.set(row.event_type, count);
    totalEvents += count;
  }
  const totalActions = Number(actionRows[0]?.total ?? 0);
  const automated = Number(actionRows[0]?.automated ?? 0);
  const motion = counts.get("motion") ?? 0;
  const touch = counts.get("touch") ?? 0;

  const inLabel = /^last|^today|^yesterday/.test(range.label)
    ? `for ${range.label}`
    : `around ${localTime(range.from)}`;
  let reply: string;
  if (totalEvents === 0 && totalActions === 0) {
    reply = `I don't have any recorded activity ${inLabel}.`;
  } else {
    const recentText =
      recent[0] !== undefined
        ? ` The latest was "${recent[0].description}" at ${localTime(new Date(recent[0].occurred_at))}.`
        : "";
    reply =
      `In ${range.label} I recorded ${totalEvents} events and ${totalActions} device commands.` +
      ` There were ${motion} motion events, ${touch} touch inputs and ${automated} automation-triggered actions.` +
      recentText;
  }

  return {
    reply,
    data: {
      period: range.label,
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      event_counts: Object.fromEntries(counts),
      device_commands: totalActions,
      automation_actions: automated,
      recent_events: recent.map((event) => ({
        occurred_at: event.occurred_at.toISOString(),
        event_type: event.event_type,
        description: event.description,
      })),
    },
  };
}

export interface AutomationFromTextResult {
  rule: Awaited<ReturnType<typeof createRule>>;
  reply: string;
  parser: "llm" | "fallback" | "fast";
  latencyMs: number;
}

/** Shared by POST /api/assistant/rule and the CREATE_AUTOMATION intent. */
export async function createAutomationFromText(text: string): Promise<AutomationFromTextResult> {
  let parsed;
  try {
    parsed = await parseRuleText(text);
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw AppError.unprocessable(
      "I couldn't turn that into an automation rule. Try: turn on the lights when someone enters the room and it is dark.",
      "RULE_PARSE_FAILED",
    );
  }
  const rule = await createRule(parsed.rule, {
    source: parsed.source === "llm" ? "llm" : "user",
    createdBy: 1,
  });
  await automationEngine.reload();
  return {
    rule,
    reply: describeRule(rule),
    parser: parsed.source,
    latencyMs: parsed.latencyMs,
  };
}

const HELP_REPLY =
  "I can switch or toggle the lights and fan, turn something on and off after a delay, blink lights, " +
  "read the sensors or the whole room status, create automations, explain why something happened, " +
  "run scenes like \"good night\", and cancel timers. Just ask in plain language — for example " +
  "\"turn on the desk lamp and turn it off after 10 seconds\".";

/** Progress callback for the SSE assistant route; omitted by existing callers. */
export type AssistantPhaseHandler = (phase: AssistantPhase) => void;

/**
 * Parse and execute one utterance. `onPhase` is an optional progress hook used
 * by POST /api/assistant/stream: it reports "understanding" before the intent
 * is parsed, "executing" once the intent is known and about to run, and
 * "explaining" before the slow LLM explainability path. `signal` is optional
 * and carries the client-disconnect signal from the SSE route through every
 * slow step (intent model call, explain model call, repeated utterances) so a
 * cancelled request is actually cancelled and never produces a reply.
 */
export async function handleAssistantUtterance(
  rawText: string,
  sessionId?: string,
  depth = 0,
  onPhase?: AssistantPhaseHandler,
  signal?: AbortSignal,
): Promise<AssistantIntentDto> {
  const started = Date.now();
  const text = rawText.trim().slice(0, 500);
  if (text.length === 0) throw AppError.badRequest("text must not be empty");
  signal?.throwIfAborted();

  onPhase?.("understanding");
  const followUp = resolveFollowUp(text, sessionId, depth);
  if (followUp && "repeat" in followUp) {
    // The nested call re-runs the whole pipeline; keep its phases quiet so the
    // client sees one continuous understanding -> reply sequence.
    const repeated = await handleAssistantUtterance(followUp.repeat, sessionId, depth + 1, undefined, signal);
    return { ...repeated, latency_ms: Date.now() - started };
  }

  const parsedResult = followUp ?? (await parseUserIntent(text, signal));
  // The model call rejects on abort, but a fast/cached parse can race the
  // cancellation: never execute a command the client already gave up on.
  signal?.throwIfAborted();
  const { parsed, source } = parsedResult;
  const parseLatency = "latencyMs" in parsedResult ? parsedResult.latencyMs : 0;
  const intent: AssistantIntentDto = {
    intent: parsed.intent,
    confidence: parsed.confidence,
    reply: "",
    source,
  };

  const COMMAND_INTENTS = new Set<IntentKind>([
    "DEVICE_CONTROL",
    "MULTI_CONTROL",
    "TOGGLE",
    "TIMED_ACTION",
    "TIMED_EFFECT",
    "SCENE",
  ]);
  if (
    config.LLM_MIN_ACTION_CONFIDENCE > 0 &&
    source === "llm" &&
    parsed.confidence < config.LLM_MIN_ACTION_CONFIDENCE &&
    COMMAND_INTENTS.has(parsed.intent)
  ) {
    recordClarification();
    intent.reply =
      "I'm not completely sure I understood that. Could you say it again with the device and the action you want?";
    intent.latency_ms = Date.now() - started;
    return intent;
  }

  const conversation = getConversation(sessionId);
  const rememberedTargets = (): DeviceName[] => {
    if (parsed.intent === "DEVICE_CONTROL" || parsed.intent === "TOGGLE" || parsed.intent === "TIMED_ACTION") {
      return parsed.device && isDeviceName(parsed.device) ? [parsed.device] : (conversation?.lastDevices ?? []);
    }
    if (parsed.intent === "MULTI_CONTROL") {
      return (parsed.devices ?? []).filter((device): device is DeviceName => isDeviceName(device));
    }
    if (parsed.intent === "TIMED_EFFECT") {
      return parsed.device && isDeviceName(parsed.device) ? [parsed.device] : ["light1", "light2", "light3"];
    }
    if (parsed.intent === "SCENE") return [...ALL_DEVICES];
    return conversation?.lastDevices ?? [];
  };

  // The intent is parsed and not blocked by a clarification, so execution (a
  // command, effect, query or explanation) is about to start.
  onPhase?.("executing");
  try {
    switch (parsed.intent) {
      case "DEVICE_CONTROL": {
        if (!parsed.device) {
          recordClarification();
          intent.reply = "Which device should I switch? For example: turn on the desk lamp.";
          break;
        }
        if (!parsed.state) {
          recordClarification();
          intent.reply = `Should I turn ${targetLabel(parsed.device)} on or off?`;
          break;
        }
        const state = parsed.state as DeviceState;
        const execution = await executeCommands([parsed.device], state, { intent: "DEVICE_CONTROL" });
        intent.device = isDeviceName(parsed.device) ? parsed.device : "all_lights";
        intent.state = state;
        intent.reply = commandOutcomeReply(execution, friendly(parsed.device), state);
        intent.action = execution.actions[0] ?? null;
        intent.data = { results: execution.outcomes, parse_latency_ms: parseLatency };
        break;
      }

      case "MULTI_CONTROL": {
        if (!parsed.devices || parsed.devices.length === 0) {
          recordClarification();
          intent.reply = "Which devices should I switch?";
          break;
        }
        if (!parsed.state) {
          recordClarification();
          intent.reply = "Should I turn those devices on or off?";
          break;
        }
        const state = parsed.state as DeviceState;
        // all_lights already covers the individual lights; drop duplicates.
        const targets = parsed.devices.includes("all_lights")
          ? parsed.devices.filter((device) => device === "all_lights" || device === "fan")
          : parsed.devices;
        const execution = await executeCommands(targets, state, { intent: "MULTI_CONTROL" });
        intent.state = state;
        intent.devices = targets.filter((device): device is DeviceName => isDeviceName(device));
        intent.reply = commandOutcomeReply(execution, targets.map(friendly).join(" and "), state);
        intent.action = execution.actions[0] ?? null;
        intent.data = { results: execution.outcomes, actions: execution.actions, parse_latency_ms: parseLatency };
        break;
      }

      case "TOGGLE": {
        const target = parsed.device ?? conversation?.lastDevices[0];
        if (!target) {
          recordClarification();
          intent.reply = "Which device should I toggle?";
          break;
        }
        const current = deviceStore.get(target)?.state ?? "OFF";
        const state: DeviceState = current === "ON" ? "OFF" : "ON";
        const execution = await executeCommands([target], state, { intent: "TOGGLE" });
        intent.device = isDeviceName(target) ? target : "all_lights";
        intent.state = state;
        intent.reply = commandOutcomeReply(execution, friendly(target), state).replace(
          /^Turning/,
          "Toggling",
        );
        intent.action = execution.actions[0] ?? null;
        intent.data = { results: execution.outcomes, parse_latency_ms: parseLatency };
        break;
      }

      case "TIMED_ACTION": {
        const target = parsed.device ?? conversation?.lastDevices[0] ?? "all_lights";
        const delayMs = parsed.delay_ms;
        if (!delayMs) {
          recordClarification();
          intent.reply = "How long should the delay be? For example: turn it off after 10 seconds.";
          break;
        }
        const finalState = parsed.final_state ?? "OFF";
        const effect = await startTimedAction({
          target,
          delay_ms: delayMs,
          initial_state: parsed.initial_state ?? null,
          final_state: finalState,
          source: "llm",
        });
        intent.effect = effect;
        intent.device = isDeviceName(target) ? target : "all_lights";
        const targetOffline = deviceStore.get(target)?.online === false;
        const timerNote = targetOffline
          ? " The board is offline right now, so it may not confirm."
          : "";
        intent.reply = (parsed.reply ?? `Setting a timer for ${targetLabel(target)}.`) + timerNote;
        intent.data = { effect_id: effect.effect_id, parse_latency_ms: parseLatency };
        break;
      }

      case "TIMED_EFFECT": {
        const effect = await startBlinkEffect({
          device: parsed.device ?? "all_lights",
          cycles: parsed.cycles,
          on_ms: parsed.on_ms,
          off_ms: parsed.off_ms,
          restore: parsed.restore ?? true,
          source: "llm",
        });
        intent.effect = effect;
        intent.device =
          effect.target === "all_lights"
            ? "all_lights"
            : isDeviceName(effect.target)
              ? effect.target
              : undefined;
        const label = effect.target === "all_lights" ? "all the lights" : effect.target;
        intent.reply = `Blinking ${label} ${effect.cycles ?? 0} time${effect.cycles === 1 ? "" : "s"} (${
          (effect.on_ms ?? 0) / 1000
        }s on / ${(effect.off_ms ?? 0) / 1000}s off). I will restore the previous state afterwards.`;
        intent.data = { effect_id: effect.effect_id, parse_latency_ms: parseLatency };
        break;
      }

      case "ROOM_STATUS": {
        const status = roomStatus();
        intent.reply = status.reply;
        intent.data = { ...status.data, parse_latency_ms: parseLatency };
        break;
      }

      case "DEVICE_STATUS": {
        const target = parsed.device ?? conversation?.lastDevices[0];
        if (!target) {
          const status = roomStatus();
          intent.reply = status.reply;
          intent.data = { ...status.data, parse_latency_ms: parseLatency };
          break;
        }
        const entry = deviceStore.get(target);
        intent.device = isDeviceName(target) ? target : "all_lights";
        intent.state = entry?.state ?? "OFF";
        intent.reply = `${capitalize(targetLabel(target))} is ${
          entry?.state === "ON" ? "on" : "off"
        }${entry && !entry.online ? " (offline - last known state)" : ""}.`;
        intent.data = { device: target, state: entry?.state ?? null, online: entry?.online ?? false, parse_latency_ms: parseLatency };
        break;
      }

      case "SCENE": {
        const scene = parsed.scene ?? "all_off";
        const state: DeviceState = scene === "all_on" ? "ON" : "OFF";
        const execution = await executeCommands(["all_lights", "fan"], state, { intent: "SCENE", scene });
        intent.state = state;
        intent.devices = [...ALL_DEVICES];
        const base =
          scene === "all_on"
            ? "Turning everything on."
            : /good\s*night|night|bed|sleep/i.test(text)
              ? "Good night — turning everything off."
              : "Turning everything off.";
        const sceneOffline = execution.outcomes.filter((outcome) => outcome.error_code === "DEVICE_OFFLINE");
        intent.reply =
          sceneOffline.length > 0
            ? `${base.slice(0, -1)} (the board is offline, so it may not confirm).`
            : base;
        intent.action = execution.actions[0] ?? null;
        intent.data = { scene, results: execution.outcomes, parse_latency_ms: parseLatency };
        break;
      }

      case "CANCEL_EFFECT": {
        const { cancelled, effect } = cancelActiveEffect();
        // finalisation runs asynchronously (restore/logging); give it a moment so
        // an immediately following timer does not hit EFFECT_BUSY.
        for (let attempt = 0; attempt < 20 && getActiveEffect() !== null; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        intent.reply = cancelled
          ? `Cancelled the ${effect?.mode === "blink" ? "blink effect" : "timer"} on ${friendly(effect?.target ?? "")}.`
          : "There is no timer or blink effect running.";
        intent.data = { cancelled, effect, parse_latency_ms: parseLatency };
        break;
      }

      case "HELP": {
        intent.reply = HELP_REPLY;
        intent.data = { parse_latency_ms: parseLatency };
        break;
      }

      case "QUERY_SENSOR": {
        const latest = sensorStore.toDto();
        const sensor = parsed.sensor ?? "temperature";
        intent.reply = sensorReply(sensor, latest);
        intent.data = { sensor, latest, parse_latency_ms: parseLatency };
        break;
      }

      case "QUERY_HISTORY": {
        const summary = await summarizeActivity(text, parsed.period);
        intent.reply = summary.reply;
        intent.data = { ...summary.data, parse_latency_ms: parseLatency };
        break;
      }

      case "EXPLAIN_ACTION": {
        onPhase?.("explaining");
        const result = await explainQuestion({
          question: text,
          deviceHint: parsed.device && parsed.device !== "all_lights" ? parsed.device : undefined,
          signal,
        });
        intent.reply = result.answer;
        intent.device = parsed.device === "all_lights" ? "all_lights" : parsed.device && isDeviceName(parsed.device) ? parsed.device : undefined;
        intent.data = { evidence: result.evidence, explain_source: result.source };
        break;
      }

      case "CREATE_AUTOMATION": {
        const created = await createAutomationFromText(text);
        intent.rule = created.rule;
        intent.reply = created.reply;
        intent.data = { parser: created.parser, parse_latency_ms: parseLatency };
        break;
      }

      case "CHAT": {
        // Simple social talk is answered instantly by the deterministic parser;
        // everything else gets a short natural reply from the fast model.
        intent.reply =
          source === "fast" && parsed.reply ? parsed.reply : await generateChatReply(text, signal);
        intent.data = { chat: true, deterministic: source === "fast" };
        break;
      }

      case "UNKNOWN":
      default: {
        // A security refusal reaches this branch through the fast path with a
        // ready reply and must stay UNKNOWN (it is a refusal, not small talk).
        const isSecurityRefusal = source === "fast" && Boolean(parsed.reply);
        intent.reply = isSecurityRefusal ? (parsed.reply ?? "") : await generateChatReply(text, signal);
        if (!isSecurityRefusal) {
          // A natural conversational answer is a chat, not an "unknown" result:
          // label it correctly so the UI does not show 0% confidence.
          intent.intent = "CHAT";
          if (intent.confidence < 0.6) intent.confidence = 0.6;
        }
        intent.data = { chat: !isSecurityRefusal };
        break;
      }
    }
  } catch (err) {
    // Cancellation is expected control flow: let the route stop quietly
    // instead of recording an assistant failure / wrapping it in an AppError.
    if (signal?.aborted) throw err;
    recordAssistantError(parsed.intent);
    if (err instanceof AppError) throw err;
    logger.error({ err, intent: parsed.intent }, "Assistant intent execution failed");
    throw AppError.serviceUnavailable(
      "I understood you but could not complete that action right now.",
      "ASSISTANT_FAILED",
    );
  }

  const rememberable = !["UNKNOWN", "HELP", "CANCEL_EFFECT", "CHAT"].includes(parsed.intent);
  if (rememberable) {
    rememberTargets(sessionId, parsed.intent, text, rememberedTargets());
  }

  intent.latency_ms = Date.now() - started;
  recordAssistant({ intent: intent.intent, source: source as "llm" | "fallback" | "fast", latencyMs: intent.latency_ms });
  logger.info(
    {
      intent: intent.intent,
      source,
      latencyMs: intent.latency_ms,
      parseLatencyMs: parseLatency,
    },
    "Assistant handled utterance",
  );
  return intent;
}
