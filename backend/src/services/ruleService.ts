import {
  isDeviceName,
  type AutomationRuleDto,
  type ConditionLogic,
  type CreateRuleBody,
  type DeviceName,
  type DeviceState,
  type RuleConditionDto,
  type RuleEvaluationDto,
  type RuleOperator,
  type RuleSource,
  type SensorType,
} from "@smarthome/shared";
import { exec, rows, withTransaction } from "../db/mysql";
import { AppError } from "../errors";
import { logger } from "../logger";

const SENSOR_TYPES: readonly SensorType[] = [
  "temperature",
  "humidity",
  "brightness",
  "occupancy",
  "distance",
];
const OPERATORS: readonly RuleOperator[] = [">", ">=", "<", "<=", "=", "!="];
const LOGICS: readonly ConditionLogic[] = ["all", "any"];

interface RuleRow {
  rule_id: number;
  rule_name: string;
  description: string | null;
  action_device: string | null;
  action_group: string | null;
  action_state: DeviceState;
  is_active: number;
  priority: number;
  source: RuleSource;
  last_triggered_at: Date | null;
  trigger_count: number;
}

interface ConditionRow {
  condition_id: number;
  rule_id: number;
  sensor_type: SensorType;
  operator: RuleOperator;
  value: string;
  duration_seconds: number;
  logic: ConditionLogic;
}

function toBool(value: number | boolean): boolean {
  return value === 1 || value === true;
}

function mapCondition(row: ConditionRow): RuleConditionDto {
  return {
    condition_id: row.condition_id,
    sensor_type: row.sensor_type,
    operator: row.operator,
    value: row.value,
    duration_seconds: row.duration_seconds,
    logic: row.logic,
  };
}

function mapRule(row: RuleRow, conditions: RuleConditionDto[]): AutomationRuleDto {
  return {
    rule_id: row.rule_id,
    rule_name: row.rule_name,
    description: row.description,
    is_active: toBool(row.is_active),
    priority: row.priority,
    source: row.source,
    action_device: row.action_device && isDeviceName(row.action_device) ? row.action_device : null,
    action_group: row.action_group,
    action_state: row.action_state,
    conditions,
    last_triggered_at: row.last_triggered_at?.toISOString() ?? null,
    trigger_count: row.trigger_count,
  };
}

async function fetchRules(activeOnly: boolean): Promise<AutomationRuleDto[]> {
  const ruleRows = await rows<RuleRow>(
    `SELECT rule_id, rule_name, description, action_device, action_group, action_state,
            is_active, priority, source, last_triggered_at, trigger_count
       FROM automation_rules
      ${activeOnly ? "WHERE is_active = TRUE" : ""}
      ORDER BY priority ASC, rule_id ASC`,
  );
  if (ruleRows.length === 0) return [];

  const ids = ruleRows.map((r) => r.rule_id);
  const conditionRows = await rows<ConditionRow>(
    `SELECT condition_id, rule_id, sensor_type, operator, value, duration_seconds, logic
       FROM rule_conditions
      WHERE rule_id IN (${ids.map(() => "?").join(",")})
      ORDER BY condition_id ASC`,
    ids,
  );
  const byRule = new Map<number, RuleConditionDto[]>();
  for (const row of conditionRows) {
    const list = byRule.get(row.rule_id) ?? [];
    list.push(mapCondition(row));
    byRule.set(row.rule_id, list);
  }
  return ruleRows.map((row) => mapRule(row, byRule.get(row.rule_id) ?? []));
}

export async function listRules(): Promise<AutomationRuleDto[]> {
  return fetchRules(false);
}

export async function getActiveRules(): Promise<AutomationRuleDto[]> {
  return fetchRules(true);
}

export async function getRuleById(ruleId: number): Promise<AutomationRuleDto | null> {
  const all = await fetchRules(false);
  return all.find((rule) => rule.rule_id === ruleId) ?? null;
}

function validateConditionValue(sensor: SensorType, rawValue: string): void {
  if (sensor === "occupancy") {
    if (rawValue !== "true" && rawValue !== "false") {
      throw AppError.badRequest(`Occupancy condition value must be "true" or "false" (got "${rawValue}")`);
    }
    return;
  }
  if (!Number.isFinite(Number(rawValue))) {
    throw AppError.badRequest(`Condition value for ${sensor} must be numeric (got "${rawValue}")`);
  }
}

