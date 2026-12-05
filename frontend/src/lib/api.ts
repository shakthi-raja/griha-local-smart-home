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
  AssistantPhase,
  AssistantStreamEvent,
  AutomationRuleDto,
  CommandResponseDto,
  CreateRuleBody,
  DailyActivityBucketDto,
  DeviceDto,
  DeviceUsageDto,
  EventDto,
  ExplainPhase,
  ExplainResultDto,
  ExplainStreamEvent,
  HealthDto,
  ListResponse,
  RealtimeEvent,
  RealtimeSnapshot,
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
      error_code: first?.error_code ?? null,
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

/* ------------------------------------------------------------- streaming */

/**
 * Progressive AI responses over Server-Sent Events.
 *
 * Wire format: `event: <name>` + `data: <json>` frames separated by a blank
 * line. Each parsed event is handed to `onEvent`; the promise resolves once the
 * terminal event (`final` for explanations, `reply` for the assistant) has been
 * dispatched. Failures that happen after the stream opened reject with a
 * `StreamError` — a server-sent `error` event carries the server's message.
 *
 * A stream that cannot be opened at all — the running backend predates these
 * routes (404), the response is not `text/event-stream`, the network is down, or
 * demo mode is on — rejects with `kind: "unavailable"`. Callers use that signal
 * to silently fall back to the blocking REST endpoint instead of showing an
 * error.
 */

export type StreamFailureKind = "unavailable" | "aborted" | "server" | "protocol";

export class StreamError extends Error {
  readonly kind: StreamFailureKind;

  constructor(kind: StreamFailureKind, message: string) {
    super(message);
    this.name = "StreamError";
    this.kind = kind;
  }
}

/** True for a UI-triggered cancellation: never fall back and never show an error. */
export function isStreamAbort(error: unknown): boolean {
  if (error instanceof StreamError) return error.kind === "aborted";
  return error instanceof Error && error.name === "AbortError";
}

/** True when the caller should silently use the non-streaming endpoint instead. */
export function canFallbackFromStream(error: unknown): boolean {
  return error instanceof StreamError && (error.kind === "unavailable" || error.kind === "protocol");
}

/** Human-readable text for a stream failure that must be surfaced to the user. */
export function streamErrorMessage(error: unknown): string {
  if (error instanceof StreamError && error.kind === "server") return error.message;
  return "The live connection stopped before the answer arrived.";
}

const STREAM_CONNECT_TIMEOUT_MS = 12_000;
/** Same budget as the blocking call: reset whenever a chunk arrives. */
const STREAM_IDLE_TIMEOUT_MS = AI_TIMEOUT_MS;
const EXPLAIN_PHASES: ReadonlySet<string> = new Set(["collecting-evidence", "generating", "refining"]);
const ASSISTANT_PHASES: ReadonlySet<string> = new Set(["understanding", "executing", "explaining"]);
/** Event names the UI understands; anything else is ignored for forward compatibility. */
const EXPLAIN_EVENTS: ReadonlySet<string> = new Set(["phase", "deterministic", "token", "final", "error"]);
const ASSISTANT_EVENTS: ReadonlySet<string> = new Set(["accepted", "phase", "token", "reply", "error"]);

function streamObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The `event:` name is canonical, but a `type` field in the JSON is accepted too. */
function streamEventType(eventName: string, payload: Record<string, unknown>): string {
  const declared = payload.type;
  return typeof declared === "string" && declared.length > 0 ? declared : eventName;
}

function protocolError(message: string): StreamError {
  return new StreamError("protocol", message);
}

function abortedError(): StreamError {
  return new StreamError("aborted", "The stream was cancelled.");
}

