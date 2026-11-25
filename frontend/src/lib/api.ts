/**
 * Typed API layer for the local backend.
 *
 * Every call attempts the real REST endpoint first and falls back to the
 * deterministic fixtures in `mock-data.ts` when the backend is not running.
 * A short circuit breaker avoids hammering a dead server from every widget, so
 * the demo stays instant with the backend down.
 */

import type {
  ActionDto,
  AssistantIntentDto,
  AutomationRuleDto,
  CommandResponseDto,
  CreateRuleBody,
  DailyActivityBucketDto,
  DeviceDto,
  DeviceUsageDto,
  EventDto,
  ExplainResultDto,
  HealthDto,
  ListResponse,
  RuleEvaluationDto,
  SensorHistoryDto,
  SensorLatestDto,
} from "@smarthome/shared";
import { mockAssistant, mockCreateRule, mockExplain, mockParseRuleText, mockSendCommand, mockUpdateRule } from "./mock-data";
import {
  mockActivity,
  mockActions,
  mockDevices,
  mockDeviceUsage,
  mockEvaluations,
  mockEvents,
  mockHealth,
  mockLatest,
  mockRules,
  mockSensorHistory,
} from "./mock-data";

export const API_BASE = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000").replace(/\/+$/, "");
export const GRAFANA_URL = (process.env.NEXT_PUBLIC_GRAFANA_URL ?? "").replace(/\/+$/, "");
export const FORCE_MOCK = process.env.NEXT_PUBLIC_FORCE_MOCK === "1";

const REQUEST_TIMEOUT_MS = 2_500;
const CIRCUIT_AFTER_FAILURES = 2;
const CIRCUIT_COOLDOWN_MS = 15_000;
const MOCK_READ_DELAY_MS = 140;
const MOCK_WRITE_DELAY_MS = 620;

export type Source = "live" | "mock";

export interface Fetched<T> {
  data: T;
  source: Source;
}

let consecutiveFailures = 0;
let circuitOpenUntil = 0;

function noteFailure(): void {
  consecutiveFailures += 1;
  if (consecutiveFailures >= CIRCUIT_AFTER_FAILURES) {
    circuitOpenUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
  }
}

function noteSuccess(): void {
  consecutiveFailures = 0;
  circuitOpenUntil = 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

async function http<T>(path: string, init?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      ...init,
      signal: controller.signal,
      cache: "no-store",
      headers: {
        accept: "application/json",
        ...(init?.body ? { "content-type": "application/json" } : {}),
        ...init?.headers,
      },
    });
    if (!response.ok) throw new Error(`Request failed: ${response.status}`);
    return (await response.json()) as T;
  } finally {
    window.clearTimeout(timer);
  }
}

async function withFallback<T>(
  live: () => Promise<T>,
  fallback: () => T,
  mockDelay = MOCK_READ_DELAY_MS,
): Promise<Fetched<T>> {
  if (!FORCE_MOCK && Date.now() >= circuitOpenUntil) {
    try {
      const data = await live();
      noteSuccess();
      return { data, source: "live" };
    } catch {
      noteFailure();
    }
  }
  if (mockDelay > 0) await sleep(mockDelay);
  return { data: fallback(), source: "mock" };
}

/**
 * Manual control may answer with the full action or with the grouped
 * `CommandResponseDto` (one result per device). The UI shows a single action,
 * so normalise both shapes.
 */
function normalizeCommandResponse(
  response: ActionDto | CommandResponseDto,
  device: DeviceDto["device"],
  state: DeviceDto["state"],
  source: "manual" | "automation" | "llm" | "schedule",
): ActionDto {
  if (!("results" in response)) return response;
  {
    const first = response.results[0];
    return {
      action_id: first?.action_id ?? 0,
      command_id: first?.command_id ?? `cmd_${Date.now()}`,
      device: first?.device ?? device,
      command: "SET",
      previous_state: null,
      new_state: first?.state ?? state,
      execution_status: first?.status ?? "PENDING",
      triggered_by: source,
      rule_id: null,
      rule_name: null,
      requested_at: new Date().toISOString(),
      executed_at: null,
      error_code: null,
      reason: first?.deduped ? "Already in the requested state — command deduplicated." : "Manual command accepted.",
    };
  }
  return response as ActionDto;
}

/** Endpoints may return a bare array or a `ListResponse` envelope. */
function asList<T>(payload: T[] | ListResponse<T>): T[] {
  return Array.isArray(payload) ? payload : payload.items;
}

