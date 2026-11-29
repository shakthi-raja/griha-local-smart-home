import { z } from "zod";
import { config } from "../config";
import { rows } from "../db/mysql";
import { querySensorSnapshotAround } from "../db/influx";
import { logger } from "../logger";
import type { ActionDto, EventDto, ExplainResultDto } from "@smarthome/shared";
import { normalizeDevice, normalizeState } from "./fallback";
import { ollamaJson, shouldUseLlm } from "./ollama";
import { EXPLAIN_SYSTEM_PROMPT } from "./prompts";
import { localDate, localDateTime, localTimeSeconds } from "./timeUtils";
import { fetchActionDetail } from "../services/historyService";
import { getRuleById } from "../services/ruleService";

const explanationSchema = z.object({
  answer: z.string().min(5),
});

interface RawReasonContext {
  explanation?: string;
  rule_name?: string;
  sensor_snapshot?: Record<string, unknown>;
  requested_via?: string;
  changed_via?: string;
  group?: string;
}

interface ActionContext {
  action: ActionDto;
  events: EventDto[];
  rawReasonContext: RawReasonContext | null;
}

export interface ExplainOptions {
  question: string;
  actionId?: number;
  deviceHint?: string;
}

export interface ExplainOutcome extends ExplainResultDto {
  source: "llm" | "fallback";
  latency_ms: number;
}

function parseReasonContext(value: unknown): RawReasonContext | null {
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as RawReasonContext;
    } catch {
      return null;
    }
  }
  if (value !== null && typeof value === "object") return value as RawReasonContext;
  return null;
}

async function loadActionContext(actionId: number): Promise<ActionContext | null> {
  const detail = await fetchActionDetail(actionId);
  if (!detail) return null;
  const reasonRows = await rows<{ reason_context: unknown }>(
    `SELECT reason_context FROM device_actions WHERE action_id = ? LIMIT 1`,
    [actionId],
  );
  return {
    action: detail.action,
    events: detail.events,
    rawReasonContext: parseReasonContext(reasonRows[0]?.reason_context),
  };
}

/** Pick the action the user is most likely asking about. */
async function findRelevantActionId(question: string, deviceHint?: string): Promise<number | null> {
  const text = question.toLowerCase();
  const stateHint =
    /turn(?:ed)?\s+on|switch(?:ed)?\s+on|went\s+on|activ(?:e|ated)|switched\s+on/.test(text)
      ? "ON"
      : /turn(?:ed)?\s+off|switch(?:ed)?\s+off|went\s+off|deactiv(?:e|ated)|switched\s+off/.test(text)
        ? "OFF"
        : undefined;
  const device = normalizeDevice(deviceHint ?? question);
  const deviceKey = device && device !== "all_lights" ? device : undefined;

  const build = (withState: boolean): string => {
    const where: string[] = [];
    const params: unknown[] = [];
    if (deviceKey) {
      where.push("device_key = ?");
      params.push(deviceKey);
    }
    if (withState && stateHint) {
      where.push("new_state = ?");
      params.push(stateHint);
    }
    const sql = `SELECT action_id FROM device_actions ${
      where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""
    } ORDER BY requested_at DESC LIMIT 1`;
    return sql;
  };

  const first = await rows<{ action_id: number }>(build(true), [
    ...(deviceKey ? [deviceKey] : []),
    ...(stateHint ? [stateHint] : []),
  ]);
  if (first[0]) return first[0].action_id;
  // Relax the state filter (e.g. "why did the fan change?") and then the device.
  const second = deviceKey ? await rows<{ action_id: number }>(build(false), [deviceKey]) : [];
  if (second[0]) return second[0].action_id;
  const third = await rows<{ action_id: number }>(
    `SELECT action_id FROM device_actions ORDER BY requested_at DESC LIMIT 1`,
  );
  return third[0]?.action_id ?? null;
}

