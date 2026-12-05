import { z } from "zod";
import { config } from "../config";
import { deviceStore } from "../services/deviceStore";
import { rows } from "../db/mysql";
import { querySensorSnapshotAround } from "../db/influx";
import { logger } from "../logger";
import type {
  ActionDto,
  AutomationRuleDto,
  EventDto,
  ExplainEvidenceDto,
  ExplainResultDto,
  ExplainStreamEvent,
} from "@smarthome/shared";
import { normalizeDevice, normalizeState } from "./fallback";
import { ollamaChatStream, ollamaJson, shouldUseLlm } from "./ollama";
import { EXPLAIN_SYSTEM_PROMPT } from "./prompts";
import { localDateTime, localTimeSeconds } from "./timeUtils";
import { automationEngine } from "../services/automationEngine";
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
  /**
   * Aborted when the caller goes away (the streaming routes pass their SSE
   * disconnect signal). Forwarded to the local model call so it really cancels.
   * Non-streaming callers simply omit it.
   */
  signal?: AbortSignal;
}

export interface ExplainOutcome extends ExplainResultDto {
  source: "llm" | "fallback";
  latency_ms: number;
}

/* -------------------------------------------------------- streaming support */

/** SSE event sink for {@link explainQuestionStream}. */
export type ExplainStreamHandler = (event: ExplainStreamEvent) => void;

/** Streaming options: same as {@link ExplainOptions} (the `signal` cancels generation). */
export type ExplainStreamOptions = ExplainOptions;

/**
 * In-memory cache for LLM-phrased explanations. Users re-ask the same "why did
 * X happen?" questions (e.g. after a page reload) and a warm CPU generation
 * still costs 5-20 s, so a cache hit is the difference between an instant
 * answer and a spinner. Only answers that passed the grounding guardrail are
 * cached; deterministic answers are cheap to rebuild and never stored.
 */
const STREAM_CACHE_TTL_MS = 30 * 60_000;
const STREAM_CACHE_MAX_ENTRIES = 100;

interface CachedExplanation {
  answer: string;
  storedAt: number;
}

const explanationCache = new Map<string, CachedExplanation>();

function normaliseQuestion(question: string): string {
  return question
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function explanationCacheKey(actionId: number, question: string): string {
  return `${actionId}:${normaliseQuestion(question)}`;
}

/** Fresh cached answer, refreshing the entry's LRU recency; null on miss/expiry. */
function readExplanationCache(key: string): string | null {
  const entry = explanationCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.storedAt > STREAM_CACHE_TTL_MS) {
    explanationCache.delete(key);
    return null;
  }
  explanationCache.delete(key);
  explanationCache.set(key, entry);
  return entry.answer;
}

/** Store an LLM answer and evict the least recently used entry beyond the cap. */
function writeExplanationCache(key: string, answer: string): void {
  explanationCache.delete(key);
  explanationCache.set(key, { answer, storedAt: Date.now() });
  while (explanationCache.size > STREAM_CACHE_MAX_ENTRIES) {
    const oldest = explanationCache.keys().next();
    if (oldest.done === true) break;
    explanationCache.delete(oldest.value);
  }
}

/** Spoken explanations are clamped to roughly one short sentence. */
const MAX_ANSWER_WORDS = 25;

/**
 * Remove the markdown/quotes that small models wrap prose in and collapse
 * whitespace. The transformation is prefix-stable (a longer input always maps
 * to a string starting with the result for the shorter input), which lets the
 * stream sanitizer emit deltas without ever rewriting an already-sent token.
 */
