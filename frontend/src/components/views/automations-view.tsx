"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AutomationRuleDto,
  CreateRuleBody,
  DeviceName,
  DeviceState,
  RuleConditionDto,
  RuleOperator,
  SensorType,
} from "@smarthome/shared";
import {
  ArrowRight,
  ChevronRight,
  CircleHelp,
  Plus,
  Sparkles,
  Timer,
  Trash2,
  Wand2,
  Workflow,
  X,
  Zap,
} from "lucide-react";
import { api } from "@/lib/api";
import { useApiData } from "@/lib/use-api";
import { useToast } from "@/components/ui/toast";
import {
  Badge,
  Modal,
  PageHeader,
  Panel,
  RelativeTime,
  Skeleton,
  Spinner,
  StatusDot,
  Switch,
} from "@/components/ui";
import type { Tone } from "@/components/ui";
import { SENSOR_META } from "@/lib/sensors";
import { DEVICE_LABELS, RULE_TEXT_EXAMPLES } from "@/lib/mock-data";
import { cn, formatConditionDuration } from "@/lib/format";

const OPERATOR_LABEL: Record<RuleOperator, string> = {
  ">": "is above",
  ">=": "is at least",
  "<": "is below",
  "<=": "is at most",
  "=": "equals",
  "!=": "does not equal",
};

const SOURCE_META: Record<AutomationRuleDto["source"], { label: string; tone: Tone }> = {
  default: { label: "Default", tone: "neutral" },
  user: { label: "Your rule", tone: "sage" },
  llm: { label: "AI created", tone: "iris" },
};

const SENSOR_OPTIONS: Array<{ value: SensorType; label: string }> = [
  { value: "temperature", label: "Temperature" },
  { value: "humidity", label: "Humidity" },
  { value: "brightness", label: "Raw brightness (ADC)" },
  { value: "occupancy", label: "Occupancy" },
];

const OPERATOR_OPTIONS: Array<{ value: RuleOperator; label: string }> = [
  { value: ">", label: "is above" },
  { value: ">=", label: "is at least" },
  { value: "<", label: "is below" },
  { value: "<=", label: "is at most" },
  { value: "=", label: "equals" },
  { value: "!=", label: "is not" },
];

const TARGET_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "light1", label: "Ceiling light" },
  { value: "light2", label: "Desk lamp" },
  { value: "light3", label: "Ambient light" },
  { value: "fan", label: "Ceiling fan" },
  { value: "group:all_lights", label: "All lights (group)" },
];

function ruleTargetLabel(rule: AutomationRuleDto): string {
  if (rule.action_group === "all_lights") return "all lights";
  if (rule.action_device) return DEVICE_LABELS[rule.action_device];
  return "no target";
}

function sensorUnit(sensor: SensorType): string {
  if (sensor === "temperature") return "°C";
  if (sensor === "brightness") return "ADC";
  if (sensor === "humidity") return "%";
  return "";
}

function conditionSentence(condition: RuleConditionDto): string {
  if (condition.sensor_type === "occupancy") {
    return condition.value === "true" || condition.value === "occupy" ? "room is occupied" : "room is empty";
  }
  const meta = SENSOR_META[condition.sensor_type === "distance" ? "brightness" : condition.sensor_type];
  const unit = sensorUnit(condition.sensor_type);
  const duration =
    condition.duration_seconds > 0 ? ` for ${formatConditionDuration(condition.duration_seconds)}` : "";
  return `${meta.label.toLowerCase()} ${OPERATOR_LABEL[condition.operator]} ${condition.value}${unit ? ` ${unit}` : ""}${duration}`;
}

/* ------------------------------------------------------------- decision log */

