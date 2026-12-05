/**
 * Deterministic demo fixtures for the whole UI.
 *
 * Every screen reads through `src/lib/api.ts`, which tries the real backend
 * first and falls back to this module. The fixtures are synthetic but
 * internally consistent: timestamps, device states, rules, actions and the
 * explanation trail all describe the same evening in the room, so the demo
 * never shows a contradiction when the backend is down.
 *
 * Nothing here runs on the server — data is generated when the module first
 * loads in the browser, so relative times stay fresh for a demo session.
 */

import type {
  ActionDto,
  AssistantIntentDto,
  AutomationRuleDto,
  CreateRuleBody,
  DailyActivityBucketDto,
  DeviceDto,
  DeviceUsageDto,
  EventDto,
  ExplainResultDto,
  HealthDto,
  HistoryPointDto,
  RuleConditionDto,
  RuleEvaluationDto,
  SensorHistoryDto,
  SensorLatestDto,
} from "@smarthome/shared";
import type { DeviceName, DeviceState, IntentKind } from "@smarthome/shared";

export const DEVICE_LABELS: Record<DeviceName, string> = {
  light1: "Ceiling light",
  light2: "Desk lamp",
  light3: "Ambient Light",
  fan: "Ceiling fan",
};

export const DEVICE_ROOM_POSITION: Record<DeviceName, string> = {
  light1: "centre of the room",
  light2: "over the desk",
  light3: "beside the bed",
  fan: "centre ceiling",
};

const NOW = Date.now();
const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

function todayAt(hour: number, minute = 0): Date {
  const date = new Date(NOW);
  date.setHours(hour, minute, 0, 0);
  if (date.getTime() > NOW) date.setDate(date.getDate() - 1);
  return date;
}

/* ------------------------------------------------------------------ sensors */

const SENSOR_ANCHORS = {
  temperature: 27.4,
  humidity: 58,
  brightness: 142,
  occupancy: 1,
} as const;

type SeriesSensor = keyof typeof SENSOR_ANCHORS;

const RANGE_SPEC: Record<string, { span: number; step: number }> = {
  "15m": { span: 15 * MIN, step: MIN },
  "1h": { span: HOUR, step: 5 * MIN },
  "6h": { span: 6 * HOUR, step: 5 * MIN },
  "24h": { span: 24 * HOUR, step: 5 * MIN },
  "48h": { span: 48 * HOUR, step: 10 * MIN },
  "7d": { span: 7 * 24 * HOUR, step: HOUR },
};