function cleanProse(text: string): string {
  return text
    .replace(/```[a-z]*\s*/gi, "")
    .replace(/[`*"“”{}]/g, "")
    .replace(/^\s*'\s*/, "")
    .replace(/\s+/g, " ")
    .replace(/^ +/, "");
}

/** Keep at most `maxWords` words, preserving a trailing space when there is more text. */
function clampWords(text: string, maxWords: number): string {
  if (text.length === 0) return "";
  const trailingSpace = text.endsWith(" ");
  const words = (trailingSpace ? text.slice(0, -1) : text).split(" ");
  const kept = words.slice(0, maxWords);
  if (kept.length === 0) return "";
  return `${kept.join(" ")}${trailingSpace || words.length > maxWords ? " " : ""}`;
}

/**
 * Incremental view of the model prose as it arrives: tokens are only ever
 * appended, so the UI can render them directly. The authoritative final answer
 * is re-derived from the raw completion and validated separately.
 */
class AnswerStreamSanitizer {
  private raw = "";
  private emitted = "";

  /** Feed a model delta; returns the text the UI may append (possibly empty). */
  push(delta: string): string {
    this.raw += delta;
    const next = clampWords(cleanProse(this.raw), MAX_ANSWER_WORDS);
    // Defensive: never emit a rewrite of already-sent text.
    if (!next.startsWith(this.emitted)) return "";
    const token = next.slice(this.emitted.length);
    this.emitted = next;
    return token;
  }
}

/** Canonical form of the generated sentence used for `final` and the cache. */
function finaliseAnswer(raw: string): string {
  return clampWords(cleanProse(raw).trim(), MAX_ANSWER_WORDS).trim();
}

/**
 * Plain-text sibling of EXPLAIN_SYSTEM_PROMPT: token streaming needs prose, not
 * a JSON envelope. The grounding rules are the same, and the assembled answer
 * is still validated by {@link groundingViolation} before it is trusted.
 */
const STREAM_EXPLAIN_SYSTEM_PROMPT = `You are the explainability module of a private, offline smart home. Answer the user's question using ONLY the facts in the FACTS list. Never invent devices, values, times or events. If a needed fact is missing, say it is not recorded.

Return ONLY the spoken answer as plain text: one short sentence, at most 25 words. No JSON, no markdown, no quotes, no lists.

Rules:
- If the facts name an automation rule, the rule's exact name is mandatory in the answer.
- Cite the concrete sensor values that made the rule match when the facts include them.
- Use device names exactly as written in the facts.
- Do not mention numbers that do not appear in the facts.
- Do not speculate about causes that are not listed.
- One sentence only; the spoken reply must stay short.`;

function factsPrompt(question: string, facts: string[]): string {
  return `QUESTION: ${question}\n\nFACTS:\n${facts.map((fact) => `- ${fact}`).join("\n")}`;
}

/**
 * Grounding guardrail shared by the buffered and streamed paths: when a rule
 * caused the action its name is mandatory evidence, and when no rule was
 * involved the answer must not invent one. Small local models occasionally
 * paraphrase or hallucinate a rule, so those generations are rejected and the
 * deterministic grounded answer is kept.
 */
function groundingViolation(
  generated: string,
  rule: AutomationRuleDto | null,
  device?: string | null,
  triggeredBy?: string | null,
): boolean {
  const lower = generated.toLowerCase();
  // Attribution must match the record: an assistant (typed or spoken) command
  // is not "manual", a dashboard click is not "voice", and nothing in the log
  // says whether an assistant command was spoken.
  if (/\bvoice\b|\bspoken\b|\bsaid\b/.test(lower)) return true;
  if (triggeredBy === "llm" && /\bmanual(?:ly)?\b/.test(lower)) return true;
  if (triggeredBy === "manual" && /\bassistant\b/.test(lower)) return true;
  // The answer must name the device it is about: "The light turned off due to
  // manual action" is grounded but useless to the user. Device keys and the
  // friendly fixture names are both accepted.
  if (device) {
    const deviceLabels: Record<string, string[]> = {
      light1: ["light1", "light 1", "ceiling"],
      light2: ["light2", "light 2", "desk lamp", "lamp"],
      light3: ["light3", "light 3", "ambient"],
      fan: ["fan"],
    };
    const accepted = deviceLabels[device] ?? [device];
    if (!accepted.some((label) => lower.includes(label))) return true;
  }
  if (rule) return !lower.includes(rule.rule_name.toLowerCase());
  // No rule: the recorded trigger is the whole cause. Sensor readings are
  // context only, so "because the room was empty" would be invented causality,
  // and the answer must name who actually did it.
  if (/\b(?:because|due to|since|as)\b[^.]*\b(?:occupancy|occupied|empty|nobody|no one|motion|temperature|humidity|brightness|dark|sensor|hot|warm|cold)\b/.test(lower)) {
    return true;
  }
  const attribution: Record<string, RegExp> = {
    llm: /\bassistant\b/,
    manual: /\bmanual(?:ly)?\b|\bdashboard\b|\bby you\b|\buser\b|\btouch\b/,
    device: /\btouch\b|\bswitch\b|\blocal(?:ly)?\b|\bpanel\b|\bboard\b/,
  };
  const expected = triggeredBy ? attribution[triggeredBy] : undefined;
  if (expected && !expected.test(lower)) return true;
  const mentionsLoadedRule = automationEngine
    .listLoadedRules()
    .some((candidate) => lower.includes(candidate.rule_name.toLowerCase()));
  const claimsAutomationRule =
    /\bautomation rule\b|\btriggered by (?:the )?rule\b/.test(lower) && !/\bno (?:automation )?rule\b/.test(lower);
  return mentionsLoadedRule || claimsAutomationRule;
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
  const explicitState: "ON" | "OFF" | undefined =
    /turn(?:ed)?\s+on|switch(?:ed)?\s+on|went\s+on|activ(?:e|ated)|switched\s+on/.test(text)
      ? "ON"
      : /turn(?:ed)?\s+off|switch(?:ed)?\s+off|went\s+off|deactiv(?:e|ated)|switched\s+off/.test(text)
        ? "OFF"
        : undefined;
  const device = normalizeDevice(deviceHint ?? question);
  const deviceKey = device && device !== "all_lights" ? device : undefined;
  // "Why is the fan on?" asks about the CURRENT state: explain the action that
  // produced it, not a later command that never reached the board.
  const presentState =
    !explicitState && deviceKey && /\bwhy\s+(?:is|are)\b|\bstill\s+(?:on|off)\b/.test(text)
      ? deviceStore.get(deviceKey)?.state
      : undefined;
  const stateHint = explicitState ?? presentState;

  const build = (withState: boolean, confirmedOnly: boolean): string => {
    const where: string[] = [];
    if (deviceKey) where.push("device_key = ?");
    if (withState && stateHint) where.push("new_state = ?");
    // OK or still PENDING (the ack may be milliseconds away); TIMEOUT/ERROR
    // commands never changed the device.
    if (confirmedOnly) where.push("execution_status IN ('OK', 'PENDING')");
    const sql = `SELECT action_id FROM device_actions ${
      where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""
    } ORDER BY requested_at DESC LIMIT 1`;
    return sql;
  };
  const params = [...(deviceKey ? [deviceKey] : []), ...(stateHint ? [stateHint] : [])];

  // Prefer an action that reached the board; a TIMEOUT/offline command did
  // not change anything, so it rarely explains the current state.
  const confirmed = await rows<{ action_id: number }>(build(true, true), params);
  if (confirmed[0]) return confirmed[0].action_id;
  const first = await rows<{ action_id: number }>(build(true, false), params);
  if (first[0]) return first[0].action_id;
  // Relax the state filter (e.g. "why did the fan change?") and then the device.
  const second = deviceKey ? await rows<{ action_id: number }>(build(false, false), [deviceKey]) : [];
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
  const occupancy = typeof snapshot.occupancy === "boolean" ? snapshot.occupancy : null;
  if (temperature !== null) parts.push(`${temperature} degrees Celsius`);
  if (humidity !== null) parts.push(`${humidity} percent humidity`);
  if (brightness !== null) parts.push(`${brightness} raw brightness ADC`);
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

/** Evidence bundles shared by the buffered and streaming explanation paths. */
interface ReadyExplanation {
  kind: "ready";
  question: string;
  actionId: number;
  rule: AutomationRuleDto | null;
  snapshot: Record<string, unknown> | null;
  facts: string[];
  fallbackAnswer: string;
  evidence: ExplainEvidenceDto;
}

interface MissingExplanation {
  kind: "missing";
  question: string;
  answer: string;
  evidence: ExplainEvidenceDto;
}

type ExplanationLookup = ReadyExplanation | MissingExplanation;

/**
 * Load the grounded facts both /explain and /explain/stream are built from.
 * Sharing one collector guarantees the deterministic answer streamed first is
 * exactly what the buffered endpoint would return, and keeps the guardrail
 * inputs identical for both paths.
 */
async function gatherExplanation(options: ExplainOptions): Promise<ExplanationLookup> {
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
      kind: "missing",
      question,
      answer: `I could not find a recorded action for that question.${
        recentText ? ` The most recent actions were: ${recentText}.` : ""
      }`,
      evidence: { action: null, rule: null, events: [], sensor_snapshot: null },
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

  // Compact, prioritised fact list for the LLM. CPU inference is the latency
  // bottleneck here: every extra fact costs prompt-eval time and pushes the
  // request past its budget, so include only what the answer must cite.
  const facts: string[] = [];
  facts.push(
    `Action #${action.action_id}: ${action.device} changed from ${action.previous_state ?? "unknown"} to ${
      action.new_state
    } at ${localDateTime(requestedAt)} (status ${action.execution_status}).`,
  );
  facts.push(
    `Triggered by: ${action.triggered_by}${rule ? `, rule "${rule.rule_name}" (id ${rule.rule_id})` : ""}.`,
  );
  if (rule) {
    facts.push(`Rule conditions: ${conditionText(rule)}.`);
  }
  const snapshotText = describeSnapshotValues(snapshot);
  if (snapshotText) {
    facts.push(`Sensor snapshot at decision time: ${snapshotText}.`);
  }
  if (rawReasonContext?.explanation) {
    facts.push(`Recorded decision note: ${rawReasonContext.explanation}.`);
  }
  if (evaluations[0]) {
    const evaluation = evaluations[0];
    facts.push(`Rule evaluation: matched=${String(evaluation.matched)}, outcome=${evaluation.outcome}.`);
  }

  return {
    kind: "ready",
    question,
    actionId: action.action_id,
    rule,
    snapshot,
    facts,
    fallbackAnswer: deterministicAnswer(context, snapshot),
    evidence: {
      action,
      rule,
      events,
      sensor_snapshot: snapshot,
    },
  };
}

/** Buffered explanation used by POST /api/explain - response shape is unchanged. */
export async function explainQuestion(options: ExplainOptions): Promise<ExplainOutcome> {
  const started = Date.now();
  const lookup = await gatherExplanation(options);
  // A cancelled caller (streaming assistant path) must not do a model call.
  options.signal?.throwIfAborted();
  if (lookup.kind === "missing") {
    return {
      question: lookup.question,
      answer: lookup.answer,
      evidence: lookup.evidence,
      source: "fallback",
      latency_ms: Date.now() - started,
    };
  }

  let answer = lookup.fallbackAnswer;
  let source: "llm" | "fallback" = "fallback";

  if (shouldUseLlm()) {
    try {
      const result = await ollamaJson({
        model: config.OLLAMA_EXPLAIN_MODEL,
        system: EXPLAIN_SYSTEM_PROMPT,
        user: factsPrompt(lookup.question, lookup.facts),
        schema: explanationSchema,
        numPredict: 60,
        timeoutMs: 18_000,
        signal: options.signal,
      });
      const generated = result.data.answer.trim();
      // Grounding guardrail: reject generations that omit the causing rule or
      // invent one, and keep the deterministic grounded answer instead.
      if (groundingViolation(generated, lookup.rule, lookup.evidence.action?.device, lookup.evidence.action?.triggered_by)) {
        logger.warn(
          { rule: lookup.rule?.rule_name ?? null, answer: generated },
          "LLM explanation failed the grounding guardrail - using deterministic answer",
        );
      } else {
        answer = generated;
        source = "llm";
      }
    } catch (err) {
      // Deliberate cancellation must reach the route (which then stops quietly)
      // instead of being swallowed into a deterministic "success" answer.
      if (options.signal?.aborted) throw err;
      logger.warn({ err }, "LLM explanation failed - using deterministic explanation");
    }
  }

  return {
    question: lookup.question,
    answer,
    evidence: lookup.evidence,
    source,
    latency_ms: Date.now() - started,
  };
}

/**
 * Progressive explanation for POST /api/explain/stream.
 *
 * The deterministic grounded answer is emitted as soon as the evidence is
 * loaded so the UI renders immediately, then the model's phrasing is streamed
 * token by token. The `final` event is authoritative: on timeout, unavailable
 * model, empty output or a grounding-guardrail violation it carries the
 * deterministic answer with `source: "fallback"`.
 */
export async function explainQuestionStream(
  options: ExplainStreamOptions,
  onEvent: ExplainStreamHandler,
): Promise<void> {
  const started = Date.now();
  const isAborted = (): boolean => options.signal?.aborted === true;
  const emit = (event: ExplainStreamEvent): void => {
    if (!isAborted()) onEvent(event);
  };

  emit({ type: "phase", phase: "collecting-evidence" });
  const lookup = await gatherExplanation(options);
  if (isAborted()) return;

  if (lookup.kind === "missing") {
    emit({
      type: "deterministic",
      answer: lookup.answer,
      source: "fallback",
      evidence: lookup.evidence,
      latency_ms: Date.now() - started,
    });
    emit({
      type: "final",
      answer: lookup.answer,
      source: "fallback",
      latency_ms: Date.now() - started,
      cached: false,
    });
    return;
  }

  emit({
    type: "deterministic",
    answer: lookup.fallbackAnswer,
    source: "fallback",
    evidence: lookup.evidence,
    latency_ms: Date.now() - started,
  });

  const cacheKey = explanationCacheKey(lookup.actionId, lookup.question);
  const cachedAnswer = readExplanationCache(cacheKey);
  if (cachedAnswer !== null) {
    emit({ type: "final", answer: cachedAnswer, source: "llm", latency_ms: Date.now() - started, cached: true });
    return;
  }

  if (!shouldUseLlm()) {
    emit({
      type: "final",
      answer: lookup.fallbackAnswer,
      source: "fallback",
      latency_ms: Date.now() - started,
      cached: false,
    });
    return;
  }

  emit({ type: "phase", phase: "generating" });
  const sanitizer = new AnswerStreamSanitizer();
  let completion = "";
  try {
    const result = await ollamaChatStream(
      {
        model: config.OLLAMA_EXPLAIN_MODEL,
        system: STREAM_EXPLAIN_SYSTEM_PROMPT,
        user: factsPrompt(lookup.question, lookup.facts),
        temperature: 0,
        numPredict: 64,
        timeoutMs: 25_000,
        signal: options.signal,
      },
      (delta) => {
        const token = sanitizer.push(delta);
        if (token.length > 0) emit({ type: "token", text: token });
      },
    );
    completion = result.content;
  } catch (err) {
    // A client disconnect aborts the model on purpose: stop quietly, the SSE
    // route is already gone and must not write a final event.
    if (isAborted()) return;
    logger.warn({ err }, "LLM streaming explanation failed - using deterministic explanation");
    emit({
      type: "final",
      answer: lookup.fallbackAnswer,
      source: "fallback",
      latency_ms: Date.now() - started,
      cached: false,
    });
    return;
  }
  if (isAborted()) return;

  emit({ type: "phase", phase: "refining" });
  const generated = finaliseAnswer(completion);
  if (generated.length >= 5 && !groundingViolation(generated, lookup.rule, lookup.evidence.action?.device, lookup.evidence.action?.triggered_by)) {
    writeExplanationCache(cacheKey, generated);
    emit({ type: "final", answer: generated, source: "llm", latency_ms: Date.now() - started, cached: false });
    return;
  }
  if (generated.length >= 5) {
    logger.warn(
      { rule: lookup.rule?.rule_name ?? null, answer: generated },
      "Streamed LLM explanation failed the grounding guardrail - using deterministic answer",
    );
  } else {
    logger.warn({ answer: generated }, "Streamed LLM explanation was empty - using deterministic answer");
  }
  emit({
    type: "final",
    answer: lookup.fallbackAnswer,
    source: "fallback",
    latency_ms: Date.now() - started,
    cached: false,
  });
}