function RuleLogDialog({ rule, onClose }: { rule: AutomationRuleDto; onClose: () => void }) {
  const evaluations = useApiData(`rule-evaluations-${rule.rule_id}`, () => api.evaluations(rule.rule_id, 8));

  return (
    <Modal
      open
      onClose={onClose}
      title={`Decision log · ${rule.rule_name}`}
      description="Every time the backend evaluated this rule, newest first. This is the same trail the explainability page reads."
      panelClassName="max-w-xl"
    >
      {evaluations.loading && !evaluations.data ? (
        <div className="space-y-3">
          {[0, 1, 2, 3].map((row) => (
            <Skeleton key={row} className="h-14 w-full" />
          ))}
        </div>
      ) : evaluations.data && evaluations.data.length > 0 ? (
        <ul className="divide-y divide-line">
          {evaluations.data.map((evaluation) => {
            const tone: Tone =
              evaluation.outcome === "executed"
                ? "sage"
                : evaluation.outcome === "timeout" || evaluation.outcome === "error"
                  ? "clay"
                  : "neutral";
            return (
              <li key={evaluation.evaluation_id} className="flex gap-3 py-3 first:pt-0 last:pb-0">
                <span className="mt-1">
                  <StatusDot tone={tone} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold text-fg">
                      {evaluation.matched ? "Conditions matched" : "No match"}
                    </span>
                    <Badge tone={tone}>{evaluation.outcome}</Badge>
                    <RelativeTime iso={evaluation.evaluated_at} className="num ml-auto text-2xs text-subtle" />
                  </div>
                  {evaluation.detail ? <p className="mt-1 text-2xs leading-5 text-muted">{evaluation.detail}</p> : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="py-6 text-center text-xs text-subtle">This rule has not been evaluated yet.</p>
      )}
    </Modal>
  );
}

/* ----------------------------------------------------------- create dialog */

interface DraftCondition {
  key: number;
  sensor_type: SensorType;
  operator: RuleOperator;
  value: string;
  duration_seconds: number;
}

function defaultCondition(key: number): DraftCondition {
  return { key, sensor_type: "temperature", operator: ">", value: "29", duration_seconds: 120 };
}

function defaultValueFor(sensor: SensorType): string {
  if (sensor === "occupancy") return "true";
  if (sensor === "humidity") return "60";
  if (sensor === "brightness") return "120";
  return "29";
}

function CreateAutomationDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (rule: AutomationRuleDto) => void }) {
  const { show: showToast } = useToast();
  const nextKey = useRef(2);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [conditions, setConditions] = useState<DraftCondition[]>([defaultCondition(1)]);
  const [target, setTarget] = useState<string>("fan");
  const [actionState, setActionState] = useState<DeviceState>("ON");
  const [nlText, setNlText] = useState("");
  const [parsed, setParsed] = useState(false);
  const [errors, setErrors] = useState<{ name?: string; value?: string }>({});
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    nextKey.current = 2;
    setName("");
    setDescription("");
    setConditions([defaultCondition(1)]);
    setTarget("fan");
    setActionState("ON");
    setNlText("");
    setParsed(false);
    setErrors({});
    setSubmitting(false);
  }, [open]);

  const applyParsed = useCallback((text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const draft = api.parseRuleText(trimmed);
    setName(draft.rule_name);
    setDescription(draft.description);
    setConditions(
      draft.conditions.map((condition) => ({
        key: nextKey.current++,
        sensor_type: condition.sensor_type,
        operator: condition.operator,
        value: condition.value,
        duration_seconds: condition.duration_seconds,
      })),
    );
    setTarget(draft.action_device);
    setActionState(draft.action_state);
    setParsed(true);
    setErrors({});
  }, []);

  const updateCondition = useCallback((key: number, patch: Partial<DraftCondition>) => {
    setConditions((previous) => previous.map((condition) => (condition.key === key ? { ...condition, ...patch } : condition)));
  }, []);

  const changeSensor = useCallback(
    (key: number, sensor: SensorType) => {
      updateCondition(key, {
        sensor_type: sensor,
        operator: sensor === "occupancy" ? "=" : ">",
        value: defaultValueFor(sensor),
      });
    },
    [updateCondition],
  );

  const submit = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      const nextErrors: { name?: string; value?: string } = {};
      if (!name.trim()) nextErrors.name = "Give the automation a name.";
      if (conditions.length === 0) nextErrors.value = "Add at least one condition.";
      for (const condition of conditions) {
        if (condition.sensor_type !== "occupancy" && !Number.isFinite(Number.parseFloat(condition.value))) {
          nextErrors.value = "Every threshold needs a number.";
          break;
        }
      }
      setErrors(nextErrors);
      if (Object.keys(nextErrors).length > 0) return;

      const body: CreateRuleBody = {
        rule_name: name.trim(),
        description: description.trim() || undefined,
        action_state: actionState,
        conditions: conditions.map((condition) => ({
          sensor_type: condition.sensor_type,
          operator: condition.sensor_type === "occupancy" ? "=" : condition.operator,
          value: condition.sensor_type === "occupancy" ? "true" : condition.value,
          duration_seconds: condition.duration_seconds,
          logic: "all",
        })),
      };
      if (target.startsWith("group:")) body.action_group = target.slice(6);
      else body.action_device = target as DeviceName;

      setSubmitting(true);
      try {
        const result = await api.createAutomation(body);
        onCreated(result.data);
        showToast(`“${result.data.rule_name}” created`, "success");
        onClose();
      } finally {
        setSubmitting(false);
      }
    },
    [actionState, conditions, description, name, onClose, onCreated, showToast, target],
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New automation"
      description="Describe it in a sentence, or set the conditions by hand. The backend validates every rule before it runs."
      panelClassName="max-w-2xl"
      footer={
        <>
          <button type="button" className="btn-quiet" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="create-rule-form" className="btn-primary" disabled={submitting}>
            {submitting ? <Spinner /> : <Plus className="h-4 w-4" strokeWidth={2} aria-hidden />}
            Create automation
          </button>
        </>
      }
    >
      <form id="create-rule-form" onSubmit={(event) => void submit(event)} className="space-y-5">
        <div className="rounded-xl border border-line bg-bg-soft p-3.5">
          <label htmlFor="rule-nl" className="flex items-center gap-1.5 text-xs font-semibold text-fg">
            <Sparkles className="h-3.5 w-3.5 text-[color:var(--lamp)]" strokeWidth={2} aria-hidden />
            Describe it in plain language
          </label>
          <textarea
            id="rule-nl"
            rows={2}
            className="field mt-2 resize-none"
            placeholder="When the temperature goes above 29 °C for 2 minutes, turn on the fan"
            value={nlText}
            onChange={(event) => setNlText(event.target.value)}
          />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn-quiet px-2.5 py-1.5 text-xs"
              onClick={() => applyParsed(nlText)}
              disabled={!nlText.trim()}
            >
              <Wand2 className="h-3.5 w-3.5" strokeWidth={1.9} aria-hidden />
              Fill the form
            </button>
            <span className="text-2xs text-subtle">try:</span>
            {RULE_TEXT_EXAMPLES.slice(0, 2).map((example) => (
              <button
                key={example}
                type="button"
                className="max-w-full truncate rounded-full border border-line px-2.5 py-1 text-2xs text-muted hover:border-[color:var(--line-strong)] hover:text-fg"
                onClick={() => {
                  setNlText(example);
                  applyParsed(example);
                }}
              >
                {example}
              </button>
            ))}
          </div>
          {parsed ? (
            <p className="mt-2 flex items-center gap-1.5 text-2xs text-[color:var(--sage)]">
              <StatusDot tone="sage" />
              Form filled from your sentence — check the values and adjust anything.
            </p>
          ) : (
            <p className="mt-2 text-2xs leading-4 text-subtle">
              Parsing is mocked in the browser for now; the backend will run the real intent parser.
            </p>
          )}
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="rule-name" className="label mb-1 block text-muted">
              Name
            </label>
            <input
              id="rule-name"
              className="field"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Cool the room at night"
              aria-invalid={errors.name ? true : undefined}
            />
            {errors.name ? (
              <p role="alert" className="mt-1 text-2xs text-[color:var(--clay)]">
                {errors.name}
              </p>
            ) : null}
          </div>
          <div>
            <label htmlFor="rule-description" className="label mb-1 block text-muted">
              Note (optional)
            </label>
            <input
              id="rule-description"
              className="field"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="Why this rule exists"
            />
          </div>
        </div>

        <div>
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-fg">Conditions</span>
            <button
              type="button"
              className="btn-quiet px-2.5 py-1 text-xs"
              disabled={conditions.length >= 3}
              onClick={() => setConditions((previous) => [...previous, defaultCondition(nextKey.current++)])}
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2} aria-hidden />
              Add condition
            </button>
          </div>
          <div className="space-y-2.5">
            {conditions.map((condition) => {
              const occupancy = condition.sensor_type === "occupancy";
              return (
                <div key={condition.key} className="flex flex-wrap items-end gap-2 rounded-lg border border-line bg-bg-soft p-2.5">
                  <div className="min-w-[8.5rem] flex-1">
                    <label className="label mb-1 block text-subtle" htmlFor={`sensor-${condition.key}`}>
                      Sensor
                    </label>
                    <select
                      id={`sensor-${condition.key}`}
                      className="field"
                      value={condition.sensor_type}
                      onChange={(event) => changeSensor(condition.key, event.target.value as SensorType)}
                    >
                      {SENSOR_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  {occupancy ? (
                    <div className="min-w-[7rem] flex-1">
                      <span className="label mb-1 block text-subtle">Condition</span>
                      <div className="field flex items-center text-subtle">detected</div>
                    </div>
                  ) : (
                    <>
                      <div className="min-w-[7rem] flex-1">
                        <label className="label mb-1 block text-subtle" htmlFor={`operator-${condition.key}`}>
                          Is
                        </label>
                        <select
                          id={`operator-${condition.key}`}
                          className="field"
                          value={condition.operator}
                          onChange={(event) => updateCondition(condition.key, { operator: event.target.value as RuleOperator })}
                        >
                          {OPERATOR_OPTIONS.map((option) => (
                            <option key={option.value} value={option.value}>
                              {option.label}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="w-[7rem]">
                        <label className="label mb-1 block text-subtle" htmlFor={`value-${condition.key}`}>
                          Value
                        </label>
                        <div className="relative">
                          <input
                            id={`value-${condition.key}`}
                            className="field num pr-8"
                            inputMode="decimal"
                            value={condition.value}
                            onChange={(event) => updateCondition(condition.key, { value: event.target.value })}
                          />
                          <span className="num pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-2xs text-subtle">
                            {sensorUnit(condition.sensor_type)}
                          </span>
                        </div>
                      </div>
                    </>
                  )}
                  <div className="w-[6.5rem]">
                    <label className="label mb-1 block text-subtle" htmlFor={`duration-${condition.key}`}>
                      For (seconds)
                    </label>
                    <input
                      id={`duration-${condition.key}`}
                      className="field num"
                      inputMode="numeric"
                      value={condition.duration_seconds}
                      onChange={(event) =>
                        updateCondition(condition.key, {
                          duration_seconds: Math.max(0, Number.parseInt(event.target.value || "0", 10)),
                        })
                      }
                    />
                  </div>
                  <button
                    type="button"
                    className="icon-btn mb-0.5"
                    aria-label="Remove condition"
                    disabled={conditions.length === 1}
                    onClick={() => setConditions((previous) => previous.filter((item) => item.key !== condition.key))}
                  >
                    <Trash2 className="h-4 w-4" strokeWidth={1.8} aria-hidden />
                  </button>
                </div>
              );
            })}
          </div>
          <p className="mt-2 flex items-center gap-1.5 text-2xs text-subtle">
            <Timer className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden />
            All conditions must hold for their duration before the rule fires. A duration prevents flicker from a
            single noisy reading.
          </p>
          {errors.value ? (
            <p role="alert" className="mt-1 text-2xs text-[color:var(--clay)]">
              {errors.value}
            </p>
          ) : null}
        </div>

        <div>
          <span className="mb-2 block text-xs font-semibold text-fg">Then</span>
          <div className="flex flex-wrap items-end gap-2 rounded-lg border border-line bg-bg-soft p-2.5">
            <div className="min-w-[9rem] flex-[1.4]">
              <label className="label mb-1 block text-subtle" htmlFor="rule-target">
                Target
              </label>
              <select id="rule-target" className="field" value={target} onChange={(event) => setTarget(event.target.value)}>
                {TARGET_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="min-w-[7rem] flex-1">
              <label className="label mb-1 block text-subtle" htmlFor="rule-state">
                Set state
              </label>
              <select
                id="rule-state"
                className="field"
                value={actionState}
                onChange={(event) => setActionState(event.target.value as DeviceState)}
              >
                <option value="ON">On</option>
                <option value="OFF">Off</option>
              </select>
            </div>
            <p className="flex items-center gap-1.5 pb-2 text-2xs text-subtle">
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden />
              {actionState === "ON" ? "Turns on" : "Turns off"}
            </p>
          </div>
        </div>
      </form>
    </Modal>
  );
}

/* -------------------------------------------------------------- main view */

export function AutomationsView() {
  const { show: showToast } = useToast();
  const rulesQuery = useApiData("automations-list", () => api.automations());
  const [dialogOpen, setDialogOpen] = useState(false);
  const [logRule, setLogRule] = useState<AutomationRuleDto | null>(null);
  const [pendingIds, setPendingIds] = useState<number[]>([]);

  const { setData: setRules } = rulesQuery;
  const rules = rulesQuery.data ?? [];
  const loading = rulesQuery.loading && !rulesQuery.data;

  const activeCount = useMemo(() => rules.filter((rule) => rule.is_active).length, [rules]);

  const toggleRule = useCallback(
    async (rule: AutomationRuleDto) => {
      const next = !rule.is_active;
      setPendingIds((previous) => [...previous, rule.rule_id]);
      setRules((previous) =>
        previous?.map((item) => (item.rule_id === rule.rule_id ? { ...item, is_active: next } : item)),
      );
      try {
        await api.updateAutomation(rule.rule_id, { is_active: next });
        showToast(`${rule.rule_name} ${next ? "enabled" : "paused"}`, "success");
      } finally {
        setPendingIds((previous) => previous.filter((id) => id !== rule.rule_id));
      }
    },
    [setRules, showToast],
  );

  const handleCreated = useCallback(
    (rule: AutomationRuleDto) => {
      setRules((previous) => (previous ? [rule, ...previous] : [rule]));
    },
    [setRules],
  );

  return (
    <div className="animate-fade-up">
      <PageHeader
        title="Automations"
        lead="Rules evaluated by the backend on every sensor update. Each rule records when it fired, which readings matched, and what command it sent — so the reason can always be shown later."
      >
        <button type="button" className="btn-primary" onClick={() => setDialogOpen(true)}>
          <Plus className="h-4 w-4" strokeWidth={2} aria-hidden />
          New automation
        </button>
      </PageHeader>

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Badge tone="sage">
          <StatusDot tone="sage" pulse={activeCount > 0} />
          {activeCount} active
        </Badge>
        <Badge tone="neutral">{rules.length - activeCount} paused</Badge>
        <span className="text-2xs text-subtle">
          Rules run on the local server. The assistant can draft one in plain language, but it is validated the same
          way as a hand-written rule.
        </span>
      </div>

      {loading ? (
        <div className="grid gap-4 lg:grid-cols-2">
          {[0, 1, 2, 3].map((row) => (
            <Skeleton key={row} className="h-64 w-full rounded-panel" />
          ))}
        </div>
      ) : rules.length === 0 ? (
        <Panel className="p-10 text-center">
          <Workflow className="mx-auto h-8 w-8 text-[color:var(--subtle)]" strokeWidth={1.5} aria-hidden />
          <h2 className="mt-3 text-sm font-semibold text-fg">No automation rules yet</h2>
          <p className="mx-auto mt-1 max-w-[40ch] text-xs leading-5 text-subtle">
            Create one by hand or describe it in a sentence. Rules can be paused at any time without losing their
            history.
          </p>
          <button type="button" className="btn-primary mt-4" onClick={() => setDialogOpen(true)}>
            <Plus className="h-4 w-4" strokeWidth={2} aria-hidden />
            New automation
          </button>
        </Panel>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {rules.map((rule) => {
            const source = SOURCE_META[rule.source];
            const pending = pendingIds.includes(rule.rule_id);
            const target = ruleTargetLabel(rule);
            return (
              <article key={rule.rule_id} className={cn("panel flex flex-col transition-opacity", !rule.is_active && "opacity-80")}>
                <div className="flex items-start justify-between gap-3 px-5 pt-4">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <span
                      className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line"
                      style={{ color: rule.is_active ? "var(--sage)" : "var(--subtle)" }}
                    >
                      <Workflow className="h-4 w-4" strokeWidth={1.8} aria-hidden />
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-sm font-semibold text-fg">{rule.rule_name}</h2>
                        <Badge tone={source.tone}>{source.label}</Badge>
                        {!rule.is_active ? <Badge tone="straw">paused</Badge> : null}
                      </div>
                      {rule.description ? (
                        <p className="mt-1 line-clamp-2 text-2xs leading-4 text-subtle">{rule.description}</p>
                      ) : null}
                    </div>
                  </div>
                  <Switch
                    checked={rule.is_active}
                    pending={pending}
                    onChange={() => void toggleRule(rule)}
                    label={`${rule.is_active ? "Pause" : "Enable"} ${rule.rule_name}`}
                  />
                </div>

                <div className="mx-5 mt-4 rounded-lg border border-line bg-bg-soft px-3.5 py-3">
                  <p className="text-2xs font-semibold text-subtle">When</p>
                  <ul className="mt-1.5 space-y-1.5">
                    {rule.conditions.map((condition) => (
                      <li key={condition.condition_id} className="flex items-start gap-2 text-xs text-fg">
                        <span
                          aria-hidden
                          className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: "var(--sage)" }}
                        />
                        <span>{conditionSentence(condition)}</span>
                      </li>
                    ))}
                  </ul>
                  <div className="my-2.5 flex items-center gap-2 text-2xs text-subtle">
                    <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden />
                    <span>then</span>
                    <span aria-hidden className="h-px flex-1 bg-[color:var(--line)]" />
                  </div>
                  <p className="flex items-center gap-2 text-xs font-medium text-fg">
                    <Zap
                      className="h-3.5 w-3.5"
                      style={{ color: rule.action_state === "ON" ? "var(--lamp)" : "var(--subtle)" }}
                      strokeWidth={2}
                      aria-hidden
                    />
                    Turn {rule.action_state === "ON" ? "on" : "off"} {target}
                  </p>
                </div>

                <div className="mt-auto flex flex-wrap items-center justify-between gap-2 px-5 py-3 text-2xs text-subtle">
                  <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span>
                      last fired{" "}
                      {rule.last_triggered_at ? (
                        <RelativeTime iso={rule.last_triggered_at} className="text-muted" />
                      ) : (
                        <span className="text-muted">never</span>
                      )}
                    </span>
                    <span aria-hidden>·</span>
                    <span className="num">{rule.trigger_count} times</span>
                  </span>
                  <button type="button" className="btn-ghost px-2 py-1 text-2xs" onClick={() => setLogRule(rule)}>
                    Decision log
                    <ChevronRight className="h-3.5 w-3.5" strokeWidth={2} aria-hidden />
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <p className="mt-5 flex items-start gap-2 text-2xs leading-5 text-subtle">
        <CircleHelp className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={1.8} aria-hidden />
        Default rules ship with the project and can only be paused. Rules you create here can be renamed or removed
        later; every evaluation stays in the decision log.
      </p>

      <CreateAutomationDialog open={dialogOpen} onClose={() => setDialogOpen(false)} onCreated={handleCreated} />
      {logRule ? <RuleLogDialog rule={logRule} onClose={() => setLogRule(null)} /> : null}
    </div>
  );
}
