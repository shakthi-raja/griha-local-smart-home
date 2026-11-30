import type { IntentKind } from "@smarthome/shared";

/**
 * Lightweight in-process observability for the AI layer (no external service,
 * no data leaves the machine). Exposed at GET /api/metrics for the dashboard/
 * report and used by the evaluation tooling.
 */
interface AssistantRecord {
  intent: string;
  source: "llm" | "fallback" | "fast";
  latencyMs: number;
}

const startedAt = Date.now();
const assistantCounts: Record<string, number> = {};
const sourceCounts: Record<string, number> = { llm: 0, fallback: 0, fast: 0 };
const assistantLatencies: number[] = [];
const voice: Record<string, { total: number; errors: number; latency_total: number }> = {};
let assistantTotal = 0;
let assistantErrors = 0;
let clarifications = 0;
let rateLimited = 0;
let timersStarted = 0;
let timersCancelled = 0;

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[index] ?? 0);
}

export function recordAssistant(record: AssistantRecord): void {
  assistantTotal += 1;
  bump(assistantCounts, record.intent);
  sourceCounts[record.source] = (sourceCounts[record.source] ?? 0) + 1;
  assistantLatencies.push(record.latencyMs);
  if (assistantLatencies.length > 1000) assistantLatencies.shift();
}

export function recordAssistantError(intent?: IntentKind | string): void {
  assistantErrors += 1;
  if (intent) bump(assistantCounts, `${intent}_ERROR`);
}

export function recordClarification(): void {
  clarifications += 1;
}

export function recordRateLimited(): void {
  rateLimited += 1;
}

export function recordTimerEvent(kind: "started" | "cancelled"): void {
  if (kind === "started") timersStarted += 1;
  else timersCancelled += 1;
}

export function recordVoice(kind: "stt" | "tts", latencyMs: number, ok: boolean): void {
  const entry = voice[kind] ?? { total: 0, errors: 0, latency_total: 0 };
  entry.total += 1;
  if (!ok) entry.errors += 1;
  entry.latency_total += latencyMs;
  voice[kind] = entry;
}

export function metricsSnapshot(): Record<string, unknown> {
  const sorted = [...assistantLatencies].sort((a, b) => a - b);
  const average = sorted.length > 0 ? Math.round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length) : 0;
  const fastPathRatio =
    assistantTotal > 0 ? Math.round(((sourceCounts.fast ?? 0) / assistantTotal) * 1000) / 10 : 0;
  return {
    uptime_s: Math.round((Date.now() - startedAt) / 1000),
    assistant: {
      total: assistantTotal,
      errors: assistantErrors,
      clarifications,
      rate_limited: rateLimited,
      by_intent: assistantCounts,
      by_source: sourceCounts,
      fast_path_ratio_pct: fastPathRatio,
      latency_ms: {
        count: sorted.length,
        avg: average,
        p50: percentile(sorted, 50),
        p95: percentile(sorted, 95),
        max: sorted.length > 0 ? sorted[sorted.length - 1] : 0,
      },
    },
    timers: { started: timersStarted, cancelled: timersCancelled },
    voice: Object.fromEntries(
      Object.entries(voice).map(([kind, entry]) => [
        kind,
        {
          total: entry.total,
          errors: entry.errors,
          avg_latency_ms: entry.total > 0 ? Math.round(entry.latency_total / entry.total) : 0,
        },
      ]),
    ),
  };
}
