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

export const API_BASE = (process.env.NEXT_PUBLIC_API_URL ?? "").replace(/\/+$/, "");
export const GRAFANA_URL = (process.env.NEXT_PUBLIC_GRAFANA_URL ?? "").replace(/\/+$/, "");
export const FORCE_MOCK = process.env.NEXT_PUBLIC_FORCE_MOCK === "1";

const REQUEST_TIMEOUT_MS = 2_500;
/** Local CPU inference is slow: intent ≈ 5–9 s warm / up to ~26 s cold, explain ≈ 20 s. */
const AI_TIMEOUT_MS = 90_000;
/** whisper.cpp: ~2.5–3.5 s STT plus upload; the backend caps the child process at 60 s. */
const STT_TIMEOUT_MS = 75_000;
/** Piper: < 1 s synthesis; still allow for a loaded machine. */
const TTS_TIMEOUT_MS = 30_000;
const CIRCUIT_AFTER_FAILURES = 2;
const CIRCUIT_COOLDOWN_MS = 15_000;
const MOCK_READ_DELAY_MS = 140;
const MOCK_WRITE_DELAY_MS = 620;
/** `POST /api/voice/speak` rejects text longer than this (enforced by the backend). */
const MAX_SPEECH_CHARS = 600;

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

async function http<T>(path: string, init?: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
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

/* ----------------------------------------------------------------- voice */

/**
 * The voice endpoints have no honest mock counterpart: a transcript or a WAV
 * cannot be invented without pretending the mic worked. These calls therefore
 * bypass the mock fallback and return an explicit, renderable failure state.
 * None of them throws.
 */
export type VoiceFailureCode =
  | "unsupported"
  | "permission-denied"
  | "no-microphone"
  | "no-input"
  | "no-speech"
  | "unavailable"
  | "timeout"
  | "cancelled"
  | "failed";

export interface VoiceFailure {
  ok: false;
  code: VoiceFailureCode;
  message: string;
}

export type VoiceResult<T> = { ok: true; data: T } | VoiceFailure;

export interface TranscriptDto {
  text: string;
  latency_ms?: number;
}

export interface SpeechDto {
  blob: Blob;
  /** Server-side synthesis time from `x-tts-latency-ms`, when present. */
  latencyMs: number | null;
}

interface ErrorBody {
  error?: string;
  message?: string;
}

async function readErrorBody(response: Response): Promise<ErrorBody> {
  try {
    const body = (await response.json()) as ErrorBody | null;
    return body ?? {};
  } catch {
    return {};
  }
}

function voiceFailure(
  error: unknown,
  callerSignal: AbortSignal | undefined,
  timedOut: boolean,
): VoiceFailure {
  if (callerSignal?.aborted) {
    return { ok: false, code: "cancelled", message: "Voice request cancelled." };
  }
  const aborted = error instanceof DOMException && error.name === "AbortError";
  if (timedOut || aborted) {
    return {
      ok: false,
      code: "timeout",
      message: "The local voice service did not answer in time. Check the backend, then try a shorter clip.",
    };
  }
  return {
    ok: false,
    code: "unavailable",
    message: `Could not reach the local backend${API_BASE ? ` at ${API_BASE}` : ""}. Check that it is running, then try again.`,
  };
}

function abortScope(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void; timedOut: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;
  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const forward = (): void => controller.abort();
  callerSignal?.addEventListener("abort", forward, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      window.clearTimeout(timer);
      callerSignal?.removeEventListener("abort", forward);
    },
    timedOut: () => timedOut,
  };
}

