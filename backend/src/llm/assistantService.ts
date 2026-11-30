import {
  isDeviceName,
  type AssistantIntentDto,
  type DeviceState,
  type SensorLatestDto,
} from "@smarthome/shared";
import { rows } from "../db/mysql";
import { AppError } from "../errors";
import { logger } from "../logger";
import { sendCommand } from "../services/actionService";
import { automationEngine } from "../services/automationEngine";
import { fetchActionDetail } from "../services/historyService";
import { createRule } from "../services/ruleService";
import { startBlinkEffect } from "../services/effectService";
import { sensorStore } from "../services/sensorStore";
import { explainQuestion } from "./explainService";
import { parseUserIntent } from "./intent";
import { describeRule, parseRuleText } from "./ruleParser";
import { localTime, parseExplicitTimeRange, parsePeriodToRange } from "./timeUtils";

const capitalize = (value: string): string => value.charAt(0).toUpperCase() + value.slice(1);
const targetLabel = (target: string): string =>
  target === "all_lights" ? "all the lights" : target;

function sensorReply(sensor: string, latest: SensorLatestDto): string {
  const stale = latest.stale ? " The reading is a little old, though." : "";
  const valueText = (value: number | null, unit: string): string | null =>
    value === null ? null : `${value} ${unit}`.trim();
  switch (sensor) {
    case "temperature": {
      const text = valueText(latest.temperature, "degrees Celsius");
      return text
        ? `The current room temperature is ${text}.${stale}`
        : "I don't have a temperature reading yet.";
    }
    case "humidity": {
      const text = valueText(latest.humidity, "percent humidity");
      return text ? `The current humidity is ${text}.${stale}` : "I don't have a humidity reading yet.";
    }
    case "brightness": {
      const text = valueText(latest.brightness, "lux");
      return text ? `The room brightness is ${text}.${stale}` : "I don't have a brightness reading yet.";
    }
    case "occupancy": {
      if (latest.occupancy === null) return "I don't have an occupancy reading yet.";
      return latest.occupancy ? `Yes, someone is in the room.${stale}` : `The room is empty right now.${stale}`;
    }
    case "distance": {
      const text = valueText(latest.distance_cm, "centimetres away");
      return text ? `The nearest object is about ${text}.${stale}` : "I don't have a distance reading yet.";
    }
    default:
      return "I can report temperature, humidity, brightness, occupancy or distance.";
  }
}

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

export async function handleAssistantUtterance(rawText: string): Promise<AssistantIntentDto> {
  const started = Date.now();
  const text = rawText.trim().slice(0, 500);
  if (text.length === 0) throw AppError.badRequest("text must not be empty");

  const { parsed, source, latencyMs: parseLatency } = await parseUserIntent(text);
  const intent: AssistantIntentDto = {
    intent: parsed.intent,
    confidence: parsed.confidence,
    reply: "",
    source,
  };

  try {
    switch (parsed.intent) {
      case "DEVICE_CONTROL": {
        if (!parsed.device || !parsed.state) {
          throw AppError.unprocessable("I couldn't work out which device or state you meant.");
        }
        const state = parsed.state as DeviceState;
        const { outcomes } = await sendCommand({ target: parsed.device, state, source: "llm" });
        const executed = outcomes.filter((outcome) => !outcome.deduped && outcome.status !== "ERROR");
        const allDeduped = outcomes.length > 0 && outcomes.every((outcome) => outcome.deduped);
        intent.device = isDeviceName(parsed.device) ? parsed.device : "all_lights";
        intent.state = state;
        intent.reply = allDeduped
          ? `${capitalize(targetLabel(parsed.device))} is already ${state.toLowerCase()}.`
          : `Turning ${state === "ON" ? "on" : "off"} ${targetLabel(parsed.device)}.`;
        if (executed[0]?.action_id !== undefined) {
          const detail = await fetchActionDetail(executed[0].action_id);
          intent.action = detail?.action ?? null;
        }
        intent.data = { results: outcomes, parse_latency_ms: parseLatency };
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
        intent.reply = `Blinking ${label} ${effect.cycles} time${effect.cycles === 1 ? "" : "s"} (${effect.on_ms / 1000}s on / ${effect.off_ms / 1000}s off). I will restore the previous state afterwards.`;
        intent.data = { effect_id: effect.effect_id, parse_latency_ms: parseLatency };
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
        const result = await explainQuestion({
          question: text,
          deviceHint: parsed.device && parsed.device !== "all_lights" ? parsed.device : undefined,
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

      case "UNKNOWN":
      default:
        intent.reply =
          parsed.reply ??
          "I can switch the lights or fan, read the sensors, create automations, or explain why something happened.";
        break;
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    logger.error({ err, intent: parsed.intent }, "Assistant intent execution failed");
    throw AppError.serviceUnavailable(
      "I understood you but could not complete that action right now.",
      "ASSISTANT_FAILED",
    );
  }

  intent.latency_ms = Date.now() - started;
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
