/**
 * REST API data transfer objects shared by the backend and the Next.js UI.
 * These types are the REST contract between backend and dashboard.
 */

import type {
  DeviceName,
  DeviceState,
  ExecutionStatus,
  CommandSource,
} from "./mqtt";

// ------------------------------------------------------------------ health
export interface ServiceHealth {
  ok: boolean;
  detail?: string;
}

export interface HealthDto {
  status: "ok" | "degraded";
  uptime_s: number;
  services: {
    mysql: ServiceHealth;
    influxdb: ServiceHealth;
    mqtt: ServiceHealth;
    llm?: ServiceHealth;
    voice?: ServiceHealth;
  };
  version: string;
}

// ----------------------------------------------------------------- sensors
export interface SensorLatestDto {
  temperature: number | null;
  humidity: number | null;
  brightness: number | null;
  occupancy: boolean | null;
  distance_cm: number | null;
  /** Server time of the last snapshot received. */
  updated_at: string | null;
  /** True when the last snapshot is older than the staleness window. */
  stale: boolean;
  source_device: string | null;
}

export interface HistoryPointDto {
  /** ISO-8601 timestamp */
  time: string;
  value: number;
}

export interface SensorHistoryDto {
  sensor: string;
  unit: string;
  from: string;
  to: string;
  points: HistoryPointDto[];
}

export type SensorType = "temperature" | "humidity" | "brightness" | "occupancy" | "distance";

// ----------------------------------------------------------------- devices
export interface DeviceDto {
  device: DeviceName;
  name: string;
  type: "light" | "fan";
  state: DeviceState;
  online: boolean;
  last_seen_at: string | null;
  /** ID of the board that physically controls it */
  controller: string;
}

// ----------------------------------------------------------------- actions
export interface ActionDto {
  action_id: number;
  command_id: string;
  device: string;
  command: string;
  previous_state: string | null;
  new_state: string;
  execution_status: ExecutionStatus;
  triggered_by: CommandSource;
  rule_id: number | null;
  rule_name: string | null;
  requested_at: string;
  executed_at: string | null;
  error_code: string | null;
  /** Human-readable "why" captured at decision time (JSON string or text) */
  reason: string | null;
}

export interface SendCommandBody {
  state: DeviceState;
  source?: CommandSource;
}

// ------------------------------------------------------------------ events
export type EventType =
  | "motion"
  | "touch"
  | "gesture"
  | "device_status"
  | "automation"
  | "command"
  | "ack"
  | "sensor"
  | "system"
  | "override";

export interface EventDto {
  event_id: number;
  occurred_at: string;
  device_id: string | null;
  event_type: EventType;
  description: string;
  source: string;
  payload: unknown;
}

// -------------------------------------------------------------- automation
export type RuleOperator = ">" | ">=" | "<" | "<=" | "=" | "!=";
export type RuleSource = "default" | "user" | "llm";
export type ConditionLogic = "all" | "any";

export interface RuleConditionDto {
  condition_id: number;
  sensor_type: SensorType;
  operator: RuleOperator;
  value: string;
  /** Condition must hold this long (seconds) before the rule fires. */
  duration_seconds: number;
  logic: ConditionLogic;
}

export interface AutomationRuleDto {
  rule_id: number;
  rule_name: string;
  description: string | null;
  is_active: boolean;
  priority: number;
  source: RuleSource;
  /** Single-device target (mutually exclusive with action_group) */
  action_device: DeviceName | null;
  /** Group target such as "all_lights" (mutually exclusive with action_device) */
  action_group: string | null;
  action_state: DeviceState;
  conditions: RuleConditionDto[];
  last_triggered_at: string | null;
  trigger_count: number;
}

export interface CreateRuleBody {
  rule_name: string;
  description?: string;
  /** Target exactly one of: a device or a device group */
  action_device?: DeviceName | null;
  action_group?: string | null;
  action_state: DeviceState;
  priority?: number;
  conditions: Array<{
    sensor_type: SensorType;
    operator: RuleOperator;
    value: string;
    duration_seconds?: number;
    logic?: ConditionLogic;
  }>;
}

