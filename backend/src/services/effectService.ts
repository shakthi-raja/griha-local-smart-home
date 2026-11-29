import type {
  BlinkEffectBody,
  DeviceName,
  DeviceState,
  EffectActionDto,
  EffectStateDto,
} from "@smarthome/shared";
import { AppError } from "../errors";
import { logger } from "../logger";
import { resolveTargets, sendCommand } from "./actionService";
import { deviceStore } from "./deviceStore";
import { logEvent } from "./eventService";
import { clearOverridesFor } from "./overrideService";

/**
 * Bounded timed effects ("blink the lights N times").
 *
 * The LLM / deterministic parser only produces parameters; this service owns
 * safety: hard caps on cycles and intervals, one effect at a time, restore of
 * the previous device states, cleanup of the manual overrides created by the
 * intermediate commands, and an event-log trail.
 */

export const EFFECT_LIMITS = {
  minIntervalMs: 250,
  maxIntervalMs: 10_000,
  maxCycles: 20,
  maxTotalMs: 60_000,
  defaultCycles: 3,
  defaultIntervalMs: 1000,
} as const;

const VALID_TARGETS = new Set(["light1", "light2", "light3", "fan", "all_lights"]);

interface Runtime {
  state: EffectStateDto;
  cancelled: boolean;
  targets: DeviceName[];
  restoreStates: Partial<Record<DeviceName, DeviceState>>;
}

let nextEffectId = 1;
let activeRuntime: Runtime | null = null;
const effects = new Map<number, EffectStateDto>();

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function requireInt(value: number | undefined, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw AppError.badRequest(`${name} must be an integer between ${min} and ${max}`, "EFFECT_INVALID");
  }
  return value;
}

export async function startBlinkEffect(input: BlinkEffectBody): Promise<EffectStateDto> {
  if (activeRuntime !== null) {
    throw AppError.conflict("A timed effect is already running - wait for it to finish.", "EFFECT_BUSY");
  }

  const target = input.device ?? "all_lights";
  if (!VALID_TARGETS.has(target)) {
    throw AppError.badRequest(`Unknown effect target: ${target}`, "EFFECT_INVALID");
  }

  const cycles = requireInt(
    input.cycles,
    EFFECT_LIMITS.defaultCycles,
    1,
    EFFECT_LIMITS.maxCycles,
    "cycles",
  );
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

  const restore = input.restore ?? true;
  const effectId = nextEffectId++;
  const state: EffectStateDto = {
    effect_id: effectId,
    mode: "blink",
    target,
    cycles,
    on_ms: onMs,
    off_ms: offMs,
    restore,
    status: "running",
    started_at: new Date().toISOString(),
    finished_at: null,
    restored: null,
    actions: [],
  };
  const runtime: Runtime = { state, cancelled: false, targets, restoreStates };
  activeRuntime = runtime;
  effects.set(effectId, state);

  await logEvent({
    type: "system",
    description: `Timed effect #${effectId} started: blink ${target} ×${cycles} (${onMs} ms on / ${offMs} ms off)`,
    source: input.source === "manual" ? "manual" : "llm",
    payload: { effect_id: effectId, target, cycles, on_ms: onMs, off_ms: offMs, restore },
  });

  void run(runtime, input.source === "manual" ? "manual" : "llm");
  return state;
}

async function step(runtime: Runtime, state: DeviceState, cycle: number): Promise<void> {
  const effect = runtime.state;
  const result = await sendCommand({
    target: effect.target,
    state,
    source: "llm",
    reasonContext: {
      requested_via: "timed_effect",
      effect_id: effect.effect_id,
      effect: "blink",
      cycle,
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

async function run(runtime: Runtime, source: "llm" | "manual"): Promise<void> {
  const effect = runtime.state;
  try {
    for (let cycle = 1; cycle <= effect.cycles; cycle += 1) {
      if (runtime.cancelled) break;
      await step(runtime, "ON", cycle);
      await sleep(effect.on_ms);
      if (runtime.cancelled) break;
      await step(runtime, "OFF", cycle);
      await sleep(effect.off_ms);
    }
  } catch (err) {
    effect.status = "failed";
    effect.finished_at = new Date().toISOString();
    logger.error({ err, effectId: effect.effect_id }, "Timed effect failed");
  } finally {
    if (effect.status !== "failed") {
      effect.status = runtime.cancelled ? "cancelled" : "completed";
    }

    if (effect.restore) {
      const restored: Record<string, DeviceState> = {};
      for (const [device, restoreState] of Object.entries(runtime.restoreStates) as Array<
        [DeviceName, DeviceState]
      >) {
        try {
          await sendCommand({
            target: device,
            state: restoreState,
            source: "llm",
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
      // The intermediate commands created manual overrides; clear them so the
      // automation engine resumes normal behaviour after the effect.
      await clearOverridesFor(runtime.targets);
    }

    effect.finished_at = new Date().toISOString();
    activeRuntime = null;
    await logEvent({
      type: "system",
      description: `Timed effect #${effect.effect_id} ${effect.status}: blink ${effect.target} ×${effect.cycles}${
        effect.restored ? ` (restored ${Object.keys(effect.restored).length} device(s))` : ""
      }`,
      source: source === "manual" ? "manual" : "llm",
      payload: {
        effect_id: effect.effect_id,
        status: effect.status,
        actions: effect.actions.length,
        restored: effect.restored,
      },
    });
    logger.info(
      { effectId: effect.effect_id, status: effect.status, actions: effect.actions.length },
      "Timed effect finished",
    );
  }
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
  return true;
}