function validateConditions(
  conditions: CreateRuleBody["conditions"],
): Array<{ sensor_type: SensorType; operator: RuleOperator; value: string; duration_seconds: number; logic: ConditionLogic }> {
  if (!Array.isArray(conditions) || conditions.length === 0) {
    throw AppError.badRequest("At least one condition is required");
  }
  if (conditions.length > 6) {
    throw AppError.badRequest("A rule may have at most 6 conditions");
  }
  return conditions.map((condition, index) => {
    if (!SENSOR_TYPES.includes(condition.sensor_type)) {
      throw AppError.badRequest(`Condition ${index + 1}: unknown sensor "${String(condition.sensor_type)}"`);
    }
    if (!OPERATORS.includes(condition.operator)) {
      throw AppError.badRequest(`Condition ${index + 1}: unknown operator "${String(condition.operator)}"`);
    }
    const value = String(condition.value).trim();
    validateConditionValue(condition.sensor_type, value);
    const duration = condition.duration_seconds ?? 0;
    if (!Number.isInteger(duration) || duration < 0 || duration > 3600) {
      throw AppError.badRequest(`Condition ${index + 1}: duration_seconds must be 0..3600`);
    }
    const logic = condition.logic ?? "all";
    if (!LOGICS.includes(logic)) {
      throw AppError.badRequest(`Condition ${index + 1}: logic must be "all" or "any"`);
    }
    return {
      sensor_type: condition.sensor_type,
      operator: condition.operator,
      value,
      duration_seconds: duration,
      logic,
    };
  });
}

async function assertTargetExists(actionDevice: string | null, actionGroup: string | null): Promise<void> {
  if (actionDevice && actionGroup) {
    throw AppError.badRequest("A rule targets either one device or one group, not both");
  }
  if (!actionDevice && !actionGroup) {
    throw AppError.badRequest("A rule must target a device (e.g. fan) or a group (e.g. all_lights)");
  }
  if (actionDevice) {
    if (!isDeviceName(actionDevice)) throw AppError.badRequest(`Unknown device: ${actionDevice}`);
    const found = await rows(`SELECT 1 AS ok FROM devices WHERE device_key = ? LIMIT 1`, [actionDevice]);
    if (found.length === 0) throw AppError.notFound(`Unknown device: ${actionDevice}`);
  }
  if (actionGroup) {
    const found = await rows(`SELECT 1 AS ok FROM device_groups WHERE group_key = ? LIMIT 1`, [actionGroup]);
    if (found.length === 0) throw AppError.notFound(`Unknown device group: ${actionGroup}`);
  }
}

export interface CreateRuleOptions {
  description?: string;
  priority?: number;
  source?: RuleSource;
  createdBy?: number | null;
}