export interface CommandResponseDto {
  results: Array<{
    device: string;
    deduped: boolean;
    action_id?: number;
    command_id?: string;
    state?: DeviceState;
    status?: ExecutionStatus;
    /** Machine-readable failure reason, e.g. DEVICE_OFFLINE. */
    error_code?: string | null;
  }>;
}

export interface RuleEvaluationDto {
  evaluation_id: number;
  rule_id: number;
  rule_name: string;
  evaluated_at: string;
  matched: boolean;
  outcome: "no_change" | "deduped" | "executed" | "timeout" | "error";
  detail: string | null;
  action_id: number | null;
}

// ------------------------------------------------------------------- stats
export interface DailyActivityBucketDto {
  day: string;
  actions: number;
  triggers: number;
}

export interface DeviceUsageDto {
  device: string;
  on_count: number;
  off_count: number;
  total_on_seconds: number;
}

// ---------------------------------------------------------------- assistant
export interface AssistantBody {
  text: string;
}

export type IntentKind =
  | "DEVICE_CONTROL"
  | "MULTI_CONTROL"
  | "TOGGLE"
  | "TIMED_ACTION"
  | "TIMED_EFFECT"
  | "ROOM_STATUS"
  | "DEVICE_STATUS"
  | "SCENE"
  | "CANCEL_EFFECT"
  | "HELP"
  | "CREATE_AUTOMATION"
  | "QUERY_SENSOR"
  | "QUERY_HISTORY"
  | "EXPLAIN_ACTION"
  | "LIST_RULES"
  | "MANAGE_RULE"
  | "QUERY_STATS"
  | "CHAT"
  | "UNKNOWN";

export interface AssistantIntentDto {
  intent: IntentKind;
  confidence: number;
  device?: DeviceName | "all_lights";
  state?: DeviceState;
  condition?: {
    sensor: SensorType;
    operator: RuleOperator;
    value: number;
  };
  reply: string;
  /** For intent execution results */
  action?: ActionDto | null;
  rule?: AutomationRuleDto | null;
  /** Started timed effect (blink) or timed action (on-then-off), when applicable. */
  effect?: EffectStateDto | null;
  /** Devices involved in multi-target commands. */
  devices?: DeviceName[];
  data?: unknown;
  /** End-to-end time the backend spent handling the utterance. */
  latency_ms?: number;
  /** "fast" = instant deterministic parser, "llm" = local model, "fallback" = deterministic after an LLM failure. */
  source?: "llm" | "fallback" | "fast";
}

export interface ExplainEvidenceDto {
  action: ActionDto | null;
  rule: AutomationRuleDto | null;
  events: EventDto[];
  sensor_snapshot: Record<string, unknown> | null;
}

export interface ExplainResultDto {
  question: string;
  answer: string;
  evidence: ExplainEvidenceDto;
  /** "llm" when the local model phrased it, "fallback" for the deterministic template. */
  source?: "llm" | "fallback";
  latency_ms?: number;
}

// ------------------------------------------------------------- timed effects
export type EffectStatus = "running" | "completed" | "failed" | "cancelled";
export type EffectMode = "blink" | "auto_off" | "delayed";

export interface EffectActionDto {
  device: string;
  state: DeviceState;
  action_id?: number;
  at: string;
}

export interface EffectStateDto {
  effect_id: number;
  mode: EffectMode;
  target: string;
  /** Blink only. */
  cycles?: number;
  on_ms?: number;
  off_ms?: number;
  /** Timed action only: wait before applying final_state. */
  delay_ms?: number;
  initial_state?: DeviceState | null;
  final_state?: DeviceState | null;
  /** Blink only: restore the pre-effect device states when finished. */
  restore?: boolean;
  status: EffectStatus;
  started_at: string;
  finished_at: string | null;
  restored: Record<string, DeviceState> | null;
  actions: EffectActionDto[];
}

export interface BlinkEffectBody {
  /** Device name or group key; validated by the backend. */
  device?: string;
  cycles?: number;
  on_ms?: number;
  off_ms?: number;
  restore?: boolean;
  source?: "llm" | "manual";
}

// -------------------------------------------------------------- generic
export interface ListResponse<T> {
  items: T[];
  count: number;
}

export interface ApiErrorDto {
  error: string;
  message: string;
  statusCode: number;
}
