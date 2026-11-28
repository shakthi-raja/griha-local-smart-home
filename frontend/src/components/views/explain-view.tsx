"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { ActionDto, EventDto, ExplainResultDto, RuleConditionDto } from "@smarthome/shared";
import {
  Activity,
  ArrowRight,
  Check,
  Footprints,
  Gauge,
  ListChecks,
  Search,
  Sparkles,
  Timer,
  Workflow,
  Zap,
} from "lucide-react";
import type { Thermometer as ThermometerIcon } from "lucide-react";
import { api } from "@/lib/api";
import { useApiData } from "@/lib/use-api";
import {
  Badge,
  EmptyState,
  ExecutionBadge,
  PageHeader,
  Panel,
  PanelHeader,
  RelativeTime,
  Skeleton,
  SourceBadge,
  Spinner,
  StatusDot,
} from "@/components/ui";
import type { Tone } from "@/components/ui";
import { EXPLAIN_PRESETS, DEVICE_LABELS } from "@/lib/mock-data";
import { cn, formatClockSeconds, formatNumber } from "@/lib/format";

type IconComponent = typeof ThermometerIcon;

interface EvidenceStep {
  id: string;
  time: string;
  icon: IconComponent;
  title: string;
  detail: string;
  tone: Tone;
}

function snapshotNumber(snapshot: Record<string, unknown> | null, key: string): number | null {
  const value = snapshot?.[key];
  return typeof value === "number" ? value : null;
}

function conditionObserved(condition: RuleConditionDto, snapshot: Record<string, unknown> | null): string {
  if (condition.sensor_type === "occupancy") {
    const occupied = snapshot?.occupancy;
    return occupied === true ? "occupied" : occupied === false ? "empty" : "not recorded";
  }
  const value = snapshotNumber(snapshot, condition.sensor_type);
  if (value === null) return "not recorded";
  if (condition.sensor_type === "temperature") return `${formatNumber(value)} °C`;
  if (condition.sensor_type === "humidity") return `${formatNumber(value, 0)} %`;
  if (condition.sensor_type === "brightness") return `${formatNumber(value, 0)} lx`;
  return String(value);
}

function conditionHolds(condition: RuleConditionDto, snapshot: Record<string, unknown> | null): boolean | null {
  if (condition.sensor_type === "occupancy") {
    const occupied = snapshot?.occupancy;
    if (typeof occupied !== "boolean") return null;
    return condition.value === "true" ? occupied : !occupied;
  }
  const observed = snapshotNumber(snapshot, condition.sensor_type);
  const target = Number.parseFloat(condition.value);
  if (observed === null || Number.isNaN(target)) return null;
  switch (condition.operator) {
    case ">":
      return observed > target;
    case ">=":
      return observed >= target;
    case "<":
      return observed < target;
    case "<=":
      return observed <= target;
    case "=":
      return Math.abs(observed - target) < 0.005;
    case "!=":
      return Math.abs(observed - target) >= 0.005;
    default:
      return null;
  }
}

function conditionSentence(condition: RuleConditionDto): string {
  if (condition.sensor_type === "occupancy") {
    return condition.value === "true" ? "room occupied" : "room empty";
  }
  const unit = condition.sensor_type === "temperature" ? " °C" : condition.sensor_type === "brightness" ? " lx" : " %";
  const operator =
    condition.operator === ">" ? "above" : condition.operator === "<" ? "below" : condition.operator;
  return `${condition.sensor_type} ${operator} ${condition.value}${unit}`;
}

function latencyText(action: ActionDto): string {
  if (!action.executed_at) return "no acknowledgement";
  const delta = new Date(action.executed_at).getTime() - new Date(action.requested_at).getTime();
  if (!Number.isFinite(delta) || delta < 0) return "acknowledged";
  if (delta < 1_000) return `acknowledged in ${Math.round(delta)} ms`;
  return `acknowledged in ${(delta / 1_000).toFixed(1)} s`;
}

/** "420 ms" / "22.5 s" for the local-inference latency badge. */
function formatLatency(ms: number | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  return ms < 1_000 ? `${Math.round(ms)} ms` : `${(ms / 1_000).toFixed(1)} s`;
}

function eventIcon(type: EventDto["event_type"]): IconComponent {
  switch (type) {
    case "motion":
      return Footprints;
    case "automation":
      return Workflow;
    case "command":
      return Zap;
    case "ack":
      return Check;
    default:
      return Activity;
  }
}

