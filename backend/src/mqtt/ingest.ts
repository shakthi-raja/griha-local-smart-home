import {
  isDeviceName,
  isDeviceState,
  parseTopic,
  type DeviceAck,
  type DeviceDto,
  type DeviceState,
  type DeviceStateMessage,
  type SensorSnapshot,
} from "@smarthome/shared";
import { config } from "../config";
import { exec } from "../db/mysql";
import { writeSensorSnapshot } from "../db/influx";
import { logger } from "../logger";
import { publishRealtime } from "../realtime/bus";
import { automationEngine } from "../services/automationEngine";
import { deviceStore } from "../services/deviceStore";
import { logEvent } from "../services/eventService";
import { handleDeviceAck, sendCommand } from "../services/actionService";
import { setOverride } from "../services/overrideService";
import { sensorStore } from "../services/sensorStore";

// ---------------------------------------------------------------- helpers
/**
 * Push fresh device DTOs to connected dashboards. Best-effort: the bus never
 * throws and a stream write failure is isolated inside the stream route, so
 * this cannot break MQTT message handling.
 */
function publishDevices(devices: readonly DeviceDto[]): void {
  if (devices.length === 0) return;
  const at = new Date().toISOString();
  for (const device of devices) {
    publishRealtime({ type: "device", at, device });
  }
}

/** Push the merged sensor view after a snapshot/occupancy update (best-effort). */
function publishSensors(): void {
  publishRealtime({ type: "sensors", at: new Date().toISOString(), sensors: sensorStore.toDto() });
}

function asObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

async function markBoardSeen(boardId: string | undefined, online = true, fw?: string): Promise<void> {
  if (!boardId) return;
  try {
    await exec(
      `UPDATE boards
          SET is_online = ?, last_seen_at = NOW(3), fw_version = COALESCE(?, fw_version)
        WHERE board_id = ?`,
      [online ? 1 : 0, fw ?? null, boardId],
    );
    if (online) {
      await exec(`UPDATE devices SET last_seen_at = NOW(3) WHERE controller_board_id = ?`, [boardId]);
    }
    // Only real online/offline transitions are pushed: heartbeats arrive every
    // 30 s and must not spam the dashboard with no-op device frames.
    publishDevices(deviceStore.setBoardOnline(boardId, online));
  } catch (err) {
    logger.warn({ err, boardId }, "Could not update board last-seen");
  }
}

// ---------------------------------------------------------------- handlers
async function handleSensorSnapshot(payload: Record<string, unknown>): Promise<void> {
  const deviceId = asString(payload.device_id);
  if (!deviceId) {
    logger.warn("Sensor snapshot without device_id ignored");
    return;
  }
  const snapshot: SensorSnapshot = { device_id: deviceId };
  const ts = asString(payload.ts);
  if (ts) snapshot.ts = ts;

  const temperature = asNumber(payload.temperature);
  if (temperature !== undefined) snapshot.temperature = temperature;
  const humidity = asNumber(payload.humidity);
  if (humidity !== undefined) snapshot.humidity = humidity;
  const brightness = asNumber(payload.brightness);
  if (brightness !== undefined) snapshot.brightness = brightness;
  const distance = asNumber(payload.distance_cm);
  if (distance !== undefined) snapshot.distance_cm = distance;
  const occupancy = asBoolean(payload.occupancy);
  if (occupancy !== undefined) snapshot.occupancy = occupancy;

  if (
    snapshot.temperature === undefined &&
    snapshot.humidity === undefined &&
    snapshot.brightness === undefined &&
    snapshot.occupancy === undefined &&
    snapshot.distance_cm === undefined
  ) {
    logger.warn({ deviceId }, "Sensor snapshot without any known value ignored");
    return;
  }

  sensorStore.apply(snapshot);
  publishSensors();
  writeSensorSnapshot(snapshot, new Date());
  await markBoardSeen(deviceId, true);
  await automationEngine.evaluate();
}

async function handleMotion(payload: Record<string, unknown>): Promise<void> {
  const value = asBoolean(payload.value);
  if (value === undefined) return;
  const deviceId = asString(payload.device_id);
  sensorStore.setOccupancy(value);
  publishSensors();
  await markBoardSeen(deviceId, true);
  await logEvent({
    type: "motion",
    description: value ? "PIR motion detected" : "PIR motion ended",
    source: "device",
    boardId: deviceId ?? null,
    payload,
  });
  await automationEngine.evaluate();
}

/**
 * Touch panel (external TTP224 on the sensor board).
 *
 * Each press toggles the referenced device: the backend reads the current
 * server-side state and sends the opposite command through the normal command
 * pipeline (source "manual"), so the action is validated, acked, recorded with
 * a reason and turned into a manual override exactly like a dashboard command.
 */