function parseExplainStreamEvent(eventName: string, payload: unknown, malformed: boolean): ExplainStreamEvent | null {
  if (malformed) {
    if (EXPLAIN_EVENTS.has(eventName)) throw protocolError("The stream sent a malformed event.");
    return null; // Unknown event types (heartbeats and the like) are ignored.
  }
  const data = streamObject(payload) ?? {};
  switch (streamEventType(eventName, data)) {
    case "phase": {
      const phase = data.phase;
      if (typeof phase !== "string" || !EXPLAIN_PHASES.has(phase)) return null;
      return { type: "phase", phase: phase as ExplainPhase };
    }
    case "deterministic": {
      const evidence = streamObject(data.evidence);
      if (typeof data.answer !== "string" || !evidence || !Array.isArray(evidence.events)) {
        throw protocolError("The stream sent an incomplete grounded answer.");
      }
      return {
        type: "deterministic",
        answer: data.answer,
        source: "fallback",
        evidence: {
          action: (evidence.action ?? null) as ActionDto | null,
          rule: (evidence.rule ?? null) as AutomationRuleDto | null,
          events: evidence.events as EventDto[],
          sensor_snapshot: streamObject(evidence.sensor_snapshot),
        },
        latency_ms: typeof data.latency_ms === "number" ? data.latency_ms : 0,
      };
    }
    case "token": {
      if (typeof data.text !== "string" || data.text.length === 0) return null;
      return { type: "token", text: data.text };
    }
    case "final": {
      if (typeof data.answer !== "string") throw protocolError("The stream sent an incomplete final answer.");
      return {
        type: "final",
        answer: data.answer,
        source: data.source === "llm" ? "llm" : "fallback",
        latency_ms: typeof data.latency_ms === "number" ? data.latency_ms : 0,
        cached: data.cached === true,
      };
    }
    case "error": {
      const message = data.message;
      return {
        type: "error",
        message: typeof message === "string" && message.length > 0 ? message : "The local assistant could not finish this request.",
      };
    }
    default:
      return null;
  }
}

function parseAssistantStreamEvent(eventName: string, payload: unknown, malformed: boolean): AssistantStreamEvent | null {
  if (malformed) {
    if (ASSISTANT_EVENTS.has(eventName)) throw protocolError("The stream sent a malformed event.");
    return null; // Unknown event types (heartbeats and the like) are ignored.
  }
  const data = streamObject(payload) ?? {};
  switch (streamEventType(eventName, data)) {
    case "accepted":
      return { type: "accepted", text: typeof data.text === "string" ? data.text : "" };
    case "phase": {
      const phase = data.phase;
      if (typeof phase !== "string" || !ASSISTANT_PHASES.has(phase)) return null;
      return { type: "phase", phase: phase as AssistantPhase };
    }
    case "token":
      return typeof data.text === "string" ? { type: "token", text: data.text } : null;
    case "reply": {
      // Accept both `{ reply: AssistantIntentDto, latency_ms }` and a bare DTO.
      const wrapped = streamObject(data.reply);
      const dto = wrapped ?? (typeof data.intent === "string" ? data : null);
      if (!dto || typeof dto.intent !== "string" || typeof dto.reply !== "string") {
        throw protocolError("The stream sent an incomplete assistant reply.");
      }
      return {
        type: "reply",
        reply: dto as unknown as AssistantIntentDto,
        latency_ms:
          typeof data.latency_ms === "number"
            ? data.latency_ms
            : typeof dto.latency_ms === "number"
              ? dto.latency_ms
              : 0,
      };
    }
    case "error": {
      const message = data.message;
      return {
        type: "error",
        message: typeof message === "string" && message.length > 0 ? message : "The local assistant could not finish this request.",
      };
    }
    default:
      return null;
  }
}

interface EventStreamOptions<E> {
  path: string;
  body: unknown;
  signal?: AbortSignal;
  onEvent: (event: E) => void;
  parse: (eventName: string, payload: unknown, malformed: boolean) => E | null;
  isTerminal: (event: E) => boolean;
  errorMessage: (event: E) => string | null;
  terminalHint: string;
}