function eventTone(type: EventDto["event_type"]): Tone {
  switch (type) {
    case "automation":
    case "ack":
      return "sage";
    case "motion":
      return "iris";
    case "command":
      return "lamp";
    case "override":
    case "system":
      return "straw";
    default:
      return "neutral";
  }
}

function buildSteps(result: ExplainResultDto): EvidenceStep[] {
  const { action, rule, events, sensor_snapshot } = result.evidence;
  const steps: EvidenceStep[] = [];

  // 1. The recorded event log entries the backend pulled for this decision.
  for (const event of events) {
    steps.push({
      id: `event-${event.event_id}`,
      time: event.occurred_at,
      icon: eventIcon(event.event_type),
      title: event.description,
      detail: `Event log · ${event.event_type.replace(/_/g, " ")}`,
      tone: eventTone(event.event_type),
    });
  }

  // 2. The sensor snapshot stored with the action (InfluxDB). Live evidence may
  //    omit `recorded_at`, so fall back to the action timestamp.
  if (sensor_snapshot) {
    const recordedAt =
      typeof sensor_snapshot.recorded_at === "string"
        ? sensor_snapshot.recorded_at
        : (action?.requested_at ?? new Date().toISOString());
    const parts: string[] = [];
    const temperature = snapshotNumber(sensor_snapshot, "temperature");
    const humidity = snapshotNumber(sensor_snapshot, "humidity");
    const brightness = snapshotNumber(sensor_snapshot, "brightness");
    const distance = snapshotNumber(sensor_snapshot, "distance_cm");
    if (temperature !== null) parts.push(`${formatNumber(temperature)} °C`);
    if (humidity !== null) parts.push(`${formatNumber(humidity, 0)} % humidity`);
    if (brightness !== null) parts.push(`${formatNumber(brightness, 0)} lx`);
    if (distance !== null) parts.push(`${Math.round(distance)} cm away`);
    if (sensor_snapshot.occupancy === true) parts.push("occupied");
    else if (sensor_snapshot.occupancy === false) parts.push("empty");
    steps.push({
      id: "snapshot",
      time: recordedAt,
      icon: Gauge,
      title: "Sensor snapshot stored with the decision",
      detail: parts.length > 0 ? parts.join(" · ") : "No numeric readings were stored with this action.",
      tone: "straw",
    });
  }

  // 3. The rule that matched and the command/acknowledgement pair. Skip the
  //    synthetic command/ack steps when the event log already carries them.
  if (action) {
    if (rule) {
      steps.push({
        id: "rule",
        time: action.requested_at,
        icon: Workflow,
        title: `Rule “${rule.rule_name}” matched`,
        detail: rule.conditions.map((condition) => conditionSentence(condition)).join(" and "),
        tone: "sage",
      });
    }
    if (!events.some((event) => event.event_type === "command")) {
      steps.push({
        id: "command",
        time: action.requested_at,
        icon: Zap,
        title: `Command sent to ${DEVICE_LABELS[action.device as keyof typeof DEVICE_LABELS] ?? action.device}`,
        detail: `${action.triggered_by} · SET ${action.new_state}`,
        tone: "lamp",
      });
    }
    if (!events.some((event) => event.event_type === "ack")) {
      steps.push({
        id: "ack",
        time: action.executed_at ?? action.requested_at,
        icon: action.execution_status === "OK" ? Check : Timer,
        title: action.execution_status === "OK" ? "Control board acknowledged" : `Command ${action.execution_status.toLowerCase()}`,
        detail: action.execution_status === "OK" ? latencyText(action) : (action.error_code ?? "no acknowledgement"),
        tone: action.execution_status === "OK" ? "sage" : "clay",
      });
    }
  }

  return steps.sort((a, b) => new Date(a.time).getTime() - new Date(b.time).getTime());
}

/* --------------------------------------------------------------- view */

