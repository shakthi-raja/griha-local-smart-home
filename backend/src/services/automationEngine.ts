import type { AutomationRuleDto, DeviceName } from "@smarthome/shared";
import { config } from "../config";
import { logger } from "../logger";
import { sendCommand } from "./actionService";
import { deviceStore } from "./deviceStore";
import { clearExpiredOverrides, getActiveOverrides, type ActiveOverride } from "./overrideService";
import { getActiveRules, getGroupMembers, recordEvaluation } from "./ruleService";
import { sensorStore, type SensorState } from "./sensorStore";

const SENSOR_FIELD: Record<string, keyof SensorState> = {
  temperature: "temperature",
  humidity: "humidity",
  brightness: "brightness",
  occupancy: "occupancy",
  distance: "distance_cm",
};

function sensorValue(state: SensorState, sensorType: string): number | boolean | null {
  const field = SENSOR_FIELD[sensorType];
  if (!field) return null;
  const value = state[field];
  if (typeof value === "number" || typeof value === "boolean") return value;
  return null;
}

function compare(actual: number | boolean, operator: string, rawValue: string): boolean {
  if (typeof actual === "boolean") {
    const target = rawValue.toLowerCase() === "true";
    switch (operator) {
      case "=":
        return actual === target;
      case "!=":
        return actual !== target;
      default:
        return false;
    }
  }
  const target = Number(rawValue);
  if (!Number.isFinite(target)) return false;
  switch (operator) {
    case ">":
      return actual > target;
    case ">=":
      return actual >= target;
    case "<":
      return actual < target;
    case "<=":
      return actual <= target;
    case "=":
      return actual === target;
    case "!=":
      return actual !== target;
    default:
      return false;
  }
}

/**
 * Rule evaluation engine. Runs independently of the LLM: sensor snapshots
 * and a periodic tick are the only inputs. Every decision that leads to a
 * command is stored in rule_evaluations + device_actions.reason_context so
 * the explainability engine can reconstruct *why* something happened.
 */
class AutomationEngine {
  private rules: AutomationRuleDto[] = [];
  private groupCache = new Map<string, DeviceName[]>();
  private latches = new Set<number>();
  private conditionSince = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private evaluating = false;

  /** Read-only snapshot of currently loaded rules (diagnostics, guardrails). */
  listLoadedRules(): readonly AutomationRuleDto[] {
    return this.rules;
  }