/** Stable pseudo-noise so the same timestamp always produces the same jitter. */
function noise(seed: number): number {
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

function hourOf(timestamp: number): number {
  const date = new Date(timestamp);
  return date.getHours() + date.getMinutes() / 60;
}

function rawSensorValue(sensor: SeriesSensor, timestamp: number): number {
  const hour = hourOf(timestamp);
  const jitter = noise(timestamp / MIN);
  switch (sensor) {
    case "temperature":
      return 25.6 + 2.5 * Math.cos(((hour - 16.5) / 24) * Math.PI * 2) + jitter * 0.55;
    case "humidity":
      return 57 + 4.5 * Math.cos(((hour - 5) / 24) * Math.PI * 2) + jitter * 2.2;
    case "brightness": {
      const daylight = Math.max(0, Math.sin(((hour - 6) / 12) * Math.PI));
      const lampsOn = hour >= 17.75 || hour < 0.4 ? 118 : 0;
      const cooking = hour >= 12 && hour <= 14 ? 25 : 0;
      return 7 + Math.pow(daylight, 1.6) * 560 + lampsOn + cooking + jitter * 7;
    }
    case "occupancy":
      return hour >= 6.5 && hour < 9 ? 1 : hour >= 18 && hour < 23.8 ? 1 : 0;
    default:
      return 0;
  }
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function buildSeries(from: number, to: number, step: number, sensor: SeriesSensor): HistoryPointDto[] {
  const points: HistoryPointDto[] = [];
  const count = Math.max(2, Math.round((to - from) / step) + 1);
  for (let index = 0; index < count; index += 1) {
    const time = from + index * step;
    points.push({ time: new Date(time).toISOString(), value: round1(rawSensorValue(sensor, time)) });
  }
  // Anchor the last point to the current reading so live values and history agree.
  const last = points[points.length - 1];
  if (last) {
    const offset = SENSOR_ANCHORS[sensor] - last.value;
    points.forEach((point, index) => {
      const progress = index / (points.length - 1);
      point.value = Math.max(0, round1(point.value + offset * progress));
    });
  }
  return points;
}

const SENSOR_UNITS: Record<SeriesSensor, string> = {
  temperature: "°C",
  humidity: "%",
  brightness: "ADC",
  occupancy: "",
};

/** 48 h at 10-minute resolution, used by the dashboard sparklines. */
export function mockSensorHistory(sensor: string, range = "24h"): SensorHistoryDto {
  const key = (sensor in SENSOR_ANCHORS ? sensor : "temperature") as SeriesSensor;
  const spec = RANGE_SPEC[range] ?? { span: 24 * HOUR, step: 5 * MIN };
  const from = NOW - spec.span;
  return {
    sensor: key,
    unit: SENSOR_UNITS[key],
    from: new Date(from).toISOString(),
    to: new Date(NOW).toISOString(),
    points: buildSeries(from, NOW, spec.step, key),
  };
}

export function mockLatest(): SensorLatestDto {
  return {
    temperature: SENSOR_ANCHORS.temperature,
    humidity: SENSOR_ANCHORS.humidity,
    brightness: SENSOR_ANCHORS.brightness,
    occupancy: true,
    distance_cm: null,
    updated_at: new Date(NOW - 11_000).toISOString(),
    stale: false,
    source_device: "esp32_sensor_01",
  };
}

export interface PresenceSlot {
  time: string;
  occupied: boolean;
}

/** Last 12 hours of presence in 15-minute slots (occupancy card strip). */
export function mockPresenceStrip(): PresenceSlot[] {
  const slots: PresenceSlot[] = [];
  const step = 15 * MIN;
  const count = 48;
  const end = NOW - 30_000;
  for (let index = 0; index < count; index += 1) {
    const time = end - (count - 1 - index) * step;
    const hour = hourOf(time);
    const occupied = hour >= 6.5 && hour < 9 ? true : hour >= 18 && hour < 23.8 ? true : false;
    slots.push({ time: new Date(time).toISOString(), occupied });
  }
  return slots;
}

export function mockLastMotionAt(): string {
  return todayAt(18, 42).toISOString();
}

/* ------------------------------------------------------------------ health */

export function mockHealth(): HealthDto {
  const started = todayAt(17, 38);
  return {
    status: "ok",
    uptime_s: Math.max(60, Math.round((NOW - started.getTime()) / 1000)),
    services: {
      mysql: { ok: true },
      influxdb: { ok: true },
      mqtt: { ok: true, detail: "12 clients" },
      llm: { ok: true, detail: "qwen2.5:1.5b · local" },
    },
    version: "0.1.0-demo",
  };
}

/* ----------------------------------------------------------------- devices */

const DEVICE_SEED: DeviceDto[] = [
  {
    device: "light1",
    name: DEVICE_LABELS.light1,
    type: "light",
    state: "ON",
    online: true,
    last_seen_at: ago(28_000),
    controller: "esp32_control_01",
  },
  {
    device: "light2",
    name: DEVICE_LABELS.light2,
    type: "light",
    state: "ON",
    online: true,
    last_seen_at: ago(21_000),
    controller: "esp32_control_01",
  },
  {
    device: "light3",
    name: DEVICE_LABELS.light3,
    type: "light",
    state: "OFF",
    online: true,
    last_seen_at: ago(56_000),
    controller: "esp32_control_01",
  },
  {
    device: "fan",
    name: DEVICE_LABELS.fan,
    type: "fan",
    state: "ON",
    online: true,
    last_seen_at: ago(34_000),
    controller: "esp32_control_01",
  },
];

/* -------------------------------------------------------------------- rules */

const RULE_SEED: AutomationRuleDto[] = [
  {
    rule_id: 2,
    rule_name: "Dim room at night",
    description: "Keep the desk lamp on when the room is occupied and raw brightness drops below 120 ADC.",
    is_active: true,
    priority: 20,
    source: "user",
    action_device: "light2",
    action_group: null,
    action_state: "ON",
    conditions: [
      {
        condition_id: 11,
        sensor_type: "brightness",
        operator: "<",
        value: "120",
        duration_seconds: 60,
        logic: "all",
      },
      {
        condition_id: 12,
        sensor_type: "occupancy",
        operator: "=",
        value: "true",
        duration_seconds: 0,
        logic: "all",
      },
    ],
    last_triggered_at: ago(21 * MIN),
    trigger_count: 42,
  },
  {
    rule_id: 3,
    rule_name: "Cool the room",
    description: "Run the fan while the room is warm and someone is in it.",
    is_active: true,
    priority: 15,
    source: "default",
    action_device: "fan",
    action_group: null,
    action_state: "ON",
    conditions: [
      {
        condition_id: 21,
        sensor_type: "temperature",
        operator: ">",
        value: "28",
        duration_seconds: 120,
        logic: "all",
      },
      {
        condition_id: 22,
        sensor_type: "occupancy",
        operator: "=",
        value: "true",
        duration_seconds: 0,
        logic: "all",
      },
    ],
    last_triggered_at: ago(53 * MIN),
    trigger_count: 31,
  },
  {
    rule_id: 1,
    rule_name: "Welcome light",
    description: "Turn the ceiling light on when someone walks into a dim room.",
    is_active: true,
    priority: 10,
    source: "default",
    action_device: "light1",
    action_group: null,
    action_state: "ON",
    conditions: [
      {
        condition_id: 1,
        sensor_type: "occupancy",
        operator: "=",
        value: "true",
        duration_seconds: 10,
        logic: "all",
      },
      {
        condition_id: 2,
        sensor_type: "brightness",
        operator: "<",
        value: "180",
        duration_seconds: 10,
        logic: "all",
      },
    ],
    last_triggered_at: todayAt(18, 12).toISOString(),
    trigger_count: 128,
  },
];

/* ------------------------------------------------------------------ actions */

function makeAction(partial: Omit<ActionDto, "command_id" | "command"> & { command_id?: string }): ActionDto {
  return {
    command_id: partial.command_id ?? `cmd_${partial.action_id}_${Math.round(NOW / 1000)}`,
    command: "SET",
    ...partial,
  };
}

const ACTION_SEED: ActionDto[] = [
  makeAction({
    action_id: 1042,
    device: "light2",
    previous_state: "OFF",
    new_state: "ON",
    execution_status: "OK",
    triggered_by: "automation",
    rule_id: 2,
    rule_name: "Dim room at night",
    requested_at: ago(21 * MIN),
    executed_at: ago(21 * MIN - 9_000),
    error_code: null,
    reason: "Raw brightness fell to 118 ADC while the room was occupied; the rule needs < 120 ADC for 60 s.",
  }),
  makeAction({
    action_id: 1041,
    device: "fan",
    previous_state: "OFF",
    new_state: "ON",
    execution_status: "OK",
    triggered_by: "automation",
    rule_id: 3,
    rule_name: "Cool the room",
    requested_at: ago(53 * MIN),
    executed_at: ago(53 * MIN - 12_000),
    error_code: null,
    reason: "Temperature stayed at 28.4 °C for 2 min and the room was occupied.",
  }),
  makeAction({
    action_id: 1040,
    device: "light3",
    previous_state: "ON",
    new_state: "OFF",
    execution_status: "OK",
    triggered_by: "manual",
    rule_id: null,
    rule_name: null,
    requested_at: ago(56 * MIN),
    executed_at: ago(56 * MIN - 24_000),
    error_code: null,
    reason: "Switched off from the dashboard.",
  }),
  makeAction({
    action_id: 1039,
    device: "light3",
    previous_state: "OFF",
    new_state: "ON",
    execution_status: "OK",
    triggered_by: "manual",
    rule_id: null,
    rule_name: null,
    requested_at: ago(95 * MIN),
    executed_at: ago(95 * MIN - 18_000),
    error_code: null,
    reason: "Turned on by the touch pad on the control board.",
  }),
  makeAction({
    action_id: 1038,
    device: "light1",
    previous_state: "OFF",
    new_state: "ON",
    execution_status: "OK",
    triggered_by: "manual",
    rule_id: null,
    rule_name: null,
    requested_at: ago(2 * HOUR + 22 * MIN),
    executed_at: ago(2 * HOUR + 22 * MIN - 800),
    error_code: null,
    reason: "Touch pad: all lights on.",
  }),
  makeAction({
    action_id: 1037,
    device: "light2",
    previous_state: "ON",
    new_state: "OFF",
    execution_status: "OK",
    triggered_by: "manual",
    rule_id: null,
    rule_name: null,
    requested_at: ago(2 * HOUR + 43 * MIN),
    executed_at: ago(2 * HOUR + 43 * MIN - 1_100),
    error_code: null,
    reason: "Switched off before leaving for class.",
  }),
  makeAction({
    action_id: 1036,
    device: "light3",
    previous_state: "OFF",
    new_state: "ON",
    execution_status: "TIMEOUT",
    triggered_by: "automation",
    rule_id: 1,
    rule_name: "Welcome light",
    requested_at: todayAt(16, 48).toISOString(),
    executed_at: null,
    error_code: "TIMEOUT",
    reason: "No acknowledgement from the control board within 5 s; command abandoned.",
  }),
  makeAction({
    action_id: 1035,
    device: "fan",
    previous_state: "ON",
    new_state: "OFF",
    execution_status: "OK",
    triggered_by: "manual",
    rule_id: null,
    rule_name: null,
    requested_at: todayAt(16, 20).toISOString(),
    executed_at: new Date(todayAt(16, 20).getTime() + 900).toISOString(),
    error_code: null,
    reason: "Switched off when the room cooled down.",
  }),
];

/* ------------------------------------------------------------------- events */

function sortDesc<T>(items: T[], getTime: (item: T) => string): T[] {
  return [...items].sort((a, b) => new Date(getTime(b)).getTime() - new Date(getTime(a)).getTime());
}

const EVENT_SEED: Array<Omit<EventDto, "event_id">> = [
  {
    occurred_at: ago(21 * MIN),
    device_id: "esp32_control_01",
    event_type: "automation",
    description: "Rule “Dim room at night” fired: raw brightness 118 ADC, room occupied.",
    source: "automation",
    payload: { rule_id: 2, action_id: 1042 },
  },
  {
    occurred_at: ago(53 * MIN),
    device_id: "esp32_sensor_01",
    event_type: "automation",
    description: "Rule “Cool the room” fired: 28.4 °C for 2 min, room occupied.",
    source: "automation",
    payload: { rule_id: 3, action_id: 1041 },
  },
  {
    occurred_at: todayAt(18, 42).toISOString(),
    device_id: "esp32_sensor_01",
    event_type: "motion",
    description: "Motion detected — room became occupied.",
    source: "sensor",
    payload: { value: true, pir: "hc-sr501" },
  },
  {
    occurred_at: todayAt(18, 5).toISOString(),
    device_id: "esp32_control_01",
    event_type: "touch",
    description: "Touch pad: all lights switched on.",
    source: "device",
    payload: { control: "all_lights", value: true },
  },
  {
    occurred_at: todayAt(17, 58).toISOString(),
    device_id: "esp32_control_01",
    event_type: "gesture",
    description: "Gesture “wave” recognised, confidence 0.82.",
    source: "device",
    payload: { gesture: "wave", confidence: 0.82 },
  },
  {
    occurred_at: todayAt(17, 40).toISOString(),
    device_id: "esp32_control_01",
    event_type: "device_status",
    description: "Control board came online.",
    source: "system",
    payload: { online: true, fw: "0.4.2" },
  },
  {
    occurred_at: todayAt(17, 38).toISOString(),
    device_id: null,
    event_type: "system",
    description: "Backend started on the local server.",
    source: "system",
    payload: { version: "0.1.0" },
  },
  {
    occurred_at: todayAt(16, 48).toISOString(),
    device_id: "esp32_control_01",
    event_type: "command",
    description: "Command for light3 timed out — no acknowledgement.",
    source: "automation",
    payload: { device: "light3", state: "ON", status: "TIMEOUT" },
  },
  {
    occurred_at: todayAt(16, 5).toISOString(),
    device_id: "esp32_sensor_01",
    event_type: "motion",
    description: "No motion for 2 min — room marked empty.",
    source: "sensor",
    payload: { value: false },
  },
  {
    occurred_at: todayAt(15, 32).toISOString(),
    device_id: "esp32_sensor_01",
    event_type: "motion",
    description: "Motion detected — room became occupied.",
    source: "sensor",
    payload: { value: true },
  },
  {
    occurred_at: todayAt(15, 30).toISOString(),
    device_id: "esp32_sensor_01",
    event_type: "device_status",
    description: "Sensor board came online.",
    source: "system",
    payload: { online: true, fw: "0.4.2" },
  },
];

/* --------------------------------------------------------- mutable store */

interface MockStore {
  devices: DeviceDto[];
  rules: AutomationRuleDto[];
  actions: ActionDto[];
  events: EventDto[];
  nextActionId: number;
  nextRuleId: number;
  nextConditionId: number;
  nextEventId: number;
}

const store: MockStore = {
  devices: DEVICE_SEED.map((device) => ({ ...device })),
  rules: RULE_SEED.map((rule) => ({
    ...rule,
    conditions: rule.conditions.map((condition) => ({ ...condition })),
  })),
  actions: sortDesc(ACTION_SEED, (action) => action.requested_at),
  events: sortDesc(EVENT_SEED, (event) => event.occurred_at).map((event, index) => ({
    ...event,
    event_id: 600 - index,
  })),
  nextActionId: 1043,
  nextRuleId: 4,
  nextConditionId: 100,
  nextEventId: 601,
};

function clone<T>(value: T): T {
  return structuredClone(value);
}

/* -------------------------------------------------------------------- reads */

export function mockDevices(): DeviceDto[] {
  return clone(store.devices);
}

export function mockActions(limit = 50): ActionDto[] {
  return clone(store.actions.slice(0, limit));
}

export function mockEvents(limit = 50): EventDto[] {
  return clone(store.events.slice(0, limit));
}

export function mockRules(): AutomationRuleDto[] {
  return clone(store.rules);
}

export function mockActivity(days = 7): DailyActivityBucketDto[] {
  const actions = [24, 19, 28, 22, 31, 26, 17];
  const triggers = [9, 7, 11, 8, 13, 10, 6];
  const buckets: DailyActivityBucketDto[] = [];
  const start = new Date(NOW);
  start.setHours(0, 0, 0, 0);
  for (let index = days - 1; index >= 0; index -= 1) {
    const day = new Date(start.getTime() - index * 24 * HOUR);
    const slot = (days - 1 - index) % 7;
    buckets.push({
      day: day.toISOString().slice(0, 10),
      actions: actions[slot] ?? 20,
      triggers: triggers[slot] ?? 8,
    });
  }
  return buckets;
}

export function mockDeviceUsage(): DeviceUsageDto[] {
  return [
    { device: "light1", on_count: 34, off_count: 31, total_on_seconds: 48_600 },
    { device: "light2", on_count: 21, off_count: 19, total_on_seconds: 21_600 },
    { device: "light3", on_count: 14, off_count: 13, total_on_seconds: 9_000 },
    { device: "fan", on_count: 12, off_count: 11, total_on_seconds: 30_200 },
  ];
}

export function mockEvaluations(ruleId: number): RuleEvaluationDto[] {
  const rule = store.rules.find((item) => item.rule_id === ruleId);
  if (!rule) return [];
  const base: Omit<RuleEvaluationDto, "evaluation_id" | "rule_id" | "rule_name">[] = [
    {
      evaluated_at: ago(21 * MIN),
      matched: true,
      outcome: "executed",
      detail: "Raw brightness 118 < 120 ADC for 61 s, occupancy true → command sent.",
      action_id: 1042,
    },
    {
      evaluated_at: ago(38 * MIN),
      matched: false,
      outcome: "no_change",
      detail: "Raw brightness 132 ADC — threshold not met.",
      action_id: null,
    },
    {
      evaluated_at: ago(64 * MIN),
      matched: true,
      outcome: "deduped",
      detail: "Conditions matched but light2 was already ON — no command issued.",
      action_id: null,
    },
    {
      evaluated_at: new Date(todayAt(19, 12).getTime()).toISOString(),
      matched: true,
      outcome: "executed",
      detail: "Conditions held; command queued and acknowledged in 0.4 s.",
      action_id: null,
    },
  ];
  return base.map((evaluation, index) => ({
    ...evaluation,
    evaluation_id: ruleId * 100 + index,
    rule_id: rule.rule_id,
    rule_name: rule.rule_name,
  }));
}

/* ---------------------------------------------------------------- mutations */

export function mockSendCommand(device: DeviceName, state: DeviceState, source: "manual" | "automation" | "llm" | "schedule" = "manual"): ActionDto {
  const target = store.devices.find((item) => item.device === device);
  if (!target) throw new Error(`Unknown device: ${device}`);
  const previous = target.state;
  target.state = state;
  target.last_seen_at = new Date(NOW).toISOString();
  const action: ActionDto = makeAction({
    action_id: store.nextActionId,
    command_id: `cmd_${store.nextActionId}_demo`,
    device,
    previous_state: previous,
    new_state: state,
    execution_status: "OK",
    triggered_by: source,
    rule_id: null,
    rule_name: null,
    requested_at: new Date(NOW).toISOString(),
    executed_at: new Date(NOW + 320).toISOString(),
    error_code: null,
    reason: source === "llm" ? "Requested through the local assistant." : "Switched from the dashboard.",
  });
  store.nextActionId += 1;
  store.actions.unshift(action);
  store.events.unshift({
    event_id: store.nextEventId,
    occurred_at: action.requested_at,
    device_id: "esp32_control_01",
    event_type: "command",
    description: `${DEVICE_LABELS[device]} switched ${state.toLowerCase()}.`,
    source,
    payload: { device, state, source },
  });
  store.nextEventId += 1;
  return clone(action);
}

export function mockCreateRule(body: CreateRuleBody): AutomationRuleDto {
  const rule: AutomationRuleDto = {
    rule_id: store.nextRuleId,
    rule_name: body.rule_name,
    description: body.description ?? null,
    is_active: true,
    priority: body.priority ?? 25,
    source: "user",
    action_device: body.action_device ?? null,
    action_group: body.action_group ?? null,
    action_state: body.action_state,
    conditions: body.conditions.map((condition, index) => {
      const dto: RuleConditionDto = {
        condition_id: store.nextConditionId + index,
        sensor_type: condition.sensor_type,
        operator: condition.operator,
        value: condition.value,
        duration_seconds: condition.duration_seconds ?? 0,
        logic: condition.logic ?? "all",
      };
      return dto;
    }),
    last_triggered_at: null,
    trigger_count: 0,
  };
  store.nextConditionId += rule.conditions.length;
  store.nextRuleId += 1;
  store.rules.unshift(rule);
  return clone(rule);
}

export function mockUpdateRule(
  ruleId: number,
  patch: { is_active?: boolean; rule_name?: string; priority?: number },
): AutomationRuleDto {
  const rule = store.rules.find((item) => item.rule_id === ruleId);
  if (!rule) throw new Error(`Unknown rule: ${ruleId}`);
  if (typeof patch.is_active === "boolean") rule.is_active = patch.is_active;
  if (typeof patch.rule_name === "string") rule.rule_name = patch.rule_name;
  if (typeof patch.priority === "number") rule.priority = patch.priority;
  return clone(rule);
}

/* ------------------------------------------------------------- explanations */

function conditionSentence(condition: RuleConditionDto): string {
  const value =
    condition.sensor_type === "occupancy"
      ? condition.value === "true"
        ? "the room is occupied"
        : "the room is empty"
      : `${condition.operator} ${condition.value} ${
          condition.sensor_type === "temperature" ? "°C" : condition.sensor_type === "brightness" ? "ADC" : "%"
        }`;
  if (condition.sensor_type === "occupancy") return value;
  const duration = condition.duration_seconds > 0 ? ` for ${condition.duration_seconds} s` : "";
  return `${condition.sensor_type} ${value}${duration}`;
}

function evidenceFor(action: ActionDto): ExplainResultDto["evidence"]["events"] {
  const center = new Date(action.requested_at).getTime();
  return store.events
    .filter((event) => {
      const delta = new Date(event.occurred_at).getTime() - center;
      if (delta > 0 || delta < -30 * MIN) return false;
      // The rule step in the timeline already carries the automation match;
      // only keep the events that describe what the room was doing before it.
      if (event.event_type === "automation" || event.event_type === "command" || event.event_type === "ack") return false;
      return event.device_id === "esp32_sensor_01" || event.event_type === "touch" || event.event_type === "gesture";
    })
    .slice(0, 3);
}

function explainAction(action: ActionDto): ExplainResultDto {
  const rule = action.rule_id ? store.rules.find((item) => item.rule_id === action.rule_id) ?? null : null;
  const label = DEVICE_LABELS[action.device as DeviceName] ?? action.device;
  const state = action.executed_at
    ? new Date(action.executed_at)
    : new Date(action.requested_at);
  const clock = `${String(state.getHours()).padStart(2, "0")}:${String(state.getMinutes()).padStart(2, "0")}`;
  let answer: string;

  if (rule && action.execution_status === "TIMEOUT") {
    answer = `The ${label.toLowerCase()} was asked to turn ${action.new_state.toLowerCase()} at ${clock}, but the control board never acknowledged the command. After 5 seconds the server marked the action as timed out and left the previous state in place. This usually means the ESP32 lost Wi-Fi or the command topic was not received.`;
  } else if (rule) {
    const conditions = rule.conditions.map((condition) => conditionSentence(condition)).join(" and ");
    answer = `The ${label.toLowerCase()} turned ${action.new_state.toLowerCase()} at ${clock} because the automation “${rule.rule_name}” matched. It requires ${conditions}, and both the sensor history and occupancy state agreed at that moment. The server sent the command over MQTT and the control board acknowledged it.`;
  } else {
    answer = `The ${label.toLowerCase()} was switched ${action.new_state.toLowerCase()} at ${clock} by a person, from ${
      action.reason?.includes("touch") ? "the touch pad on the control board" : "the dashboard"
    }. No automation rule was involved — the action log records the source as manual, so the room is only following a direct request.`;
  }

  const sensorSnapshot: Record<string, unknown> | null = rule
    ? {
        temperature: SENSOR_ANCHORS.temperature - 0.3,
        humidity: SENSOR_ANCHORS.humidity + 1,
        brightness: action.rule_id === 2 ? 118 : Math.round(SENSOR_ANCHORS.brightness),
        occupancy: true,
        recorded_at: new Date(new Date(action.requested_at).getTime() - 4_000).toISOString(),
      }
    : {
        temperature: SENSOR_ANCHORS.temperature,
        humidity: SENSOR_ANCHORS.humidity,
        brightness: Math.round(SENSOR_ANCHORS.brightness),
        occupancy: true,
        recorded_at: new Date(new Date(action.requested_at).getTime() - 4_000).toISOString(),
      };

  return {
    question: `Why did the ${label.toLowerCase()} turn ${action.new_state.toLowerCase()}?`,
    answer,
    evidence: {
      action: clone(action),
      rule: rule ? clone(rule) : null,
      events: clone(evidenceFor(action)),
      sensor_snapshot: sensorSnapshot,
    },
  };
}

export function mockExplain(body: { question?: string; action_id?: number } = {}): ExplainResultDto {
  const question = body.question?.trim() ?? "";
  const lower = question.toLowerCase();
  let action: ActionDto | undefined;

  if (body.action_id) {
    action = store.actions.find((item) => item.action_id === body.action_id);
  }
  if (!action) {
    if (lower.includes("fan")) action = store.actions.find((item) => item.device === "fan" && item.rule_id !== null);
    else if (lower.includes("off") || lower.includes("turn off")) action = store.actions.find((item) => item.new_state === "OFF");
    else if (lower.includes("bedside") || lower.includes("light3")) action = store.actions.find((item) => item.device === "light3");
    else if (lower.includes("ceiling") || lower.includes("light1")) action = store.actions.find((item) => item.device === "light1");
    else if (lower.includes("didn't") || lower.includes("did not") || lower.includes("timeout")) {
      action = store.actions.find((item) => item.execution_status === "TIMEOUT");
    } else action = store.actions.find((item) => item.rule_id !== null);
  }
  const fallback = store.actions[0];
  const resolved = action ?? fallback;
  if (!resolved) throw new Error("No actions recorded yet");
  const result = explainAction(resolved);
  if (question) result.question = question;
  return result;
}

/* --------------------------------------------------------------- assistant */

export interface AssistantReply extends AssistantIntentDto {
  intent: IntentKind;
}

function allLightNames(): DeviceName[] {
  return ["light1", "light2", "light3"];
}

export function mockAssistant(text: string): AssistantReply {
  const lower = text.toLowerCase();
  const mentionsFan = /\bfan\b/.test(lower);
  const mentionsAllLights = /all (the )?lights|every light|lights off|lights on|all lights/.test(lower);
  const wantsOff = /turn off|switch off|shut off|lights off|fan off|off\b/.test(lower) && !/turn on|switch on|lights on/.test(lower);
  const wantsOn = /turn on|switch on|lights on|fan on/.test(lower);

  if (/(turn|switch|shut)\b.*\b(on|off)\b/.test(lower) && !/create|rule|automation|when/.test(lower)) {
    const actions: ActionDto[] = [];
    if (mentionsAllLights && !mentionsFan) {
      for (const device of allLightNames()) {
        const current = store.devices.find((item) => item.device === device);
        const next = wantsOff ? "OFF" : "ON";
        if (current && current.state !== next) actions.push(mockSendCommand(device, next, "llm"));
        else actions.push(mockSendCommand(device, next, "llm"));
      }
      const verb = wantsOff ? "off" : "on";
      return {
        intent: "DEVICE_CONTROL",
        confidence: 0.94,
        device: "all_lights",
        state: wantsOff ? "OFF" : "ON",
        reply: `Done — all three lights are ${verb}. The commands went straight to the control board on your local network.`,
        action: actions[0] ?? null,
        data: { actions },
      };
    }
    const device: DeviceName = mentionsFan ? "fan" : lower.includes("bedside") || lower.includes("light3") ? "light3" : lower.includes("desk") || lower.includes("light2") ? "light2" : "light1";
    const wantedState: DeviceState = wantsOff ? "OFF" : wantsOn ? "ON" : "ON";
    const action = mockSendCommand(device, wantedState, "llm");
    const label = DEVICE_LABELS[device].toLowerCase();
    return {
      intent: "DEVICE_CONTROL",
      confidence: 0.93,
      device,
      state: wantedState,
      reply: `${DEVICE_LABELS[device]} turned ${wantedState.toLowerCase()}. Local command, acknowledged by the board — nothing left the server.`,
      action,
      data: { actions: [action], device_label: label },
    };
  }

  if (/(create|add|make|set up)\b.*(rule|automation)|when .* then /.test(lower)) {
    const draft = mockParseRuleText(text);
    const rule = mockCreateRule(draft);
    return {
      intent: "CREATE_AUTOMATION",
      confidence: 0.88,
      reply: `Created “${rule.rule_name}”. It is active now, and the server will evaluate it against live sensor data. You can edit or pause it on the Automations page.`,
      rule,
      data: { rule },
    };
  }

  if (/(why|explain|reason).*(light|fan|on|off)|why did|why is|why was/.test(lower)) {
    const explanation = mockExplain({ question: text });
    return {
      intent: "EXPLAIN_ACTION",
      confidence: 0.91,
      reply: explanation.answer,
      action: explanation.evidence.action,
      rule: explanation.evidence.rule,
      data: { explanation },
    };
  }

  if (/(temperature|humidity|hot|cold|humid|bright|dark|lux|adc|sensor|room|occupied)/.test(lower)) {
    return {
      intent: "QUERY_SENSOR",
      confidence: 0.9,
      reply: `Right now the room is ${SENSOR_ANCHORS.temperature.toFixed(1)} °C and ${SENSOR_ANCHORS.humidity}% humidity, with a raw brightness reading of ${SENSOR_ANCHORS.brightness} ADC. The motion sensor last triggered at 18:42 and marks the room as occupied.`,
      data: { sensor: mockLatest() },
    };
  }

  if (/(hello|hi|hey|good evening|namaste)/.test(lower)) {
    return {
      intent: "UNKNOWN",
      confidence: 0.5,
      reply: "Hi! I run on the machine in this room — no cloud. I can switch the lights and fan, create automation rules, and explain why the room did something. What do you need?",
    };
  }

  if (/(privacy|internet|cloud|offline|data|server|ollama)/.test(lower)) {
    return {
      intent: "UNKNOWN",
      confidence: 0.72,
      reply: "Everything you see is served by the computer in this room. Sensor readings stay in InfluxDB, rules and actions in MySQL, and the language model runs through Ollama on the same machine. If the internet cable is pulled, this keeps working.",
    };
  }

  return {
    intent: "UNKNOWN",
    confidence: 0.4,
    reply: "I understood that as a general question rather than a room command. I can switch a light or the fan, explain an action, report the latest sensor readings, or create a rule — try one of the suggestions below.",
  };
}

/* ------------------------------------------------------ natural-language rule */

export interface RuleDraft {
  rule_name: string;
  description: string;
  action_device: DeviceName;
  action_state: DeviceState;
  conditions: Array<{
    sensor_type: RuleConditionDto["sensor_type"];
    operator: RuleConditionDto["operator"];
    value: string;
    duration_seconds: number;
  }>;
}

export const RULE_TEXT_EXAMPLES = [
  "When the temperature goes above 29 °C for 2 minutes, turn on the fan",
  "If the room is dark and occupied, switch on the desk lamp",
  "Turn off the ambient light when humidity is above 70%",
];

export function mockParseRuleText(text: string): RuleDraft {
  const lower = text.toLowerCase();
  const numeric = /(\d+(?:\.\d+)?)/.exec(lower);
  const number = numeric?.[1] ? Number.parseFloat(numeric[1]) : null;

  let sensor: RuleDraft["conditions"][number]["sensor_type"] = "temperature";
  if (/humid|moist/.test(lower)) sensor = "humidity";
  else if (/bright|lux|adc|dark|light level/.test(lower)) sensor = "brightness";
  else if (/motion|occupied|occupancy|presence|someone|room is empty/.test(lower)) sensor = "occupancy";

  let device: DeviceName = "light1";
  if (/\bfan\b/.test(lower)) device = "fan";
  else if (/bedside|ambient|light ?3|night lamp/.test(lower)) device = "light3";
  else if (/desk|lamp|light ?2|study/.test(lower)) device = "light2";
  else if (/ceiling|light ?1|main light/.test(lower)) device = "light1";

  const action_state: DeviceState = /(turn off|switch off|shut off|\boff\b)/.test(lower) && !/(on\b)/.test(lower) ? "OFF" : "ON";
  const durationMatch = /for\s+(\d+)\s*(second|sec|minute|min)/.exec(lower);
  const duration_seconds = durationMatch
    ? Number.parseInt(durationMatch[1] ?? "0", 10) * ((durationMatch[2] ?? "second").startsWith("min") ? 60 : 1)
    : 60;

  let operator: RuleDraft["conditions"][number]["operator"] = ">";
  if (sensor === "occupancy") {
    operator = "=";
  } else if (/(below|under|less than|lower than|drops? below|darker)/.test(lower)) {
    operator = "<";
  } else if (/(above|over|higher|more than|hotter|warmer|exceeds)/.test(lower)) {
    operator = ">";
  } else if (/(between|equal|exactly)/.test(lower)) {
    operator = "=";
  }

  const fallbackValue: Record<string, number> = { temperature: 29, humidity: 60, brightness: 120, occupancy: 1 };
  const value = sensor === "occupancy" ? "true" : String(number ?? fallbackValue[sensor] ?? 29);

  const deviceLabel = DEVICE_LABELS[device];
  const stateWord = action_state === "ON" ? "on" : "off";
  const conditionPhrase =
    sensor === "occupancy"
      ? "the room is occupied"
      : `${sensor === "temperature" ? "temperature" : sensor === "brightness" ? "brightness" : "humidity"} is ${operator === "<" ? "below" : "above"} ${value}${sensor === "temperature" ? " °C" : sensor === "brightness" ? " ADC" : unitFor(sensor)}`;
  const ruleName = `${deviceLabel} ${stateWord} when ${conditionPhrase}`.replace(/\s+/g, " ");

  return {
    rule_name: ruleName.length > 64 ? `${ruleName.slice(0, 61)}…` : ruleName,
    description: `Created from: “${text.trim()}”`,
    action_device: device,
    action_state,
    conditions: [
      {
        sensor_type: sensor,
        operator,
        value,
        duration_seconds,
      },
    ],
  };
}

function unitFor(sensor: RuleDraft["conditions"][number]["sensor_type"]): string {
  return sensor === "humidity" ? "%" : "";
}

/* ----------------------------------------------------------- static copy */

export const ASSISTANT_SUGGESTIONS = [
  "Turn off all the lights",
  "Cozy mode",
  "Why did the desk lamp turn on?",
  "Average temperature today?",
  "Turn on the lights at 7 pm",
  "List my automations",
];

export const EXPLAIN_PRESETS = [
  "Why did the desk lamp turn on?",
  "Why is the fan running?",
  "Why was the ambient light switched off?",
  "Why didn't the ceiling light turn on?",
];