/** Keep a reply under the backend's 600-character TTS limit, on a word boundary. */
function speechSafeText(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= MAX_SPEECH_CHARS) return clean;
  const clipped = clean.slice(0, MAX_SPEECH_CHARS);
  const sentence = clipped.lastIndexOf(". ");
  if (sentence > MAX_SPEECH_CHARS / 2) return clipped.slice(0, sentence + 1);
  const word = clipped.lastIndexOf(" ");
  return word > 0 ? clipped.slice(0, word) : clipped;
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

  async action(actionId: number): Promise<Fetched<ActionDto>> {
    return withFallback(
      async () => {
        const detail = await http<{ action: ActionDto }>(`/api/actions/${actionId}`);
        return detail.action;
      },
      () => {
        const found = mockActions(50).find((action) => action.action_id === actionId);
        return found ?? mockActions(1)[0]!;
      },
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
        http<ExplainResultDto>(
          "/api/explain",
          {
            method: "POST",
            body: JSON.stringify(body),
          },
          AI_TIMEOUT_MS,
        ),
      () => mockExplain(body),
    );
  },

  async assistant(text: string, sessionId?: string): Promise<Fetched<AssistantIntentDto>> {
    return withFallback(
      () =>
        http<AssistantIntentDto>(
          "/api/assistant/intent",
          {
            method: "POST",
            body: JSON.stringify({ text, ...(sessionId ? { session_id: sessionId } : {}) }),
          },
          AI_TIMEOUT_MS,
        ),
      () => mockAssistant(text),
      MOCK_WRITE_DELAY_MS,
    );
  },

  /**
   * Offline speech-to-text: posts raw MediaRecorder bytes to the local
   * whisper.cpp endpoint. Never throws, never substitutes a fake transcript.
   */
  async transcribeAudio(audio: Blob, options: { signal?: AbortSignal } = {}): Promise<VoiceResult<TranscriptDto>> {
    if (FORCE_MOCK) {
      return {
        ok: false,
        code: "unavailable",
        message: "Voice input needs the live backend; demo mode (NEXT_PUBLIC_FORCE_MOCK) is on.",
      };
    }
    if (audio.size === 0) {
      return { ok: false, code: "no-input", message: "The recording was empty — try again and speak a little longer." };
    }
    const baseType = audio.type.split(";")[0];
    const mimeType = baseType?.trim().toLowerCase() || "audio/webm";
    const scope = abortScope(options.signal, STT_TIMEOUT_MS);
    try {
      // One quick retry for 5xx: the backend may have been restarting or the
      // dev proxy briefly lost the connection.
      let response = await fetch(`${API_BASE}/api/voice/transcribe`, {
        method: "POST",
        headers: { "content-type": mimeType },
        body: audio,
        signal: scope.signal,
        cache: "no-store",
      });
      if (response.status >= 500) {
        await new Promise((resolve) => window.setTimeout(resolve, 400));
        response = await fetch(`${API_BASE}/api/voice/transcribe`, {
          method: "POST",
          headers: { "content-type": mimeType },
          body: audio,
          signal: scope.signal,
          cache: "no-store",
        });
      }
      if (!response.ok) {
        const body = await readErrorBody(response);
        if (body.error === "STT_FAILED") {
          if (/no text|empty|returned no/i.test(body.message ?? "")) {
            return {
              ok: false,
              code: "no-speech",
              message: "Whisper didn't catch any words — try again, a little closer to the mic.",
            };
          }
          return {
            ok: false,
            code: "failed",
            message: "The local speech recogniser could not read that clip. Try again from a quieter spot.",
          };
        }
        if (body.error === "AUDIO_REQUIRED") {
          return { ok: false, code: "no-input", message: "The recording was empty — try again and speak a little longer." };
        }
        if (response.status === 413) {
          return { ok: false, code: "failed", message: "That recording was too large. Try a shorter clip." };
        }
        if (response.status >= 500) {
          return {
            ok: false,
            code: "failed",
            message:
              "The local server was busy or restarting — the mic clip could not be processed. Try again in a moment.",
          };
        }
        if (response.status === 404) {
          return {
            ok: false,
            code: "unsupported",
            message: "This backend does not expose speech recognition yet. Update the server, then try again.",
          };
        }
        return {
          ok: false,
          code: "failed",
          message: `Speech recognition failed on the local server (HTTP ${response.status}).`,
        };
      }
      const payload = (await response.json()) as Partial<TranscriptDto> | null;
      const text = typeof payload?.text === "string" ? payload.text.trim() : "";
      if (text.length === 0) {
        return { ok: false, code: "no-speech", message: "Whisper didn't catch any words — try again, a little closer to the mic." };
      }
      return {
        ok: true,
        data: {
          text,
          ...(typeof payload?.latency_ms === "number" ? { latency_ms: payload.latency_ms } : {}),
        },
      };
    } catch (error) {
      return voiceFailure(error, options.signal, scope.timedOut());
    } finally {
      scope.cleanup();
    }
  },

  /**
   * Offline text-to-speech: returns a WAV Blob the caller can play. Failures
   * are returned so the chat can degrade silently to text.
   */
  async speak(text: string, options: { signal?: AbortSignal } = {}): Promise<VoiceResult<SpeechDto>> {
    if (FORCE_MOCK) {
      return {
        ok: false,
        code: "unavailable",
        message: "Speech replies need the live backend; demo mode (NEXT_PUBLIC_FORCE_MOCK) is on.",
      };
    }
    const speech = speechSafeText(text);
    if (speech.length === 0) return { ok: false, code: "no-input", message: "There was nothing to speak." };
    const scope = abortScope(options.signal, TTS_TIMEOUT_MS);
    try {
      const response = await fetch(`${API_BASE}/api/voice/speak`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "audio/wav" },
        body: JSON.stringify({ text: speech }),
        signal: scope.signal,
        cache: "no-store",
      });
      if (!response.ok) {
        const body = await readErrorBody(response);
        if (body.error === "TTS_FAILED") {
          return { ok: false, code: "failed", message: "The local speech synthesiser failed. Replies stay on screen." };
        }
        if (response.status >= 500) {
          return {
            ok: false,
            code: "failed",
            message:
              "The local server was busy or restarting — the mic clip could not be processed. Try again in a moment.",
          };
        }
        if (response.status === 404) {
          return { ok: false, code: "unsupported", message: "This backend does not expose speech synthesis yet." };
        }
        return {
          ok: false,
          code: "failed",
          message: `Speech synthesis failed on the local server (HTTP ${response.status}).`,
        };
      }
      const blob = await response.blob();
      if (blob.size === 0) {
        return { ok: false, code: "failed", message: "The local speech synthesiser returned an empty file." };
      }
      const latency = Number.parseInt(response.headers.get("x-tts-latency-ms") ?? "", 10);
      return { ok: true, data: { blob, latencyMs: Number.isFinite(latency) ? latency : null } };
    } catch (error) {
      return voiceFailure(error, options.signal, scope.timedOut());
    } finally {
      scope.cleanup();
    }
  },

  parseRuleText(text: string) {
    return mockParseRuleText(text);
  },
};

export type Api = typeof api;
