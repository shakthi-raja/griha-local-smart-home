import {
  isDeviceName,
  isDeviceState,
  type BlinkEffectBody,
  type DeviceName,
  type DeviceState,
  type EffectActionDto,
  type EffectMode,
  type EffectStateDto,
  type EffectStatus,
} from "@smarthome/shared";
import { exec, rows } from "../db/mysql";
import { AppError } from "../errors";
import { logger } from "../logger";
import { isMqttConnected } from "../mqtt/client";
import { resolveTargets, sendCommand } from "./actionService";
import { deviceStore } from "./deviceStore";
import { logEvent } from "./eventService";
import { clearOverridesFor } from "./overrideService";
import { recordTimerEvent } from "./metricsService";

/**
 * Bounded timed actions and effects, made restart-safe.
 *
 * - blink: flash a device/group N times, then restore the previous states.
 * - auto_off: apply an initial state now ("turn on the lamp") and the final
 *   state after a delay ("and turn it off after 10 seconds").
 * - delayed: apply a single state after a delay ("turn the fan off in 2 min").
 *
 * The LLM / deterministic parser only produces parameters; this service owns
 * safety: hard caps, one timed job per device at a time, cancel support, restore/override
 * cleanup where relevant, and an event-log trail.
 *
 * Persistence: every started effect gets a row in `scheduled_effects` and its
 * status/finishes_at are kept up to date. The row is best-effort (a DB failure
 * is logged, never propagated) so a broken history table cannot break a lamp.
 * On boot `restoreScheduledEffects()` replays `status='running'` rows: overdue
 * timed actions are completed now, future ones are re-armed with the remaining
 * delay, and interrupted blinks are restored from their saved device states.
 */

export const EFFECT_LIMITS = {
  minIntervalMs: 250,
  maxIntervalMs: 10_000,
  maxCycles: 20,
  maxTotalMs: 60_000,
  minDelayMs: 1_000,
  /** Timers can be scheduled up to 24 h ahead ("turn on the lights at 7 pm"). */
  maxDelayMs: 86_400_000,
  /** Upper bound on simultaneously running timers/effects. */
  maxConcurrent: 8,
  defaultCycles: 3,
  defaultIntervalMs: 1000,
} as const;

const VALID_TARGETS = new Set(["light1", "light2", "light3", "fan", "all_lights"]);

type EffectSource = "llm" | "manual";

interface BlinkSpec {
  kind: "blink";
  cycles: number;
  onMs: number;
  offMs: number;
}

interface TimedSpec {
  kind: "timed";
  initial: DeviceState | null;
  final: DeviceState;
  delayMs: number;
}

type Spec = BlinkSpec | TimedSpec;

interface Runtime {
  state: EffectStateDto;
  spec: Spec;
  cancelled: boolean;
  targets: DeviceName[];
  restoreStates: Partial<Record<DeviceName, DeviceState>>;
  source: EffectSource;
  /** Last failure code, persisted to scheduled_effects.error. */
  error: string | null;
  /** Delay actually awaited in runTimed (the remaining one after a restore). */
  waitMs: number | null;
  waiters: Set<() => void>;
}

interface CreateRuntimeOptions {
  effectId?: number;
  /** Override the derived mode (used when re-arming a row read from MySQL). */
  mode?: EffectMode;
  startedAt?: Date;
  /** Remaining wait after a restart; defaults to the fresh spec delay. */
  waitMs?: number;
}

export interface TimedActionInput {
  target: string;
  delay_ms: number;
  /** Applied immediately; use null to only run the final state after the delay. */
  initial_state?: DeviceState | null;
  final_state: DeviceState;
  source?: EffectSource;
}

let nextEffectId = 1;
/** Running jobs by effect id. Jobs may run concurrently on disjoint devices. */
const activeRuntimes = new Map<number, Runtime>();
const effects = new Map<number, EffectStateDto>();

/** Sleep that wakes immediately when the active job is cancelled. */
function waitOrCancel(runtime: Runtime, ms: number): Promise<void> {
  if (runtime.cancelled) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      runtime.waiters.delete(waiter);
      resolve();
    }, ms);
    const waiter = () => {
      clearTimeout(timer);
      resolve();
    };
    runtime.waiters.add(waiter);
  });
}

function requireInt(value: number | undefined, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw AppError.badRequest(`${name} must be an integer between ${min} and ${max}`, "EFFECT_INVALID");
  }
  return value;
}