async function consumeEventStream<E>(options: EventStreamOptions<E>): Promise<void> {
  const { path, body, signal, onEvent, parse, isTerminal, errorMessage, terminalHint } = options;
  if (FORCE_MOCK) throw new StreamError("unavailable", "Streaming is disabled in demo mode.");
  if (signal?.aborted) throw abortedError();

  const controller = new AbortController();
  let callerAborted = false;
  let timedOut = false;
  const forwardAbort = (): void => {
    callerAborted = true;
    controller.abort();
  };
  signal?.addEventListener("abort", forwardAbort, { once: true });

  let timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, STREAM_CONNECT_TIMEOUT_MS);
  /** A stream may think for tens of seconds locally, but never silently stall. */
  const armWatchdog = (): void => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, STREAM_IDLE_TIMEOUT_MS);
  };
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  try {
    let response: Response;
    try {
      response = await fetch(`${API_BASE}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify(body),
        cache: "no-store",
        signal: controller.signal,
      });
    } catch {
      if (callerAborted) throw abortedError();
      throw new StreamError(
        "unavailable",
        timedOut
          ? "The streaming endpoint did not answer in time."
          : `Could not open the local stream${API_BASE ? ` at ${API_BASE}` : ""}.`,
      );
    }
    if (callerAborted) throw abortedError();

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!response.ok || !contentType.includes("text/event-stream") || !response.body) {
      try {
        await response.body?.cancel();
      } catch {
        // Body already unreadable — nothing to release.
      }
      throw new StreamError("unavailable", `The streaming endpoint is not available (HTTP ${response.status}).`);
    }

    window.clearTimeout(timer);
    armWatchdog();
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "";
    let dataLines: string[] = [];
    let finished = false;

    const dispatch = (): void => {
      if (dataLines.length === 0) {
        eventName = "";
        return;
      }
      const raw = dataLines.join("\n");
      const name = eventName || "message";
      eventName = "";
      dataLines = [];
      let payload: unknown = null;
      let malformed = false;
      if (raw.trim().length > 0) {
        try {
          payload = JSON.parse(raw) as unknown;
        } catch {
          malformed = true;
        }
      }
      const event = parse(name, payload, malformed);
      if (event === null) return; // Unknown event kinds are ignored for forward compatibility.
      onEvent(event);
      const failure = errorMessage(event);
      if (failure !== null) throw new StreamError("server", failure);
      if (isTerminal(event)) finished = true;
    };

    const handleLine = (line: string): void => {
      if (line === "") {
        dispatch(); // A blank line commits the current event.
        return;
      }
      if (line.startsWith(":")) return; // SSE comment / keep-alive
      const separator = line.indexOf(":");
      const field = separator === -1 ? line : line.slice(0, separator);
      let value = separator === -1 ? "" : line.slice(separator + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") eventName = value;
      else if (field === "data") dataLines.push(value);
      // `id` / `retry` carry no meaning for a request-scoped stream.
    };

    while (!finished) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        if (callerAborted) throw abortedError();
        throw timedOut
          ? protocolError("The stream stalled before the answer was complete.")
          : protocolError("The stream connection was interrupted.");
      }
      if (chunk.done) break;
      armWatchdog();
      buffer += decoder.decode(chunk.value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1 && !finished) {
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        handleLine(line);
        newline = buffer.indexOf("\n");
      }
    }

    if (!finished) {
      // Be forgiving about a server that omits the final blank line at EOF.
      buffer += decoder.decode();
      if (buffer.length > 0) {
        const last = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
        buffer = "";
        handleLine(last);
      }
      dispatch();
    }
    if (!finished) throw protocolError(`The stream ended before ${terminalHint}.`);
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener("abort", forwardAbort);
    if (reader) {
      try {
        await reader.cancel();
      } catch {
        // The stream is already closed.
      }
    }
  }
}

export interface StreamHandlers<E> {
  onEvent: (event: E) => void;
  /** Abort to cancel; the promise then rejects with `isStreamAbort(error) === true`. */
  signal?: AbortSignal;
}

/** Streams a grounded explanation: deterministic answer first, then LLM tokens, then `final`. */
export async function streamExplain(
  body: { question?: string; action_id?: number },
  handlers: StreamHandlers<ExplainStreamEvent>,
): Promise<void> {
  await consumeEventStream<ExplainStreamEvent>({
    path: "/api/explain/stream",
    body,
    signal: handlers.signal,
    onEvent: handlers.onEvent,
    parse: parseExplainStreamEvent,
    isTerminal: (event) => event.type === "final",
    errorMessage: (event) => (event.type === "error" ? event.message : null),
    terminalHint: "the final answer",
  });
}

/**
 * Streams assistant phases and the authoritative `AssistantIntentDto` reply.
 *
 * Accepts either `streamAssistant({ text, session_id }, { onEvent, signal })`
 * or the `streamAssistant(text, sessionId, { onEvent, signal })` shape named in
 * the shared streaming contract.
 */
export function streamAssistant(
  body: { text: string; session_id?: string },
  handlers: StreamHandlers<AssistantStreamEvent>,
): Promise<void>;
export function streamAssistant(
  text: string,
  sessionId: string | undefined,
  handlers: StreamHandlers<AssistantStreamEvent>,
): Promise<void>;
export async function streamAssistant(
  input: { text: string; session_id?: string } | string,
  options: StreamHandlers<AssistantStreamEvent> | string | undefined,
  extra?: StreamHandlers<AssistantStreamEvent>,
): Promise<void> {
  const body =
    typeof input === "string"
      ? { text: input, ...(typeof options === "string" ? { session_id: options } : {}) }
      : input;
  const handlers = (typeof input === "string" ? extra : options) as StreamHandlers<AssistantStreamEvent>;
  await consumeEventStream<AssistantStreamEvent>({
    path: "/api/assistant/stream",
    body,
    signal: handlers.signal,
    onEvent: handlers.onEvent,
    parse: parseAssistantStreamEvent,
    isTerminal: (event) => event.type === "reply",
    errorMessage: (event) => (event.type === "error" ? event.message : null),
    terminalHint: "the assistant reply",
  });
}

/* -------------------------------------------------------------- realtime */

/**
 * Live dashboard push over Server-Sent Events (`GET /api/stream`,
 * contract: @smarthome/shared realtime.ts).
 *
 * The server sends one full `snapshot` immediately after connect, then small
 * `device` / `sensors` / `action` / `event` deltas plus a `heartbeat` every 30 s
 * (and `: keep-alive` comments while idle). Unlike the request-scoped AI
 * streams above, this connection is long-lived and request-free, so the promise
 * resolves only when the caller aborts or the connection closes — it never
 * rejects.
 *
 * The endpoint may not exist yet on a running backend (404), the response may
 * not be `text/event-stream`, or the network may be down: all of those resolve
 * as `offline` without throwing, which lets the dashboard silently keep using
 * its existing REST polling fallback.
 */
export type RealtimeStreamStatus = "connecting" | "live" | "offline";

export interface RealtimeStreamHandlers {
  onEvent: (event: RealtimeEvent) => void;
  /** Lifecycle: `connecting` before each attempt, `offline` on drop/abort. */
  onStatus?: (status: RealtimeStreamStatus) => void;
  /** Abort to close the stream; the returned promise then resolves. */
  signal?: AbortSignal;
}

/** Enough for a slow local proxy to answer, short enough to retry promptly. */
const REALTIME_CONNECT_TIMEOUT_MS = 10_000;
/**
 * The server writes a `: keep-alive` comment every 10 s and a typed
 * `heartbeat` every 30 s, so a socket that has been silent this long is dead
 * even if no FIN ever arrived; aborting lets the hook reconnect and resync.
 */
const REALTIME_IDLE_TIMEOUT_MS = 45_000;

/**
 * Reuses the SSE conventions of `consumeEventStream`: `event:`/`data:` lines,
 * blank-line commit, `:` comments ignored, a `type` field accepted when the
 * server omits the named event. Extra types and malformed frames are skipped
 * for forward compatibility — a live feed must never take the page down, and
 * the next `snapshot` re-synchronises everything anyway.
 */
function parseRealtimeEvent(eventName: string, payload: unknown, malformed: boolean): RealtimeEvent | null {
  if (malformed) return null;
  const data = streamObject(payload) ?? {};
  const at = typeof data.at === "string" && data.at.length > 0 ? data.at : new Date().toISOString();
  switch (streamEventType(eventName, data)) {
    case "snapshot": {
      const { devices, actions, events } = data;
      const sensors = streamObject(data.sensors);
      if (!Array.isArray(devices) || !Array.isArray(actions) || !Array.isArray(events) || !sensors) return null;
      return {
        type: "snapshot",
        at,
        devices: devices as RealtimeSnapshot["devices"],
        sensors: sensors as unknown as SensorLatestDto,
        actions: actions as RealtimeSnapshot["actions"],
        events: events as RealtimeSnapshot["events"],
      };
    }
    case "device": {
      const device = streamObject(data.device);
      if (!device) return null;
      return { type: "device", at, device: device as unknown as DeviceDto };
    }
    case "sensors": {
      const sensors = streamObject(data.sensors);
      if (!sensors) return null;
      return { type: "sensors", at, sensors: sensors as unknown as SensorLatestDto };
    }
    case "action": {
      const action = streamObject(data.action);
      if (!action) return null;
      return { type: "action", at, action: action as unknown as ActionDto };
    }
    case "event": {
      const event = streamObject(data.event);
      if (!event) return null;
      return { type: "event", at, event: event as unknown as EventDto };
    }
    case "heartbeat":
      return { type: "heartbeat", at };
    default:
      return null;
  }
}

/**
 * Opens one live dashboard stream and keeps it open until aborted or closed.
 *
 * Resolves (never rejects) once the connection ends. Statuses reported:
 * `connecting` immediately, `live` once the SSE headers are accepted, and
 * `offline` when the endpoint is unavailable or the stream ends, so the caller
 * can reconnect with backoff and fall back to polling in the meantime.
 */
export async function openRealtimeStream(handlers: RealtimeStreamHandlers): Promise<void> {
  const { onEvent, onStatus, signal } = handlers;
  const report = (status: RealtimeStreamStatus): void => {
    try {
      onStatus?.(status);
    } catch {
      // A broken status listener must not affect the transport.
    }
  };

  if (FORCE_MOCK || typeof window === "undefined" || signal?.aborted) {
    report("offline");
    return;
  }
  report("connecting");

  const controller = new AbortController();
  const forwardAbort = (): void => controller.abort();
  signal?.addEventListener("abort", forwardAbort, { once: true });
  let connectTimer: number | undefined = window.setTimeout(() => controller.abort(), REALTIME_CONNECT_TIMEOUT_MS);
  let idleTimer: number | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  try {
    let response: Response;
    try {
      response = await fetch(`${API_BASE}/api/stream`, {
        method: "GET",
        headers: { accept: "text/event-stream" },
        cache: "no-store",
        signal: controller.signal,
      });
    } catch {
      report("offline"); // Network error, timeout or aborted caller: keep polling.
      return;
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!response.ok || !contentType.includes("text/event-stream") || !response.body) {
      try {
        await response.body?.cancel();
      } catch {
        // The body is already unreadable — nothing to release.
      }
      report("offline"); // A 404 means this backend predates the stream route.
      return;
    }

    window.clearTimeout(connectTimer);
    connectTimer = undefined;
    const armIdleWatchdog = (): void => {
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => controller.abort(), REALTIME_IDLE_TIMEOUT_MS);
    };
    report("live");
    reader = response.body.getReader();
    armIdleWatchdog();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "";
    let dataLines: string[] = [];

    const dispatch = (): void => {
      if (dataLines.length === 0) {
        eventName = "";
        return;
      }
      const raw = dataLines.join("\n");
      const name = eventName || "message";
      eventName = "";
      dataLines = [];
      let payload: unknown = null;
      let malformed = false;
      if (raw.trim().length > 0) {
        try {
          payload = JSON.parse(raw) as unknown;
        } catch {
          malformed = true;
        }
      }
      const event = parseRealtimeEvent(name, payload, malformed);
      if (event === null) return; // Unknown/malformed frames are skipped.
      try {
        onEvent(event);
      } catch {
        // A consumer error is not a transport error; keep the feed alive.
      }
    };

    const handleLine = (line: string): void => {
      if (line === "") {
        dispatch(); // A blank line commits the current event.
        return;
      }
      if (line.startsWith(":")) return; // SSE comment / keep-alive
      const separator = line.indexOf(":");
      const field = separator === -1 ? line : line.slice(0, separator);
      let value = separator === -1 ? "" : line.slice(separator + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") eventName = value;
      else if (field === "data") dataLines.push(value);
      // `id` / `retry` carry no meaning for a single shared feed.
    };

    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        armIdleWatchdog(); // Any bytes (event, heartbeat or keep-alive comment) count.
        buffer += decoder.decode(chunk.value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          let line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.endsWith("\r")) line = line.slice(0, -1);
          handleLine(line);
          newline = buffer.indexOf("\n");
        }
      }
      // Be forgiving about a server that closes without the final blank line.
      buffer += decoder.decode();
      if (buffer.length > 0) {
        handleLine(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
        dispatch();
      }
    } catch {
      // Aborted or interrupted: the caller reconnects and resynchronises.
    }
    report("offline");
  } catch {
    // Never let a background feed surface an error to the page.
    report("offline");
  } finally {
    window.clearTimeout(connectTimer);
    window.clearTimeout(idleTimer);
    signal?.removeEventListener("abort", forwardAbort);
    if (reader) {
      try {
        await reader.cancel();
      } catch {
        // The stream is already closed.
      }
    }
  }
}

export type Api = typeof api;