function describeSnapshotValues(snapshot: Record<string, unknown> | null): string {
  if (!snapshot) return "";
  const parts: string[] = [];
  const number = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  const temperature = number(snapshot.temperature);
  const humidity = number(snapshot.humidity);
  const brightness = number(snapshot.brightness);
  const distance = number(snapshot.distance_cm);
  const occupancy = typeof snapshot.occupancy === "boolean" ? snapshot.occupancy : null;
  if (temperature !== null) parts.push(`${temperature} degrees Celsius`);
  if (humidity !== null) parts.push(`${humidity} percent humidity`);
  if (brightness !== null) parts.push(`${brightness} lux`);
  if (distance !== null) parts.push(`${distance} centimetres distance`);
  if (occupancy !== null) parts.push(occupancy ? "occupancy detected" : "no occupancy");
  return parts.join(", ");
}

function conditionText(rule: NonNullable<Awaited<ReturnType<typeof getRuleById>>>): string {
  return rule.conditions
    .map((condition) => {
      if (condition.sensor_type === "occupancy") {
        return `occupancy = ${condition.value}`;
      }
      return `${condition.sensor_type} ${condition.operator} ${condition.value}`;
    })
    .join(" and ");
}

function deterministicAnswer(context: ActionContext | null, snapshot: Record<string, unknown> | null): string {
  if (!context) {
    return "I could not find a recorded action matching that question. Try asking with a device name, for example: why did light1 turn on?";
  }
  const { action } = context;
  const when = localDateTime(new Date(action.requested_at));
  const deviceLabel = action.device.charAt(0).toUpperCase() + action.device.slice(1);
  const stateWord = action.new_state === "ON" ? "on" : "off";
  const snapshotText = describeSnapshotValues(snapshot);
  const triggeredBy = action.triggered_by as string;

  if (triggeredBy === "automation" && action.rule_name) {
    const contextLine =
      context.rawReasonContext?.explanation ??
      `${action.rule_name} matched${snapshotText ? ` while the room was at ${snapshotText}` : ""}.`;
    return `${deviceLabel} turned ${stateWord} at ${when} because the automation rule "${action.rule_name}" matched. ${contextLine}`;
  }
  if (triggeredBy === "manual") {
    const via = context.rawReasonContext?.requested_via ?? "the web dashboard";
    return `${deviceLabel} was switched ${stateWord} at ${when} manually from ${via}. No automation rule was involved.`;
  }
  if (triggeredBy === "llm") {
    return `${deviceLabel} was switched ${stateWord} at ${when} by an assistant command. No automation rule was involved.`;
  }
  if (triggeredBy === "device") {
    return `${deviceLabel} was changed ${stateWord} at ${when} locally on the touch panel or physical switch.`;
  }
  return `${deviceLabel} changed to ${action.new_state} at ${when} (source: ${action.triggered_by}, status: ${action.execution_status}).`;
}