/** A device can only be driven by one job at a time; other devices are free. */
function ensureDevicesFree(targets: DeviceName[]): void {
  for (const runtime of activeRuntimes.values()) {
    if (runtime.targets.some((device) => targets.includes(device))) {
      throw AppError.conflict(
        `A timed job is already running on ${runtime.state.target} - wait for it to finish or cancel it.`,
        "EFFECT_BUSY",
      );
    }
  }
  if (activeRuntimes.size >= EFFECT_LIMITS.maxConcurrent) {
    throw AppError.conflict(
      `Too many timers are running (${EFFECT_LIMITS.maxConcurrent}) - cancel one first.`,
      "EFFECT_BUSY",
    );
  }
}

function validateTarget(target: string): string {
  if (!VALID_TARGETS.has(target)) {
    throw AppError.badRequest(`Unknown target: ${target}`, "EFFECT_INVALID");
  }
  return target;
}

function modeForSpec(spec: Spec): EffectMode {
  if (spec.kind === "blink") return "blink";
  return spec.initial ? "auto_off" : "delayed";
}

function createRuntime(
  target: string,
  spec: Spec,
  targets: DeviceName[],
  source: EffectSource,
  restoreStates: Partial<Record<DeviceName, DeviceState>>,
  options: CreateRuntimeOptions = {},
): Runtime {
  const effectId = options.effectId ?? nextEffectId++;
  if (effectId >= nextEffectId) nextEffectId = effectId + 1;
  const startedAt = options.startedAt ?? new Date();
  const state: EffectStateDto = {
    effect_id: effectId,
    mode: options.mode ?? modeForSpec(spec),
    target,
    ...(spec.kind === "blink"
      ? { cycles: spec.cycles, on_ms: spec.onMs, off_ms: spec.offMs, restore: true }
      : { delay_ms: spec.delayMs, initial_state: spec.initial, final_state: spec.final, restore: false }),
    status: "running",
    started_at: startedAt.toISOString(),
    finished_at: null,
    restored: null,
    actions: [],
  };
  const runtime: Runtime = {
    state,
    spec,
    cancelled: false,
    targets,
    restoreStates,
    source,
    error: null,
    waitMs: options.waitMs ?? null,
    waiters: new Set(),
  };
  activeRuntimes.set(effectId, runtime);
  effects.set(effectId, state);
  return runtime;
}

// ---------------------------------------------------------- persistence

/** The exact request stored in scheduled_effects.spec (plus the source). */
export interface ScheduledEffectSpec {
  mode: EffectMode;
  cycles?: number;
  on_ms?: number;
  off_ms?: number;
  delay_ms?: number;
  initial_state?: DeviceState | null;
  final_state?: DeviceState | null;
  restore?: boolean;
  source: EffectSource;
}

/** A normalised scheduled_effects row as loaded from MySQL. */
export interface ScheduledEffectRow {
  effect_id: number;
  mode: EffectMode;
  target: string;
  spec: ScheduledEffectSpec;
  restore_states: Partial<Record<DeviceName, DeviceState>> | null;
  status: EffectStatus;
  started_at: Date;
  finishes_at: Date | null;
  error: string | null;
}

interface ScheduledEffectDbRow {
  effect_id: number;
  mode: EffectMode;
  target: string;
  spec: unknown;
  restore_states: unknown;
  status: EffectStatus;
  started_at: Date | string;
  finishes_at: Date | string | null;
  error: string | null;
}