export const api = {
  health(): Promise<Fetched<HealthDto>> {
    return withFallback(() => http<HealthDto>("/api/health"), () => mockHealth());
  },

  latestSensors(): Promise<Fetched<SensorLatestDto>> {
    return withFallback(() => http<SensorLatestDto>("/api/sensors/latest"), () => mockLatest());
  },

  sensorHistory(sensor: string, range = "24h", window = "5m"): Promise<Fetched<SensorHistoryDto>> {
    const query = `sensor=${encodeURIComponent(sensor)}&range=${encodeURIComponent(range)}&window=${encodeURIComponent(window)}`;
    return withFallback(() => http<SensorHistoryDto>(`/api/sensors/history?${query}`), () => mockSensorHistory(sensor, range));
  },

  devices(): Promise<Fetched<DeviceDto[]>> {
    return withFallback(
      async () => asList(await http<DeviceDto[] | ListResponse<DeviceDto>>("/api/devices")),
      () => mockDevices(),
    );
  },

  actions(limit = 20): Promise<Fetched<ActionDto[]>> {
    return withFallback(
      async () => asList(await http<ActionDto[] | ListResponse<ActionDto>>(`/api/actions?limit=${limit}`)),
      () => mockActions(limit),
    );
  },

  events(limit = 20): Promise<Fetched<EventDto[]>> {
    return withFallback(
      async () => asList(await http<EventDto[] | ListResponse<EventDto>>(`/api/events?limit=${limit}`)),
      () => mockEvents(limit),
    );
  },

  automations(): Promise<Fetched<AutomationRuleDto[]>> {
    return withFallback(
      async () => asList(await http<AutomationRuleDto[] | ListResponse<AutomationRuleDto>>("/api/automations")),
      () => mockRules(),
    );
  },

  evaluations(ruleId: number, limit = 8): Promise<Fetched<RuleEvaluationDto[]>> {
    return withFallback(
      async () =>
        asList(
          await http<RuleEvaluationDto[] | ListResponse<RuleEvaluationDto>>(
            `/api/automations/${ruleId}/evaluations?limit=${limit}`,
          ),
        ),
      () => mockEvaluations(ruleId),
    );
  },

  activity(days = 7): Promise<Fetched<DailyActivityBucketDto[]>> {
    return withFallback(
      async () => asList(await http<DailyActivityBucketDto[] | ListResponse<DailyActivityBucketDto>>(`/api/stats/activity?days=${days}`)),
      () => mockActivity(days),
    );
  },

  deviceUsage(days = 7): Promise<Fetched<DeviceUsageDto[]>> {
    return withFallback(
      async () => asList(await http<DeviceUsageDto[] | ListResponse<DeviceUsageDto>>(`/api/stats/device-usage?days=${days}`)),
      () => mockDeviceUsage(),
    );
  },

  async sendCommand(
    device: DeviceDto["device"],
    state: DeviceDto["state"],
    source: "manual" | "automation" | "llm" | "schedule" = "manual",
  ): Promise<Fetched<ActionDto>> {
    return withFallback(
      async () => {
        const response = await http<ActionDto | CommandResponseDto>(`/api/devices/${device}/commands`, {
          method: "POST",
          body: JSON.stringify({ state, source }),
        });
        return normalizeCommandResponse(response, device, state, source);
      },
      () => mockSendCommand(device, state, source),
      MOCK_WRITE_DELAY_MS,
    );
  },

  async createAutomation(body: CreateRuleBody): Promise<Fetched<AutomationRuleDto>> {
    return withFallback(
      () =>
        http<AutomationRuleDto>("/api/automations", {
          method: "POST",
          body: JSON.stringify(body),
        }),
      () => mockCreateRule(body),
      MOCK_WRITE_DELAY_MS,
    );
  },

  async updateAutomation(
    ruleId: number,
    body: { is_active?: boolean; rule_name?: string; priority?: number },
  ): Promise<Fetched<AutomationRuleDto>> {
    return withFallback(
      () =>
        http<AutomationRuleDto>(`/api/automations/${ruleId}`, {
          method: "PATCH",
          body: JSON.stringify(body),
        }),
      () => mockUpdateRule(ruleId, body),
      MOCK_WRITE_DELAY_MS,
    );
  },

  async explain(body: { question?: string; action_id?: number }): Promise<Fetched<ExplainResultDto>> {
    return withFallback(
      () =>
        http<ExplainResultDto>("/api/explain", {
          method: "POST",
          body: JSON.stringify(body),
        }),
      () => mockExplain(body),
    );
  },

  async assistant(text: string): Promise<Fetched<AssistantIntentDto>> {
    return withFallback(
      () =>
        http<AssistantIntentDto>("/api/assistant/intent", {
          method: "POST",
          body: JSON.stringify({ text }),
        }),
      () => mockAssistant(text),
      MOCK_WRITE_DELAY_MS,
    );
  },

  parseRuleText(text: string) {
    return mockParseRuleText(text);
  },
};

export type Api = typeof api;