export function ExplainView() {
  const actionsQuery = useApiData("explain-actions", () => api.actions(12));
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [question, setQuestion] = useState("");
  const [askedQuestion, setAskedQuestion] = useState<string | null>(null);

  const actions = actionsQuery.data ?? [];

  // Open on the most recent recorded action so the page shows live evidence
  // immediately (the backend needs a question or an action_id — never `{}`).
  useEffect(() => {
    if (selectedId !== null || askedQuestion !== null) return;
    const latest = actions[0];
    if (latest) setSelectedId(latest.action_id);
  }, [actions, askedQuestion, selectedId]);

  const explaining = selectedId !== null || askedQuestion !== null;
  const queryKey = selectedId !== null ? `action-${selectedId}` : askedQuestion !== null ? `question-${askedQuestion}` : "idle";
  const explanation = useApiData(
    `explain-${queryKey}`,
    () =>
      api.explain(
        selectedId !== null ? { action_id: selectedId } : askedQuestion !== null ? { question: askedQuestion } : {},
      ),
    { enabled: explaining },
  );

  const result = explanation.data;

  const steps = useMemo(() => (result ? buildSteps(result) : []), [result]);
  const rule = result?.evidence.rule ?? null;
  const action = result?.evidence.action ?? null;
  const snapshot = result?.evidence.sensor_snapshot ?? null;

  // Small provenance badge: who phrased the answer, how much evidence it read,
  // and how long the local model took. Nothing here is inferred client-side.
  const evidenceCount = result?.evidence.events.length ?? 0;
  const serverLatency = formatLatency(result?.latency_ms);
  const sourceLabel =
    explanation.source === "mock"
      ? "demo evidence"
      : result?.source === "llm"
        ? "local LLM"
        : result?.source === "fallback"
          ? "deterministic template"
          : "grounded answer";
  const provenance = `${sourceLabel} · grounded in ${evidenceCount} recorded event${evidenceCount === 1 ? "" : "s"}`;
  const actionLabel = action ? (DEVICE_LABELS[action.device as keyof typeof DEVICE_LABELS] ?? action.device) : null;
  const heading =
    askedQuestion ??
    (action && actionLabel
      ? `Why did the ${actionLabel.toLowerCase()} turn ${action.new_state.toLowerCase()}?`
      : (result?.question ?? "Why did this happen?"));

  const ask = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || explanation.loading) return;
      setSelectedId(null);
      setAskedQuestion(trimmed);
      setQuestion(trimmed);
    },
    [explanation.loading],
  );

  const selectAction = useCallback(
    (id: number) => {
      if (explanation.loading) return;
      if (selectedId === id) {
        explanation.refresh();
        return;
      }
      setSelectedId(id);
      setAskedQuestion(null);
      setQuestion("");
    },
    [explanation.loading, explanation.refresh, selectedId],
  );

  return (
    <div className="animate-fade-up">
      <PageHeader
        title="Why did it happen?"
        lead="Every action keeps its receipts: the sensor readings at the moment of the decision, the rule that matched, the command that left the server, and the acknowledgement that came back."
      />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="space-y-4 lg:col-span-5">
          <Panel>
            <PanelHeader title="Ask about the room" subtitle="Answers are grounded in stored records, never invented" />
            <form
              className="px-5 pb-3 pt-2"
              onSubmit={(event) => {
                event.preventDefault();
                ask(question);
              }}
            >
              <label htmlFor="explain-question" className="sr-only">
                Question about a past decision
              </label>
              <div className="flex gap-2">
                <input
                  id="explain-question"
                  className="field"
                  value={question}
                  onChange={(event) => setQuestion(event.target.value)}
                  placeholder="Why did the desk lamp turn on?"
                />
                <button type="submit" className="btn-primary shrink-0 px-3" disabled={!question.trim() || explanation.loading}>
                  <Search className="h-4 w-4" strokeWidth={2} aria-hidden />
                  <span className="sr-only sm:not-sr-only">Ask</span>
                </button>
              </div>
            </form>
            <div className="flex flex-wrap gap-2 px-5 pb-5">
              {EXPLAIN_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => ask(preset)}
                  disabled={explanation.loading}
                  className={cn(
                    "max-w-full truncate rounded-full border px-3 py-1.5 text-2xs transition-colors disabled:opacity-45",
                    askedQuestion === preset
                      ? "border-[color:var(--lamp)] text-[color:var(--lamp)]"
                      : "border-line text-muted hover:border-[color:var(--line-strong)] hover:text-fg",
                  )}
                >
                  {preset}
                </button>
              ))}
            </div>
          </Panel>

          <Panel>
            <PanelHeader
              title="Recent decisions"
              subtitle="Pick any action to reconstruct its evidence"
              action={<ListChecks className="h-4 w-4 text-[color:var(--subtle)]" strokeWidth={1.8} aria-hidden />}
            />
            {actionsQuery.loading && !actionsQuery.data ? (
              <div className="space-y-2 px-5 pb-4">
                {[0, 1, 2, 3, 4].map((row) => (
                  <Skeleton key={row} className="h-12 w-full" />
                ))}
              </div>
            ) : (
              <ul className="space-y-1 px-3 pb-4">
                {actions.length === 0 ? (
                  <li className="px-3 py-4 text-center text-2xs text-subtle">No recorded actions yet.</li>
                ) : null}
                {actions.map((item) => {
                  const active = selectedId === item.action_id;
                  return (
                    <li key={item.action_id}>
                      <button
                        type="button"
                        onClick={() => selectAction(item.action_id)}
                        aria-pressed={active}
                        disabled={explanation.loading}
                        title={explanation.loading ? "The local model is still answering the previous question" : "Reconstruct this decision from stored evidence"}
                        className={cn(
                          "w-full rounded-lg border px-3 py-2.5 text-left transition-colors disabled:cursor-wait",
                          active
                            ? "border-[color:var(--lamp)] bg-raised"
                            : "border-transparent hover:border-line hover:bg-raised",
                        )}
                      >
                        <div className="flex items-center gap-2">
                          <span
                            aria-hidden
                            className="h-1.5 w-1.5 shrink-0 rounded-full"
                            style={{ backgroundColor: item.rule_name ? "var(--sage)" : "var(--lamp)" }}
                          />
                          <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg">
                            {DEVICE_LABELS[item.device as keyof typeof DEVICE_LABELS] ?? item.device} →{" "}
                            {item.new_state.toLowerCase()}
                          </span>
                          <span className="shrink-0">
                            <ExecutionBadge status={item.execution_status} />
                          </span>
                        </div>
                        <div className="mt-1 flex items-center justify-between gap-2 pl-3.5 text-2xs text-subtle">
                          <span className="truncate">{item.rule_name ?? "manual control"}</span>
                          <RelativeTime iso={item.executed_at ?? item.requested_at} className="num shrink-0" />
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </Panel>
        </div>

        <div className="space-y-4 lg:col-span-7">
          {!explaining ? (
            <Panel>
              <EmptyState
                icon={<Search className="h-5 w-5" strokeWidth={1.8} aria-hidden />}
                title="Pick a recent decision"
                description="Choose an action on the left, or ask a question about something the room did, to reconstruct its evidence."
              />
            </Panel>
          ) : explanation.loading && !result ? (
            <Panel className="p-5">
              <Skeleton className="h-4 w-36" />
              <Skeleton className="mt-4 h-7 w-3/4" />
              <Skeleton className="mt-3 h-4 w-full" />
              <Skeleton className="mt-2 h-4 w-5/6" />
              <div className="mt-6 space-y-3">
                {[0, 1, 2, 3].map((row) => (
                  <Skeleton key={row} className="h-16 w-full" />
                ))}
              </div>
            </Panel>
          ) : result ? (
            <>
              <Panel className="overflow-hidden" aria-busy={explanation.loading || undefined}>
                <div className="border-b border-line px-5 pb-4 pt-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone="sage">
                        <Sparkles className="h-3 w-3" strokeWidth={2} aria-hidden />
                        {provenance}
                        {serverLatency ? <span className="num font-normal opacity-80">· {serverLatency}</span> : null}
                      </Badge>
                      {explanation.loading ? (
                        <span className="flex items-center gap-1.5 text-2xs text-subtle">
                          <Spinner className="h-3 w-3" />
                          updating
                        </span>
                      ) : null}
                    </div>
                    <SourceBadge source={explanation.source} />
                  </div>
                  <h2 className="mt-3 text-balance text-lg font-semibold leading-7 tracking-[-0.015em] text-fg">
                    {heading}
                  </h2>
                  <p className="mt-2 text-sm leading-7 text-muted">{result.answer}</p>
                </div>

                {action ? (
                  <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-line bg-bg-soft px-5 py-3 text-2xs">
                    <span className="text-subtle">
                      Source <span className="ml-1 font-semibold capitalize text-fg">{action.triggered_by}</span>
                    </span>
                    <span className="text-subtle">
                      Status <span className="ml-1">
                        <ExecutionBadge status={action.execution_status} />
                      </span>
                    </span>
                    <span className="text-subtle">
                      Requested{" "}
                      <span className="num ml-1 text-fg">{formatClockSeconds(action.requested_at)}</span>
                    </span>
                    {action.executed_at ? (
                      <span className="text-subtle">
                        Executed <span className="num ml-1 text-fg">{formatClockSeconds(action.executed_at)}</span>
                      </span>
                    ) : null}
                  </div>
                ) : null}

                <div className="px-5 py-4">
                  <h3 className="flex items-center gap-2 text-xs font-semibold text-fg">
                    <Activity className="h-3.5 w-3.5 text-[color:var(--subtle)]" strokeWidth={2} aria-hidden />
                    Evidence trail
                    <span className="num text-2xs font-normal text-subtle">
                      {steps.length} {steps.length === 1 ? "step" : "steps"}
                    </span>
                  </h3>
                  <ol className="relative mt-3 space-y-4 border-l border-line pl-6">
                    {steps.map((step) => {
                      const Icon = step.icon;
                      return (
                        <li key={step.id} className="relative">
                          <span
                            className="absolute -left-[2.15rem] top-0 flex h-6 w-6 items-center justify-center rounded-full border border-line bg-panel"
                            style={{ color: `var(--${step.tone === "neutral" ? "subtle" : step.tone})` }}
                          >
                            <Icon className="h-3 w-3" strokeWidth={2} aria-hidden />
                          </span>
                          <div className="flex flex-wrap items-baseline gap-x-2">
                            <p className="text-xs font-medium text-fg">{step.title}</p>
                            <span className="num ml-auto text-2xs text-subtle">{formatClockSeconds(step.time)}</span>
                          </div>
                          <p className="mt-0.5 text-2xs leading-5 text-subtle">{step.detail}</p>
                        </li>
                      );
                    })}
                  </ol>
                </div>
              </Panel>

              {rule ? (
                <Panel>
                  <PanelHeader
                    title={`Rule “${rule.rule_name}”`}
                    subtitle="Condition by condition, against the snapshot captured at decision time"
                    action={
                      <Badge tone={rule.is_active ? "sage" : "straw"}>
                        <StatusDot tone={rule.is_active ? "sage" : "straw"} />
                        {rule.is_active ? "active" : "paused"}
                      </Badge>
                    }
                  />
                  <div className="overflow-x-auto px-5 pb-4">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-line text-2xs text-subtle">
                          <th scope="col" className="py-2 pr-3 font-medium">
                            Condition
                          </th>
                          <th scope="col" className="py-2 pr-3 font-medium">
                            Observed
                          </th>
                          <th scope="col" className="py-2 font-medium">
                            Held?
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {rule.conditions.map((condition) => {
                          const holds = conditionHolds(condition, snapshot);
                          return (
                            <tr key={condition.condition_id} className="border-b border-line/70 last:border-b-0">
                              <td className="py-2.5 pr-3 text-fg">{conditionSentence(condition)}</td>
                              <td className="num py-2.5 pr-3 text-muted">{conditionObserved(condition, snapshot)}</td>
                              <td className="py-2.5">
                                {holds === null ? (
                                  <span className="text-2xs text-subtle">not recorded</span>
                                ) : holds ? (
                                  <Badge tone="sage">
                                    <Check className="h-3 w-3" strokeWidth={2.5} aria-hidden />
                                    held
                                  </Badge>
                                ) : (
                                  <Badge tone="clay">missed</Badge>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    <p className="mt-3 flex items-start gap-1.5 text-2xs leading-5 text-subtle">
                      <ArrowRight className="mt-0.5 h-3 w-3 shrink-0" strokeWidth={2} aria-hidden />
                      The same table is generated by the backend from MySQL (rule) and InfluxDB (snapshot) — the UI
                      never invents a reason.
                    </p>
                  </div>
                </Panel>
              ) : (
                <Panel className="px-5 py-4">
                  <h3 className="text-xs font-semibold text-fg">No rule was involved</h3>
                  <p className="mt-1.5 max-w-[62ch] text-xs leading-5 text-muted">
                    This action was recorded as {action?.triggered_by === "llm" ? "an assistant request" : "a manual command"}.
                    The room followed a direct instruction, so there is no automation reasoning to reconstruct — the
                    ledger above is the whole story.
                  </p>
                </Panel>
              )}
            </>
          ) : (
            <Panel>
              <EmptyState
                icon={<Spinner />}
                title="Loading the evidence…"
                description="Reading the action log and the sensor snapshot for the latest decision."
              />
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}