function specFor(runtime: Runtime): ScheduledEffectSpec {
  const base: ScheduledEffectSpec = { mode: runtime.state.mode, source: runtime.source };
  if (runtime.spec.kind === "blink") {
    return { ...base, cycles: runtime.spec.cycles, on_ms: runtime.spec.onMs, off_ms: runtime.spec.offMs, restore: true };
  }
  return {
    ...base,
    delay_ms: runtime.spec.delayMs,
    initial_state: runtime.spec.initial,
    final_state: runtime.spec.final,
    restore: false,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return isRecord(value) ? value : null;
}

function parseDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseRestoreStates(value: unknown): Partial<Record<DeviceName, DeviceState>> | null {
  const object = parseJsonObject(value);
  if (object === null) return null;
  const states: Partial<Record<DeviceName, DeviceState>> = {};
  for (const [device, state] of Object.entries(object)) {
    if (isDeviceName(device) && isDeviceState(state)) states[device] = state;
  }
  return states;
}

function parseSpec(row: ScheduledEffectDbRow): ScheduledEffectSpec {
  const object = parseJsonObject(row.spec) ?? {};
  const spec: ScheduledEffectSpec = {
    mode: row.mode,
    source: object.source === "manual" ? "manual" : "llm",
  };
  if (typeof object.cycles === "number") spec.cycles = object.cycles;
  if (typeof object.on_ms === "number") spec.on_ms = object.on_ms;
  if (typeof object.off_ms === "number") spec.off_ms = object.off_ms;
  if (typeof object.delay_ms === "number") spec.delay_ms = object.delay_ms;
  if (isDeviceState(object.initial_state)) spec.initial_state = object.initial_state;
  if (isDeviceState(object.final_state)) spec.final_state = object.final_state;
  if (typeof object.restore === "boolean") spec.restore = object.restore;
  return spec;
}

function normaliseRow(row: ScheduledEffectDbRow): ScheduledEffectRow {
  return {
    effect_id: Number(row.effect_id),
    mode: row.mode,
    target: row.target,
    spec: parseSpec(row),
    restore_states: parseRestoreStates(row.restore_states),
    status: row.status,
    started_at: parseDate(row.started_at) ?? new Date(0),
    finishes_at: parseDate(row.finishes_at),
    error: row.error,
  };
}

function errorCodeFor(err: unknown): string {
  if (err instanceof AppError) return err.code.slice(0, 64);
  return "EFFECT_FAILED";
}

/** Persist the start row. Best-effort: a broken DB must not fail the effect. */
async function persistEffectStarted(runtime: Runtime): Promise<void> {
  const startedAt = new Date(runtime.state.started_at);
  const finishesAt =
    runtime.spec.kind === "timed" ? new Date(startedAt.getTime() + runtime.spec.delayMs) : null;
  const restoreStatesJson =
    runtime.spec.kind === "blink" ? JSON.stringify(runtime.restoreStates) : null;
  try {
    await exec(
      `INSERT INTO scheduled_effects
         (effect_id, mode, target, spec, restore_states, status, started_at, finishes_at, error)
       VALUES (?, ?, ?, ?, ?, 'running', ?, ?, NULL)`,
      [
        runtime.state.effect_id,
        runtime.state.mode,
        runtime.state.target,
        JSON.stringify(specFor(runtime)),
        restoreStatesJson,
        startedAt,
        finishesAt,
      ],
    );
  } catch (err) {
    logger.warn(
      { err, effectId: runtime.state.effect_id },
      "Could not persist scheduled effect start (continuing with the in-memory timer)",
    );
  }
}

/** Persist the terminal status of a finished effect. Best-effort. */
async function persistEffectFinished(runtime: Runtime): Promise<void> {
  const effect = runtime.state;
  // Timed rows already carry their planned finishes_at; blink has none up front.
  const actualFinish = runtime.spec.kind === "timed" ? null : new Date();
  try {
    await exec(
      `UPDATE scheduled_effects
          SET status = ?, error = ?, finishes_at = COALESCE(finishes_at, ?), updated_at = NOW(3)
        WHERE effect_id = ?`,
      [effect.status, runtime.error, actualFinish, effect.effect_id],
    );
  } catch (err) {
    logger.warn({ err, effectId: effect.effect_id }, "Could not persist scheduled effect completion");
  }
}

/** Update a row outside the in-memory runtime (restore paths). Best-effort. */
async function persistRowStatus(effectId: number, status: EffectStatus, error: string | null): Promise<void> {
  try {
    await exec(
      `UPDATE scheduled_effects
          SET status = ?, error = ?, finishes_at = COALESCE(finishes_at, NOW(3)), updated_at = NOW(3)
        WHERE effect_id = ?`,
      [status, error === null ? null : error.slice(0, 64), effectId],
    );
  } catch (err) {
    logger.warn({ err, effectId }, "Could not persist scheduled effect status");
  }
}

/** Mark a re-armed row as still running (touches updated_at for observability). */
async function persistRowRearmed(effectId: number): Promise<void> {
  try {
    await exec(
      `UPDATE scheduled_effects SET status = 'running', error = NULL, updated_at = NOW(3) WHERE effect_id = ?`,
      [effectId],
    );
  } catch (err) {
    logger.warn({ err, effectId }, "Could not persist scheduled effect re-arm");
  }
}

// ------------------------------------------------------------ restore plan

export type RestorePlan =
  | { kind: "complete-now" }
  | { kind: "rearm"; delay_ms: number }
  | { kind: "restore-and-fail" };

export interface RestorePlanInput {
  mode: EffectMode;
  finishes_at: Date | string | null;
}

/**
 * Pure decision function for restart recovery (unit-tested, no I/O):
 * - blink: cannot be resumed safely mid-flash -> restore saved states, fail row;
 * - delayed/auto_off that was due before `now`: apply the final state now;
 * - delayed/auto_off still in the future: wait the remaining delay;
 * - a timed row without a usable finishes_at is completed now (cannot be
 *   scheduled from an unknown point in time).
 */
export function planRestore(row: RestorePlanInput, now: Date = new Date()): RestorePlan {
  if (row.mode === "blink") return { kind: "restore-and-fail" };
  const finishesAt = row.finishes_at === null ? null : parseDate(row.finishes_at);
  if (finishesAt === null) return { kind: "complete-now" };
  const remainingMs = finishesAt.getTime() - now.getTime();
  if (remainingMs <= 0) return { kind: "complete-now" };
  return { kind: "rearm", delay_ms: remainingMs };
}

// ------------------------------------------------------- restore after boot

export interface RestoreScheduledEffectsOptions {
  /** Restrict recovery to these effect ids (tools/tests); omit for all rows. */
  onlyIds?: number[];
  /** Wait up to this long for MQTT before sending final commands on boot. */
  waitForMqttMs?: number;
}

export interface RestoreSummary {
  scanned: number;
  completed: number;
  rearmed: number;
  interrupted: number;
  superseded: number;
  failed: number;
  rearmedEffects: Array<{ effect_id: number; delay_ms: number }>;
}

async function waitForMqttConnection(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (!isMqttConnected() && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  return isMqttConnected();
}

/** Continue the in-memory id sequence after historical rows, so PKs never collide. */
async function syncEffectIdCounter(): Promise<void> {
  const result = await rows<{ max_id: number | null }>(
    `SELECT MAX(effect_id) AS max_id FROM scheduled_effects`,
  );
  const maxId = Number(result[0]?.max_id ?? 0);
  if (Number.isFinite(maxId) && maxId >= nextEffectId) nextEffectId = Math.floor(maxId) + 1;
}

async function loadRunningRows(onlyIds?: number[]): Promise<ScheduledEffectRow[]> {
  const params: unknown[] = [];
  let where = `WHERE status = 'running'`;
  if (onlyIds !== undefined) {
    if (onlyIds.length === 0) return [];
    where += ` AND effect_id IN (${onlyIds.map(() => "?").join(", ")})`;
    params.push(...onlyIds);
  }
  const result = await rows<ScheduledEffectDbRow>(
    `SELECT effect_id, mode, target, spec, restore_states, status, started_at, finishes_at, error
       FROM scheduled_effects
       ${where}
      ORDER BY started_at ASC, effect_id ASC`,
    params,
  );
  return result.map(normaliseRow);
}

function registerRowState(
  row: ScheduledEffectRow,
  status: EffectStatus,
  finishedAt: Date,
  restored?: Record<string, DeviceState> | null,
): void {
  const spec = row.spec;
  const state: EffectStateDto = {
    effect_id: row.effect_id,
    mode: row.mode,
    target: row.target,
    ...(row.mode === "blink"
      ? { cycles: spec.cycles, on_ms: spec.on_ms, off_ms: spec.off_ms, restore: true }
      : {
          delay_ms: spec.delay_ms,
          initial_state: spec.initial_state ?? null,
          final_state: spec.final_state ?? null,
          restore: false,
        }),
    status,
    started_at: row.started_at.toISOString(),
    finished_at: finishedAt.toISOString(),
    restored: restored ?? null,
    actions: [],
  };
  effects.set(row.effect_id, state);
}

/** Apply an overdue timed action's final state immediately. */
async function completeOverdueEffect(row: ScheduledEffectRow): Promise<boolean> {
  const finalState = row.spec.final_state;
  if (!isDeviceState(finalState)) {
    throw new AppError(500, "RESTORE_INVALID_SPEC", `Scheduled effect #${row.effect_id} has no valid final_state`);
  }
  const source: EffectSource = row.spec.source === "manual" ? "manual" : "llm";
  const result = await sendCommand({
    target: row.target,
    state: finalState,
    source,
    reasonContext: {
      requested_via: "timed_action_restore",
      effect_id: row.effect_id,
      mode: row.mode,
      final_state: finalState,
      restored_after_restart: true,
    },
  });
  const attempted = result.outcomes.filter((outcome) => !outcome.deduped);
  const allAttemptsFailed = attempted.length > 0 && attempted.every((outcome) => outcome.status === "ERROR");
  const finishedAt = new Date();
  if (allAttemptsFailed) {
    await persistRowStatus(row.effect_id, "failed", "FINAL_COMMAND_FAILED");
    registerRowState(row, "failed", finishedAt);
    await logEvent({
      type: "system",
      description: `Timed job #${row.effect_id} failed after restart: final command could not be delivered`,
      source: "backend",
      payload: {
        effect_id: row.effect_id,
        target: row.target,
        final_state: finalState,
        reason: "FINAL_COMMAND_FAILED",
      },
    });
    return false;
  }
  await persistRowStatus(row.effect_id, "completed", null);
  registerRowState(row, "completed", finishedAt);
  await logEvent({
    type: "system",
    description: `Timed job #${row.effect_id} completed after restart: ${row.target} ${finalState}`,
    source: "backend",
    payload: {
      effect_id: row.effect_id,
      target: row.target,
      final_state: finalState,
      actions: result.outcomes.filter((outcome) => outcome.action_id !== undefined).length,
      completed_after_restart: true,
    },
  });
  return true;
}

/** Re-arm a still-future timed action with only its remaining delay. */
async function rearmTimedEffect(row: ScheduledEffectRow, remainingMs: number): Promise<void> {
  const finalState = row.spec.final_state;
  if (!isDeviceState(finalState)) {
    throw new AppError(500, "RESTORE_INVALID_SPEC", `Scheduled effect #${row.effect_id} has no valid final_state`);
  }
  const initial = isDeviceState(row.spec.initial_state) ? row.spec.initial_state : null;
  const originalDelay =
    typeof row.spec.delay_ms === "number" && row.spec.delay_ms > 0
      ? row.spec.delay_ms
      : row.finishes_at !== null
        ? Math.max(remainingMs, row.finishes_at.getTime() - row.started_at.getTime())
        : remainingMs;
  const targets = await resolveTargets(row.target);
  const runtime = createRuntime(
    row.target,
    { kind: "timed", initial, final: finalState, delayMs: originalDelay },
    targets,
    row.spec.source === "manual" ? "manual" : "llm",
    {},
    { effectId: row.effect_id, mode: row.mode, startedAt: row.started_at, waitMs: remainingMs },
  );
  recordTimerEvent("started");
  await persistRowRearmed(row.effect_id);
  await logEvent({
    type: "system",
    description: `Timed job #${row.effect_id} re-armed after restart: ${row.target} ${finalState} in ${Math.round(
      remainingMs / 1000,
    )} s (remaining delay)`,
    source: "backend",
    payload: {
      effect_id: row.effect_id,
      target: row.target,
      final_state: finalState,
      delay_ms: row.spec.delay_ms ?? originalDelay,
      remaining_ms: remainingMs,
      rearmed_after_restart: true,
    },
  });
  void runTimed(runtime);
}

/** A blink cannot survive a restart: undo its device states and fail the row. */
async function restoreInterruptedBlink(row: ScheduledEffectRow): Promise<number> {
  const restoreStates = row.restore_states ?? {};
  const source: EffectSource = row.spec.source === "manual" ? "manual" : "llm";
  let targets: DeviceName[];
  try {
    targets = await resolveTargets(row.target);
  } catch (err) {
    logger.warn({ err, effectId: row.effect_id, target: row.target }, "Could not resolve blink target on restore");
    targets = Object.keys(restoreStates).filter(isDeviceName);
  }
  const restored: Record<string, DeviceState> = {};
  for (const [device, restoreState] of Object.entries(restoreStates)) {
    if (!isDeviceName(device) || !isDeviceState(restoreState)) continue;
    try {
      await sendCommand({
        target: device,
        state: restoreState,
        source,
        reasonContext: {
          requested_via: "timed_effect_restore",
          effect_id: row.effect_id,
          restored_state: restoreState,
          restored_after_restart: true,
        },
      });
      restored[device] = restoreState;
    } catch (err) {
      logger.warn({ err, device, effectId: row.effect_id }, "Could not restore device after restart");
    }
  }
  await clearOverridesFor(targets);
  await persistRowStatus(row.effect_id, "failed", "INTERRUPTED");
  registerRowState(row, "failed", new Date(), restored);
  await logEvent({
    type: "system",
    description: `Blink effect #${row.effect_id} interrupted by restart: restored ${Object.keys(restored).length} device(s)`,
    source: "backend",
    payload: {
      effect_id: row.effect_id,
      target: row.target,
      restored,
      reason: "INTERRUPTED",
    },
  });
  return Object.keys(restored).length;
}

async function markSuperseded(row: ScheduledEffectRow, kept: ScheduledEffectRow): Promise<void> {
  await persistRowStatus(row.effect_id, "failed", "SUPERSEDED_ON_RESTORE");
  await logEvent({
    type: "system",
    description: `Timed job #${row.effect_id} superseded during restart recovery by #${kept.effect_id}`,
    source: "backend",
    payload: { effect_id: row.effect_id, kept_effect_id: kept.effect_id },
  });
  registerRowState(row, "failed", new Date());
}

/**
 * Recover timed effects after a backend restart.
 *
 * Loads `scheduled_effects` rows with status='running' and:
 *  - enforces the one-active-job rule (newest started row wins; older orphans
 *    are marked failed with error SUPERSEDED_ON_RESTORE);
 *  - completes overdue delayed/auto_off actions immediately (final command);
 *  - re-arms future delayed/auto_off actions with their remaining delay;
 *  - restores blink targets from restore_states and marks the blink failed.
 *
 * Safe to call on boot: it never throws for DB/MQTT problems and always leaves
 * the process with at most one in-memory job.
 */
export async function restoreScheduledEffects(
  options: RestoreScheduledEffectsOptions = {},
): Promise<RestoreSummary> {
  const summary: RestoreSummary = {
    scanned: 0,
    completed: 0,
    rearmed: 0,
    interrupted: 0,
    superseded: 0,
    failed: 0,
    rearmedEffects: [],
  };

  if (activeRuntimes.size > 0) {
    logger.warn(
      { effectIds: [...activeRuntimes.keys()] },
      "Skipping scheduled-effect restore: a job is already active in memory",
    );
    return summary;
  }

  if (options.waitForMqttMs !== undefined && options.waitForMqttMs > 0) {
    const connected = await waitForMqttConnection(options.waitForMqttMs);
    if (!connected) {
      logger.warn("MQTT is not connected while restoring scheduled effects - final commands may fail");
    }
  }

  let running: ScheduledEffectRow[];
  try {
    await syncEffectIdCounter();
    running = await loadRunningRows(options.onlyIds);
  } catch (err) {
    logger.error(
      { err },
      "Could not load scheduled_effects on boot (run `make db-init` to apply the schema?) - continuing without restore",
    );
    return summary;
  }
  summary.scanned = running.length;
  if (running.length === 0) {
    logger.debug("No running scheduled effects to restore");
    return summary;
  }

  // Jobs run concurrently on disjoint devices, so every running row is
  // recovered. If two rows drive the same device (only possible with rows
  // written by an older single-job build), the newest one wins.
  const ordered = [...running].sort(
    (a, b) => b.started_at.getTime() - a.started_at.getTime() || b.effect_id - a.effect_id,
  );
  const claimed = new Map<string, ScheduledEffectRow>();
  for (const row of ordered) {
    const rowTargets = await resolveTargets(row.target).catch(() => [] as DeviceName[]);
    const keep = rowTargets.map((device) => claimed.get(device)).find((owner) => owner !== undefined);
    if (keep) {
      try {
        await markSuperseded(row, keep);
        summary.superseded += 1;
      } catch (err) {
        logger.error({ err, effectId: row.effect_id }, "Could not mark superseded scheduled effect");
        summary.failed += 1;
      }
      continue;
    }
    for (const device of rowTargets) claimed.set(device, row);

    const plan = planRestore(row);
    try {
      if (plan.kind === "complete-now") {
        if (await completeOverdueEffect(row)) summary.completed += 1;
        else summary.failed += 1;
      } else if (plan.kind === "rearm") {
        await rearmTimedEffect(row, plan.delay_ms);
        summary.rearmed += 1;
        summary.rearmedEffects.push({ effect_id: row.effect_id, delay_ms: plan.delay_ms });
      } else {
        await restoreInterruptedBlink(row);
        summary.interrupted += 1;
      }
    } catch (err) {
      logger.error({ err, effectId: row.effect_id, plan: plan.kind }, "Could not restore scheduled effect");
      await persistRowStatus(row.effect_id, "failed", errorCodeFor(err));
      summary.failed += 1;
    }
  }

  logger.info(
    {
      scanned: summary.scanned,
      completed: summary.completed,
      rearmed: summary.rearmed,
      interrupted: summary.interrupted,
      superseded: summary.superseded,
      failed: summary.failed,
    },
    "Scheduled effects recovered after restart",
  );
  return summary;
}

// ---------------------------------------------------------------- lifecycle

/** Blink a device or group N times, then restore the previous states. */
export async function startBlinkEffect(input: BlinkEffectBody): Promise<EffectStateDto> {
  const target = validateTarget(input.device ?? "all_lights");
  const cycles = requireInt(input.cycles, EFFECT_LIMITS.defaultCycles, 1, EFFECT_LIMITS.maxCycles, "cycles");
  const onMs = requireInt(
    input.on_ms,
    EFFECT_LIMITS.defaultIntervalMs,
    EFFECT_LIMITS.minIntervalMs,
    EFFECT_LIMITS.maxIntervalMs,
    "on_ms",
  );
  const offMs = requireInt(
    input.off_ms,
    EFFECT_LIMITS.defaultIntervalMs,
    EFFECT_LIMITS.minIntervalMs,
    EFFECT_LIMITS.maxIntervalMs,
    "off_ms",
  );
  if (cycles * (onMs + offMs) > EFFECT_LIMITS.maxTotalMs) {
    throw AppError.badRequest(
      `Effect too long: ${cycles} cycles × (${onMs}+${offMs}) ms exceeds ${EFFECT_LIMITS.maxTotalMs} ms`,
      "EFFECT_TOO_LONG",
    );
  }

  const targets = await resolveTargets(target);
  ensureDevicesFree(targets);
  const restoreStates: Partial<Record<DeviceName, DeviceState>> = {};
  for (const device of targets) {
    const current = deviceStore.get(device)?.state;
    if (current) restoreStates[device] = current;
  }

  const runtime = createRuntime(
    target,
    { kind: "blink", cycles, onMs, offMs },
    targets,
    input.source === "manual" ? "manual" : "llm",
    restoreStates,
  );

  recordTimerEvent("started");
  await logEvent({
    type: "system",
    description: `Timed effect #${runtime.state.effect_id} started: blink ${target} ×${cycles} (${onMs} ms on / ${offMs} ms off)`,
    source: runtime.source,
    payload: { effect_id: runtime.state.effect_id, target, cycles, on_ms: onMs, off_ms: offMs },
  });
  await persistEffectStarted(runtime);

  void runBlink(runtime);
  return runtime.state;
}

/** "Turn X on, then off after N seconds" / "turn X off in N minutes". */
export async function startTimedAction(input: TimedActionInput): Promise<EffectStateDto> {
  const target = validateTarget(input.target);
  const delayMs = requireInt(input.delay_ms, 0, EFFECT_LIMITS.minDelayMs, EFFECT_LIMITS.maxDelayMs, "delay_ms");
  if (input.final_state !== "ON" && input.final_state !== "OFF") {
    throw AppError.badRequest("final_state must be ON or OFF", "EFFECT_INVALID");
  }
  if (input.initial_state !== undefined && input.initial_state !== null) {
    if (input.initial_state !== "ON" && input.initial_state !== "OFF") {
      throw AppError.badRequest("initial_state must be ON, OFF or null", "EFFECT_INVALID");
    }
  }
  const initial = input.initial_state ?? null;

  const targets = await resolveTargets(target);
  ensureDevicesFree(targets);
  const runtime = createRuntime(
    target,
    { kind: "timed", initial, final: input.final_state, delayMs },
    targets,
    input.source === "manual" ? "manual" : "llm",
    {},
  );

  const description =
    initial !== null
      ? `Timed action #${runtime.state.effect_id} started: ${target} ${initial} now, ${input.final_state} in ${Math.round(
          delayMs / 1000,
        )} s`
      : `Timed action #${runtime.state.effect_id} started: ${target} ${input.final_state} in ${Math.round(
          delayMs / 1000,
        )} s`;
  recordTimerEvent("started");
  await logEvent({
    type: "system",
    description,
    source: runtime.source,
    payload: {
      effect_id: runtime.state.effect_id,
      target,
      initial_state: initial,
      final_state: input.final_state,
      delay_ms: delayMs,
    },
  });
  await persistEffectStarted(runtime);

  void runTimed(runtime);
  return runtime.state;
}

async function step(runtime: Runtime, state: DeviceState, detail?: { cycle?: number }): Promise<void> {
  const effect = runtime.state;
  const result = await sendCommand({
    target: effect.target,
    state,
    source: runtime.source,
    reasonContext: {
      requested_via: runtime.spec.kind === "blink" ? "timed_effect" : "timed_action",
      effect_id: effect.effect_id,
      mode: effect.mode,
      ...(detail?.cycle !== undefined ? { cycle: detail.cycle } : {}),
      state,
    },
  });
  for (const outcome of result.outcomes) {
    if (outcome.action_id === undefined) continue;
    const record: EffectActionDto = {
      device: outcome.device,
      state: outcome.state,
      action_id: outcome.action_id,
      at: new Date().toISOString(),
    };
    effect.actions.push(record);
  }
}

async function runBlink(runtime: Runtime): Promise<void> {
  const effect = runtime.state;
  const spec = runtime.spec as BlinkSpec;
  try {
    for (let cycle = 1; cycle <= spec.cycles; cycle += 1) {
      if (runtime.cancelled) break;
      await step(runtime, "ON", { cycle });
      await waitOrCancel(runtime, spec.onMs);
      if (runtime.cancelled) break;
      await step(runtime, "OFF", { cycle });
      await waitOrCancel(runtime, spec.offMs);
    }
  } catch (err) {
    effect.status = "failed";
    runtime.error = errorCodeFor(err);
    logger.error({ err, effectId: effect.effect_id }, "Timed effect failed");
  } finally {
    await finalize(runtime, { restore: true });
  }
}

async function runTimed(runtime: Runtime): Promise<void> {
  const effect = runtime.state;
  const spec = runtime.spec as TimedSpec;
  try {
    if (spec.initial && !runtime.cancelled) {
      await step(runtime, spec.initial);
    }
    if (!runtime.cancelled) {
      await waitOrCancel(runtime, runtime.waitMs ?? spec.delayMs);
    }
    if (!runtime.cancelled) {
      await step(runtime, spec.final);
    }
  } catch (err) {
    effect.status = "failed";
    runtime.error = errorCodeFor(err);
    logger.error({ err, effectId: effect.effect_id }, "Timed action failed");
  } finally {
    await finalize(runtime, { restore: false });
  }
}

async function finalize(runtime: Runtime, options: { restore: boolean }): Promise<void> {
  const effect = runtime.state;
  if (effect.status !== "failed") {
    effect.status = runtime.cancelled ? "cancelled" : "completed";
  }

  if (options.restore && runtime.spec.kind === "blink") {
    const restored: Record<string, DeviceState> = {};
    for (const [device, restoreState] of Object.entries(runtime.restoreStates) as Array<
      [DeviceName, DeviceState]
    >) {
      try {
        await sendCommand({
          target: device,
          state: restoreState,
          source: runtime.source,
          reasonContext: {
            requested_via: "timed_effect_restore",
            effect_id: effect.effect_id,
            restored_state: restoreState,
          },
        });
        restored[device] = restoreState;
      } catch (err) {
        logger.warn({ err, device, effectId: effect.effect_id }, "Could not restore device after effect");
      }
    }
    effect.restored = restored;
    await clearOverridesFor(runtime.targets);
  }

  effect.finished_at = new Date().toISOString();
  activeRuntimes.delete(effect.effect_id);
  await persistEffectFinished(runtime);
  const label =
    runtime.spec.kind === "blink"
      ? `blink ${effect.target} ×${runtime.spec.cycles}`
      : `${effect.target} ${runtime.spec.final} after ${Math.round(runtime.spec.delayMs / 1000)} s`;
  await logEvent({
    type: "system",
    description: `Timed job #${effect.effect_id} ${effect.status}: ${label}${
      effect.restored ? ` (restored ${Object.keys(effect.restored).length} device(s))` : ""
    }`,
    source: runtime.source,
    payload: {
      effect_id: effect.effect_id,
      mode: effect.mode,
      status: effect.status,
      actions: effect.actions.length,
      restored: effect.restored,
      ...(runtime.error !== null ? { error: runtime.error } : {}),
    },
  });
  logger.info(
    { effectId: effect.effect_id, status: effect.status, actions: effect.actions.length },
    "Timed job finished",
  );
}

export function getEffect(effectId: number): EffectStateDto | null {
  return effects.get(effectId) ?? null;
}

/** All running jobs, oldest first. */
export function getActiveEffects(): EffectStateDto[] {
  return [...activeRuntimes.values()].map((runtime) => runtime.state);
}

/** The most recently started running job (kept for single-job callers). */
export function getActiveEffect(): EffectStateDto | null {
  const all = getActiveEffects();
  return all[all.length - 1] ?? null;
}

export function cancelEffect(effectId: number): boolean {
  const runtime = activeRuntimes.get(effectId);
  if (!runtime || runtime.cancelled) return false;
  runtime.cancelled = true;
  recordTimerEvent("cancelled");
  void persistRowStatus(effectId, "cancelled", null);
  for (const waiter of runtime.waiters) waiter();
  runtime.waiters.clear();
  return true;
}

/**
 * Cancel running jobs. With `devices`, only jobs touching one of them are
 * cancelled; without it, every running job is cancelled.
 */
export function cancelActiveEffects(devices?: DeviceName[]): EffectStateDto[] {
  const cancelled: EffectStateDto[] = [];
  for (const runtime of [...activeRuntimes.values()]) {
    if (devices && devices.length > 0 && !runtime.targets.some((device) => devices.includes(device))) continue;
    if (cancelEffect(runtime.state.effect_id)) cancelled.push(runtime.state);
  }
  return cancelled;
}

export function cancelActiveEffect(): { cancelled: boolean; effect: EffectStateDto | null } {
  const cancelled = cancelActiveEffects();
  return { cancelled: cancelled.length > 0, effect: cancelled[cancelled.length - 1] ?? null };
}