export async function explainQuestion(options: ExplainOptions): Promise<ExplainOutcome> {
  const started = Date.now();
  const question = options.question.trim() || "Why did this happen?";
  const actionId = options.actionId ?? (await findRelevantActionId(question, options.deviceHint));
  const context = actionId ? await loadActionContext(actionId) : null;

  if (!context) {
    const recent = await rows<{ device_key: string; new_state: string; requested_at: Date }>(
      `SELECT device_key, new_state, requested_at FROM device_actions ORDER BY requested_at DESC LIMIT 3`,
    );
    const recentText = recent
      .map((row) => `${row.device_key} ${row.new_state} at ${localTimeSeconds(row.requested_at)}`)
      .join(", ");
    return {
      question,
      answer: `I could not find a recorded action for that question.${
        recentText ? ` The most recent actions were: ${recentText}.` : ""
      }`,
      evidence: { action: null, rule: null, events: [], sensor_snapshot: null },
      source: "fallback",
      latency_ms: Date.now() - started,
    };
  }

  const { action, events, rawReasonContext } = context;
  const requestedAt = new Date(action.requested_at);
  const rule = action.rule_id ? await getRuleById(action.rule_id) : null;
  const evaluations = action.rule_id
    ? await rows<{ evaluated_at: Date; matched: number | boolean; outcome: string; detail: string | null }>(
        `SELECT evaluated_at, matched, outcome, detail
           FROM rule_evaluations
          WHERE action_id = ? OR (rule_id = ? AND evaluated_at BETWEEN ? AND ?)
          ORDER BY evaluated_at DESC
          LIMIT 3`,
        [
          action.action_id,
          action.rule_id,
          new Date(requestedAt.getTime() - 120_000),
          new Date(requestedAt.getTime() + 5_000),
        ],
      )
    : [];

  const recordedSnapshot =
    rawReasonContext?.sensor_snapshot && typeof rawReasonContext.sensor_snapshot === "object"
      ? rawReasonContext.sensor_snapshot
      : null;
  const influxSnapshot = (await querySensorSnapshotAround(requestedAt, 150)) as unknown as Record<
    string,
    unknown
  >;
  const snapshot: Record<string, unknown> | null =
    recordedSnapshot ?? (Object.keys(influxSnapshot).length > 0 ? influxSnapshot : null);

  const nearbyActions = await rows<{ device_key: string; new_state: string; requested_at: Date }>(
    `SELECT device_key, new_state, requested_at
       FROM device_actions
      WHERE device_key = ? AND action_id <> ? AND requested_at BETWEEN ? AND ?
      ORDER BY requested_at ASC
      LIMIT 6`,
    [action.device, action.action_id, new Date(requestedAt.getTime() - 600_000), new Date(requestedAt.getTime() + 60_000)],
  );

  const facts: string[] = [];
  facts.push(
    `Action #${action.action_id}: ${action.device} changed from ${action.previous_state ?? "unknown"} to ${
      action.new_state
    } at ${localDateTime(requestedAt)} (status ${action.execution_status}, command ${action.command_id}).`,
  );
  facts.push(
    `Triggered by: ${action.triggered_by}${rule ? `, rule "${rule.rule_name}" (id ${rule.rule_id}, priority ${rule.priority})` : ""}.`,
  );
  if (rule) {
    facts.push(`Rule conditions: ${conditionText(rule)}.`);
  }
  if (rawReasonContext?.explanation) {
    facts.push(`Recorded decision note: ${rawReasonContext.explanation}.`);
  }
  if (evaluations[0]) {
    const evaluation = evaluations[0];
    facts.push(
      `Rule evaluation at ${localTimeSeconds(evaluation.evaluated_at)}: matched=${String(evaluation.matched)}, outcome=${
        evaluation.outcome
      }${evaluation.detail ? ` (${evaluation.detail})` : ""}.`,
    );
  }
  const snapshotText = describeSnapshotValues(snapshot);
  if (snapshotText) {
    facts.push(`Sensor snapshot at decision time: ${snapshotText}.`);
  }
  if (events.length > 0) {
    const eventText = events
      .slice(0, 8)
      .map((event) => `${localTimeSeconds(new Date(event.occurred_at))} ${event.description}`)
      .join("; ");
    facts.push(`Event log around the action: ${eventText}.`);
  }
  if (nearbyActions.length > 0) {
    const nearbyText = nearbyActions
      .map((row) => `${localTimeSeconds(row.requested_at)} ${row.device_key} ${row.new_state}`)
      .join("; ");
    facts.push(`Other device actions within 10 minutes: ${nearbyText}.`);
  }
  facts.push(
    `Current local date: ${localDate(new Date())}; the room is in room1, actuator names are light1, light2, light3 and fan.`,
  );

  const fallbackAnswer = deterministicAnswer(context, snapshot);
  let answer = fallbackAnswer;
  // Evidence shown in the UI is always taken verbatim from the verified facts,
  // never generated by the model.
  const evidence = facts.slice(0, 4);
  let source: "llm" | "fallback" = "fallback";

  if (shouldUseLlm()) {
    try {
      const result = await ollamaJson({
        system: EXPLAIN_SYSTEM_PROMPT,
        user: `QUESTION: ${question}\n\nFACTS:\n${facts.map((fact) => `- ${fact}`).join("\n")}`,
        schema: explanationSchema,
        numPredict: 100,
        timeoutMs: 30_000,
      });
      answer = result.data.answer.trim();
      source = "llm";
    } catch (err) {
      logger.warn({ err }, "LLM explanation failed - using deterministic explanation");
    }
  }

  return {
    question,
    answer,
    evidence: {
      action,
      rule,
      events,
      sensor_snapshot: snapshot,
    },
    source,
    latency_ms: Date.now() - started,
  };
}