const lastTouchAt = new Map<string, number>();
const TOUCH_DEBOUNCE_MS = 700;

function touchTargetState(control: string): DeviceState | null {
  if (control === "all_lights") {
    const lights = ["light1", "light2", "light3"] as const;
    const states = lights.map((light) => deviceStore.get(light)?.state ?? "OFF");
    return states.every((state) => state === "ON") ? "OFF" : "ON";
  }
  if (!isDeviceName(control)) return null;
  const current = deviceStore.get(control)?.state ?? "OFF";
  return current === "ON" ? "OFF" : "ON";
}

/** Default TTP224 channel wiring (TOUCH1..4 -> ceiling, desk, ambient, fan). */
const TOUCH_CHANNELS: Record<number, string> = { 1: "light1", 2: "light2", 3: "light3", 4: "fan" };

/**
 * Which device a touch event targets. Accepts the contract field `control`,
 * the firmware's `device` field, or only a `channel` number (1-4).
 */
export function resolveTouchControl(payload: Record<string, unknown>): string | undefined {
  const named = asString(payload.control) ?? asString(payload.device);
  if (named) return named.trim().toLowerCase();
  const channel = typeof payload.channel === "number" ? payload.channel : Number(payload.channel);
  return Number.isInteger(channel) ? TOUCH_CHANNELS[channel] : undefined;
}

/** Optional explicit action: TOGGLE (default), ON or OFF. */
function touchAction(payload: Record<string, unknown>): "TOGGLE" | DeviceState {
  const action = asString(payload.action)?.toUpperCase();
  return action === "ON" || action === "OFF" ? action : "TOGGLE";
}

async function handleTouch(payload: Record<string, unknown>): Promise<void> {
  const control = resolveTouchControl(payload);
  if (!control) {
    logger.warn({ payload }, "Touch event without control/device/channel - ignoring");
    return;
  }
  const deviceId = asString(payload.device_id);
  const pressed = asBoolean(payload.value);

  await markBoardSeen(deviceId, true);
  await logEvent({
    type: "touch",
    description: `Touch input: ${control}${pressed === false ? " (release)" : ""}`,
    source: "device",
    boardId: deviceId ?? null,
    deviceKey: isDeviceName(control) ? control : null,
    payload,
  });

  // Only a press toggles a device; a release (value:false) is just logged.
  if (pressed === false) return;

  const action = touchAction(payload);
  const targetState: DeviceState | null =
    action === "TOGGLE" ? touchTargetState(control) : isDeviceName(control) || control === "all_lights" ? action : null;
  if (targetState === null) {
    logger.warn({ control }, "Touch event with unknown control - ignoring");
    return;
  }

  const now = Date.now();
  const last = lastTouchAt.get(control) ?? 0;
  if (now - last < TOUCH_DEBOUNCE_MS) {
    logger.debug({ control }, "Touch event de-bounced");
    return;
  }
  lastTouchAt.set(control, now);

  try {
    const result = await sendCommand({
      target: control,
      state: targetState,
      source: "manual",
      reasonContext: {
        requested_via: "touch_panel",
        touch_control: control,
        touch_board: deviceId ?? null,
        note: `Touch input toggled ${control} to ${targetState}`,
      },
    });
    logger.info(
      { control, targetState, commands: result.outcomes.length },
      "Touch input translated into a device command",
    );
  } catch (err) {
    logger.warn({ err, control }, "Could not turn touch input into a device command");
  }
}

async function handleGesture(payload: Record<string, unknown>): Promise<void> {
  const gesture = asString(payload.gesture);
  if (!gesture) return;
  const deviceId = asString(payload.device_id);
  await logEvent({
    type: "gesture",
    description: `Gesture detected: ${gesture}`,
    source: "device",
    boardId: deviceId ?? null,
    payload,
  });
}