export async function createRule(
  body: CreateRuleBody,
  options: CreateRuleOptions = {},
): Promise<AutomationRuleDto> {
  const ruleName = (body.rule_name ?? "").trim();
  if (ruleName.length < 3 || ruleName.length > 128) {
    throw AppError.badRequest("rule_name must be 3..128 characters");
  }
  const actionDevice = body.action_device ?? null;
  const actionGroup = body.action_group ?? null;
  await assertTargetExists(actionDevice, actionGroup);

  if (body.action_state !== "ON" && body.action_state !== "OFF") {
    throw AppError.badRequest('action_state must be "ON" or "OFF"');
  }
  const priority = body.priority ?? 100;
  if (!Number.isInteger(priority) || priority < 1 || priority > 1000) {
    throw AppError.badRequest("priority must be an integer 1..1000");
  }

  const conditions = validateConditions(body.conditions);

  const ruleId = await withTransaction(async (conn) => {
    const [insertResult] = await conn.query(
      `INSERT INTO automation_rules
         (rule_name, description, action_device, action_group, action_state,
          is_active, priority, source, created_by)
       VALUES (?, ?, ?, ?, ?, TRUE, ?, ?, ?)`,
      [
        ruleName,
        body.description ?? null,
        actionDevice,
        actionGroup,
        body.action_state,
        priority,
        options.source ?? "user",
        options.createdBy ?? null,
      ],
    );
    const id = (insertResult as { insertId: number }).insertId;
    for (const condition of conditions) {
      await conn.query(
        `INSERT INTO rule_conditions
           (rule_id, sensor_type, operator, value, duration_seconds, logic)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          id,
          condition.sensor_type,
          condition.operator,
          condition.value,
          condition.duration_seconds,
          condition.logic,
        ],
      );
    }
    return id;
  });

  const created = await getRuleById(ruleId);
  if (!created) throw new AppError(500, "INTERNAL", "Rule was created but could not be re-read");
  logger.info({ ruleId, ruleName }, "Automation rule created");
  return created;
}

export async function updateRule(
  ruleId: number,
  patch: {
    rule_name?: string;
    description?: string | null;
    is_active?: boolean;
    priority?: number;
  },
): Promise<AutomationRuleDto | null> {
  const existing = await getRuleById(ruleId);
  if (!existing) return null;

  const fields: string[] = [];
  const params: unknown[] = [];
  if (patch.rule_name !== undefined) {
    const name = patch.rule_name.trim();
    if (name.length < 3 || name.length > 128) throw AppError.badRequest("rule_name must be 3..128 characters");
    fields.push("rule_name = ?");
    params.push(name);
  }
  if (patch.description !== undefined) {
    fields.push("description = ?");
    params.push(patch.description);
  }
  if (patch.is_active !== undefined) {
    fields.push("is_active = ?");
    params.push(patch.is_active ? 1 : 0);
  }
  if (patch.priority !== undefined) {
    if (!Number.isInteger(patch.priority) || patch.priority < 1 || patch.priority > 1000) {
      throw AppError.badRequest("priority must be an integer 1..1000");
    }
    fields.push("priority = ?");
    params.push(patch.priority);
  }
  if (fields.length === 0) {
    throw AppError.badRequest("No updatable fields provided");
  }
  params.push(ruleId);
  await exec(`UPDATE automation_rules SET ${fields.join(", ")} WHERE rule_id = ?`, params);
  return getRuleById(ruleId);
}

export async function deleteRule(ruleId: number): Promise<void> {
  const rule = await getRuleById(ruleId);
  if (!rule) throw AppError.notFound(`Unknown rule: ${ruleId}`);
  if (rule.source === "default") {
    throw AppError.forbidden("Built-in rules can be disabled but not deleted");
  }
  await exec(`DELETE FROM automation_rules WHERE rule_id = ?`, [ruleId]);
  logger.info({ ruleId }, "Automation rule deleted");
}

export interface EvaluationInput {
  ruleId: number;
  matched: boolean;
  outcome: "no_change" | "deduped" | "executed" | "timeout" | "error" | "skipped" | "cooldown";
  sensorSnapshot?: unknown;
  detail?: string | null;
  actionId?: number | null;
}

export async function recordEvaluation(input: EvaluationInput): Promise<void> {
  try {
    await exec(
      `INSERT INTO rule_evaluations
         (rule_id, matched, outcome, sensor_snapshot, detail, action_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        input.ruleId,
        input.matched ? 1 : 0,
        input.outcome,
        input.sensorSnapshot === undefined ? null : JSON.stringify(input.sensorSnapshot),
        input.detail ?? null,
        input.actionId ?? null,
      ],
    );
  } catch (err) {
    logger.warn({ err, ruleId: input.ruleId }, "Failed to record rule evaluation");
  }
}

export async function getEvaluations(ruleId: number, limit = 50): Promise<RuleEvaluationDto[]> {
  const result = await rows<{
    evaluation_id: number;
    rule_id: number;
    rule_name: string;
    evaluated_at: Date;
    matched: number;
    outcome: RuleEvaluationDto["outcome"];
    detail: string | null;
    action_id: number | null;
  }>(
    `SELECT e.evaluation_id, e.rule_id, r.rule_name, e.evaluated_at, e.matched,
            e.outcome, e.detail, e.action_id
       FROM rule_evaluations e
       JOIN automation_rules r ON r.rule_id = e.rule_id
      WHERE e.rule_id = ?
      ORDER BY e.evaluated_at DESC
      LIMIT ?`,
    [ruleId, limit],
  );
  return result.map((row) => ({
    evaluation_id: row.evaluation_id,
    rule_id: row.rule_id,
    rule_name: row.rule_name,
    evaluated_at: row.evaluated_at.toISOString(),
    matched: toBool(row.matched),
    outcome: row.outcome,
    detail: row.detail,
    action_id: row.action_id,
  }));
}

/** Used by the automation engine to resolve a group target. */
export async function getGroupMembers(groupKey: string): Promise<DeviceName[]> {
  const result = await rows<{ device_key: string }>(
    `SELECT device_key FROM group_members WHERE group_key = ? ORDER BY device_key`,
    [groupKey],
  );
  return result.map((row) => row.device_key).filter(isDeviceName);
}