  start(): void {
    void this.reload();
    this.timer = setInterval(() => {
      void this.evaluate();
    }, config.RULE_TICK_INTERVAL_MS);
    logger.info("Automation engine started");
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async reload(): Promise<void> {
    try {
      this.rules = await getActiveRules();
      this.groupCache.clear();
      logger.info({ ruleCount: this.rules.length }, "Automation rules loaded");
    } catch (err) {
      logger.error({ err }, "Could not load automation rules");
    }
  }

  private async resolveTargets(rule: AutomationRuleDto): Promise<DeviceName[]> {
    if (rule.action_device) return [rule.action_device];
    if (!rule.action_group) return [];
    const cached = this.groupCache.get(rule.action_group);
    if (cached) return cached;
    const members = await getGroupMembers(rule.action_group);
    this.groupCache.set(rule.action_group, members);
    return members;
  }

  /** Called after every sensor snapshot and on motion events. */
  async evaluate(): Promise<void> {
    if (this.evaluating || !deviceStore.isReady()) return;
    this.evaluating = true;
    try {
      if (sensorStore.isStale()) {
        // Never automate on stale data: better to do nothing than to act
        // on old readings.
        this.latches.clear();
        return;
      }
      const state = sensorStore.get();
      const overrides = await getActiveOverrides();
      const claimed = new Set<string>();

      const ordered = [...this.rules].sort((a, b) => a.priority - b.priority);
      for (const rule of ordered) {
        try {
          await this.evaluateRule(rule, state, overrides, claimed);
        } catch (err) {
          logger.error({ err, ruleId: rule.rule_id }, "Rule evaluation failed");
        }
      }

      void clearExpiredOverrides();
    } finally {
      this.evaluating = false;
    }
  }

  private async evaluateRule(
    rule: AutomationRuleDto,
    state: SensorState,
    overrides: Map<DeviceName, ActiveOverride>,
    claimed: Set<string>,
  ): Promise<void> {
    const targets = await this.resolveTargets(rule);
    if (targets.length === 0) return;

    // Manual override (touch panel / UI) wins over automation.
    if (targets.some((target) => overrides.has(target))) return;

    let allOk = true;
    let anyOk = false;
    let hasAnyCondition = false;

    for (const condition of rule.conditions) {
      const actual = sensorValue(state, condition.sensor_type);
      const key = `${rule.rule_id}:${condition.condition_id}`;
      if (actual === null) {
        allOk = false;
        this.conditionSince.delete(key);
        continue;
      }
      const baseOk = compare(actual, condition.operator, condition.value);
      let ok = baseOk;
      if (baseOk && condition.duration_seconds > 0) {
        const since = this.conditionSince.get(key) ?? Date.now();
        this.conditionSince.set(key, since);
        ok = Date.now() - since >= condition.duration_seconds * 1000;
      } else if (!baseOk) {
        this.conditionSince.delete(key);
      }
      if (condition.logic === "any") {
        hasAnyCondition = true;
        if (ok) anyOk = true;
      } else if (!ok) {
        allOk = false;
      }
    }

    const matched = allOk && (!hasAnyCondition || anyOk);
    if (!matched) {
      this.latches.delete(rule.rule_id);
      return;
    }
    // Latch: do not re-fire while the same condition set stays true.
    if (this.latches.has(rule.rule_id)) return;

    // Conflict handling: a higher-priority rule already acted on a device.
    if (targets.some((target) => claimed.has(target))) return;

    const snapshot = {
      temperature: state.temperature,
      humidity: state.humidity,
      brightness: state.brightness,
      occupancy: state.occupancy,
      distance_cm: state.distance_cm,
    };
    const targetKey = rule.action_device ?? rule.action_group ?? "";
    const reasonContext = {
      rule_id: rule.rule_id,
      rule_name: rule.rule_name,
      priority: rule.priority,
      conditions: rule.conditions.map((condition) => ({
        sensor: condition.sensor_type,
        operator: condition.operator,
        value: condition.value,
        duration_seconds: condition.duration_seconds,
      })),
      sensor_snapshot: snapshot,
      evaluated_at: new Date().toISOString(),
    };

    const result = await sendCommand({
      target: targetKey,
      state: rule.action_state,
      source: "automation",
      ruleId: rule.rule_id,
      reasonContext,
    });

    for (const outcome of result.outcomes) {
      if (!outcome.deduped) claimed.add(outcome.device);
    }

    const failed = result.outcomes.filter((outcome) => outcome.status === "ERROR");
    const executed = result.outcomes.filter(
      (outcome) => !outcome.deduped && outcome.status !== "ERROR",
    );
    const outcome: "executed" | "deduped" | "error" = failed.length
      ? "error"
      : executed.length
        ? "executed"
        : "deduped";

    await recordEvaluation({
      ruleId: rule.rule_id,
      matched: true,
      outcome,
      sensorSnapshot: snapshot,
      detail: `${rule.rule_name} -> ${targetKey} ${rule.action_state} (${result.outcomes.length} target(s), ${executed.length} executed)`,
      actionId: result.outcomes.find((item) => item.action_id !== undefined)?.action_id ?? null,
    });

    this.latches.add(rule.rule_id);
    logger.info(
      {
        ruleId: rule.rule_id,
        ruleName: rule.rule_name,
        target: targetKey,
        outcome,
        targets: result.outcomes.length,
      },
      "Automation rule fired",
    );
  }
}

export const automationEngine = new AutomationEngine();
