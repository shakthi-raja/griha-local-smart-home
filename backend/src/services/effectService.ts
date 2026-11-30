import type {
  BlinkEffectBody,
  DeviceName,
  DeviceState,
  EffectActionDto,
  EffectMode,
  EffectStateDto,
} from "@smarthome/shared";
import { AppError } from "../errors";
import { logger } from "../logger";
import { resolveTargets, sendCommand } from "./actionService";
import { deviceStore } from "./deviceStore";
import { logEvent } from "./eventService";
import { clearOverridesFor } from "./overrideService";
import { recordTimerEvent } from "./metricsService";

/**
 * Bounded timed actions and effects.
 *
 * - blink: flash a device/group N times, then restore the previous states.
 * - auto_off: apply an initial state now ("turn on the lamp") and the final
 *   state after a delay ("and turn it off after 10 seconds").
 * - delayed: apply a single state after a delay ("turn the fan off in 2 min").
 *
 * The LLM / deterministic parser only produces parameters; this service owns
 * safety: hard caps, one timed job at a time, cancel support, restore/override
 * cleanup where relevant, and an event-log trail.
 */

export const EFFECT_LIMITS = {
  minIntervalMs: 250,
  maxIntervalMs: 10_000,
  maxCycles: 20,
  maxTotalMs: 60_000,
  minDelayMs: 1_000,
  maxDelayMs: 300_000,
  defaultCycles: 3,
  defaultIntervalMs: 1000,
} as const;

const VALID_TARGETS = new Set(["light1", "light2", "light3", "fan", "all_lights"]);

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
  source: "llm" | "manual";
  waiters: Set<() => void>;
}

export interface TimedActionInput {
  target: string;
  delay_ms: number;
  /** Applied immediately; use null to only run the final state after the delay. */
  initial_state?: DeviceState | null;
  final_state: DeviceState;
  source?: "llm" | "manual";
}

let nextEffectId = 1;
let activeRuntime: Runtime | null = null;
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

function ensureIdle(): void {
  if (activeRuntime !== null) {
    throw AppError.conflict(
      "A timed action/effect is already running - wait for it to finish or cancel it.",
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
  source: "llm" | "manual",
  restoreStates: Partial<Record<DeviceName, DeviceState>>,
): Runtime {
  const effectId = nextEffectId++;
  const state: EffectStateDto = {
    effect_id: effectId,
    mode: modeForSpec(spec),
    target,
    ...(spec.kind === "blink"
      ? { cycles: spec.cycles, on_ms: spec.onMs, off_ms: spec.offMs, restore: true }
      : { delay_ms: spec.delayMs, initial_state: spec.initial, final_state: spec.final, restore: false }),
    status: "running",
    started_at: new Date().toISOString(),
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
    waiters: new Set(),
  };
  activeRuntime = runtime;
  effects.set(effectId, state);
  return runtime;
}

/** Blink a device or group N times, then restore the previous states. */
export async function startBlinkEffect(input: BlinkEffectBody): Promise<EffectStateDto> {
  ensureIdle();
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

  void runBlink(runtime);
  return runtime.state;
}

/** "Turn X on, then off after N seconds" / "turn X off in N minutes". */
export async function startTimedAction(input: TimedActionInput): Promise<EffectStateDto> {
  ensureIdle();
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
      await waitOrCancel(runtime, spec.delayMs);
    }
    if (!runtime.cancelled) {
      await step(runtime, spec.final);
    }
  } catch (err) {
    effect.status = "failed";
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
  activeRuntime = null;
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

export function getActiveEffect(): EffectStateDto | null {
  return activeRuntime?.state ?? null;
}

export function cancelEffect(effectId: number): boolean {
  if (!activeRuntime || activeRuntime.state.effect_id !== effectId) return false;
  activeRuntime.cancelled = true;
  recordTimerEvent("cancelled");
  for (const waiter of activeRuntime.waiters) waiter();
  activeRuntime.waiters.clear();
  return true;
}

export function cancelActiveEffect(): { cancelled: boolean; effect: EffectStateDto | null } {
  if (!activeRuntime) return { cancelled: false, effect: null };
  const state = activeRuntime.state;
  cancelEffect(state.effect_id);
  return { cancelled: true, effect: state };
}