async function handleDeviceState(payload: Record<string, unknown>, retained = false): Promise<void> {
  const device = asString(payload.device);
  const state = payload.state;
  if (!isDeviceName(device) || !isDeviceState(state)) {
    logger.warn({ payload }, "Invalid device state message ignored");
    return;
  }
  if (retained) {
    // Broker replay of the last reported state (on subscribe after a restart).
    // Keep the state, but it is no proof the board is alive: do not mark it
    // online, refresh last_seen, log a transition or create an override.
    const { changed } = deviceStore.applyState(device, state);
    if (changed) {
      const dto = deviceStore.toDto(device);
      if (dto) publishDevices([dto]);
    }
    return;
  }
  const commandId = asString(payload.command_id);
  const fromCommand = commandId !== undefined;
  // Boards report their real relay state on boot. That is not a manual
  // change and must not create an automation-blocking override.
  const isBootReport = payload.boot === true;
  const previousEntry = deviceStore.get(device);
  const previous = previousEntry?.state ?? null;
  const wasOnline = previousEntry?.online ?? false;

  deviceStore.applyState(device, state, { online: true, lastSeenAt: new Date() });

  try {
    await exec(
      `UPDATE devices
          SET current_state = ?, is_online = TRUE, last_seen_at = NOW(3)
        WHERE device_key = ?`,
      [state, device],
    );
  } catch (err) {
    logger.warn({ err, device }, "Could not persist device state");
  }

  // Push the new device DTO on a real state change or an offline->online
  // transition; a retransmitted identical state is not worth a frame.
  if (previous !== state || !wasOnline) {
    const dto = deviceStore.toDto(device);
    if (dto) publishDevices([dto]);
  }

  if (previous !== state) {
    await logEvent({
      type: "device_status",
      description: `${device} state changed to ${state}${
        fromCommand ? " (command acknowledged)" : isBootReport ? " (boot report)" : " (local change)"
      }`,
      source: fromCommand ? "backend" : "device",
      deviceKey: device,
      payload: { state, previous_state: previous, command_id: commandId ?? null },
    });

    // A real local change (touch panel / physical switch) is a manual
    // override: automation must not immediately undo it. Boot-time state
    // replay and retransmissions are not transitions, so they never create
    // an override.
    if (!fromCommand && !isBootReport) {
      await setOverride([device], state, "device_state");
      await logEvent({
        type: "override",
        description: `Manual override: ${device} ${state} for ${config.OVERRIDE_MINUTES} min (local change)`,
        source: "device",
        deviceKey: device,
        payload: { state, minutes: config.OVERRIDE_MINUTES },
      });
    }
  }
}

async function handleHeartbeat(payload: Record<string, unknown>): Promise<void> {
  const deviceId = asString(payload.device_id);
  if (!deviceId) return;
  const fw = asString(payload.fw);
  await markBoardSeen(deviceId, true, fw);
}

async function handleDeviceStatus(payload: Record<string, unknown>): Promise<void> {
  const deviceId = asString(payload.device_id);
  const online = asBoolean(payload.online);
  if (!deviceId || online === undefined) return;
  const fw = asString(payload.fw);
  await markBoardSeen(deviceId, online, fw);
  try {
    await exec(`UPDATE devices SET is_online = ? WHERE controller_board_id = ?`, [
      online ? 1 : 0,
      deviceId,
    ]);
  } catch {
    /* non-critical */
  }
  // markBoardSeen already pushes the transition; this covers the case where the
  // boards UPDATE failed but the device rows were still updated.
  publishDevices(deviceStore.setBoardOnline(deviceId, online));
}

async function handleAck(payload: Record<string, unknown>): Promise<void> {
  const commandId = asString(payload.command_id);
  const status = payload.status;
  if (!commandId || (status !== "OK" && status !== "ERROR")) return;
  const ack: DeviceAck = {
    command_id: commandId,
    device: (asString(payload.device) ?? "") as DeviceAck["device"],
    status,
  };
  const state = payload.state;
  if (isDeviceState(state)) ack.state = state;
  const error = asString(payload.error);
  if (error) ack.error = error as DeviceAck["error"];
  await handleDeviceAck(ack);
}

// ---------------------------------------------------------------- dispatch
export function handleMqttMessage(topic: string, raw: string, retained = false): void {
  const parsed = parseTopic(topic, config.ROOM);
  if (parsed.kind === "unknown") {
    logger.debug({ topic }, "Ignoring unknown MQTT topic");
    return;
  }
  const payload = asObject(raw);
  if (!payload) {
    logger.warn({ topic }, "Ignoring non-JSON MQTT payload");
    return;
  }

  const run = (name: string, task: Promise<void>): void => {
    task.catch((err: unknown) => logger.error({ err, topic, handler: name }, "MQTT handler failed"));
  };

  switch (parsed.kind) {
    case "sensorState":
      run("sensorState", handleSensorSnapshot(payload));
      break;
    case "event":
      if (parsed.event === "motion") run("motion", handleMotion(payload));
      else if (parsed.event === "touch") run("touch", handleTouch(payload));
      else run("gesture", handleGesture(payload));
      break;
    case "deviceState":
      run("deviceState", handleDeviceState(payload, retained));
      break;
    case "deviceAck":
      run("deviceAck", handleAck(payload));
      break;
    case "heartbeat":
      run("heartbeat", handleHeartbeat(payload));
      break;
    case "deviceStatus":
      run("deviceStatus", handleDeviceStatus(payload));
      break;
    case "deviceSet":
      // The backend publishes these; ignore any echo from a device.
      break;
  }
}

/** Re-exported for tests / tooling. */
export type { DeviceStateMessage };
