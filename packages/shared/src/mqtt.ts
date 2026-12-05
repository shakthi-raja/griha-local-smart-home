/**
 * MQTT interface contract v0.1 — shared by the backend, the ESP32 simulator
 * and (for display purposes) the frontend.
 *
 * Keep this file and mosquitto/config/acl in sync. The C++ firmware
 * implements the same contract by hand.
 */

export const SITE = "smarthome" as const;
export const DEFAULT_ROOM = "room1" as const;

// ---------------------------------------------------------------- devices
export type DeviceName = "light1" | "light2" | "light3" | "fan";
export const DEVICE_NAMES: readonly DeviceName[] = ["light1", "light2", "light3", "fan"];

export type DeviceState = "ON" | "OFF";

/** Why a command was issued (stored in MySQL `device_actions.triggered_by`). */
export type CommandSource = "manual" | "automation" | "llm" | "schedule";
/** A state change that did not come from a command (physical switch / touch). */
export type DeviceSource = CommandSource | "device";

export type ExecutionStatus = "PENDING" | "OK" | "ERROR" | "TIMEOUT";

export function isDeviceName(value: unknown): value is DeviceName {
  return typeof value === "string" && (DEVICE_NAMES as readonly string[]).includes(value);
}

export function isDeviceState(value: unknown): value is DeviceState {
  return value === "ON" || value === "OFF";
}

// ------------------------------------------------------------- payloads
// Device identifier constants (match the firmware's MQTT client ids).
export const SENSOR_DEVICE_ID = "esp32_sensor_01" as const;
export const CONTROL_DEVICE_ID = "esp32_control_01" as const;

export interface SensorSnapshot {
  device_id: string;
  /** Optional: server time is authoritative, see contract §3. */
  ts?: string;
  temperature?: number;
  humidity?: number;
  brightness?: number;
  occupancy?: boolean;
  distance_cm?: number;
}

export interface DeviceCommand {
  command_id: string;
  device: DeviceName;
  command: "SET";
  state: DeviceState;
  source: CommandSource;
  reason_id?: number | null;
  ts?: string;
}

export interface DeviceStateMessage {
  device: DeviceName;
  state: DeviceState;
  device_id?: string;
  command_id?: string;
  source?: DeviceSource;
  ts?: string;
}

export type AckStatus = "OK" | "ERROR";
export type AckErrorCode =
  | "UNKNOWN_DEVICE"
  | "INVALID_COMMAND"
  | "HARDWARE_FAIL"
  | "TIMEOUT";

export interface DeviceAck {
  command_id: string;
  device: DeviceName;
  status: AckStatus;
  state?: DeviceState;
  error?: AckErrorCode | null;
  ts?: string;
}

export interface MotionEvent {
  device_id: string;
  event: "motion";
  value: boolean;
  ts?: string;
}

export type TouchControl = DeviceName | "all_lights";

export interface TouchEvent {
  device_id: string;
  event: "touch";
  /** Target device. Firmware may send `device` instead, or only `channel`. */
  control?: TouchControl;
  device?: TouchControl;
  /** TTP224 channel 1-4 (TOUCH1..4 -> light1, light2, light3, fan). */
  channel?: number;
  gpio?: number;
  /** Defaults to TOGGLE. */
  action?: "TOGGLE" | "ON" | "OFF";
  value: boolean;
  ts?: string;
}

export interface GestureEvent {
  device_id: string;
  event: "gesture";
  gesture: string;
  confidence?: number;
  ts?: string;
}

export interface Heartbeat {
  device_id: string;
  uptime_s?: number;
  wifi_rssi?: number;
  free_heap?: number;
  fw?: string;
  ts?: string;
}

export interface DeviceStatusMessage {
  device_id: string;
  online: boolean;
  fw?: string;
  reason?: string;
  ts?: string | null;
}

// ---------------------------------------------------------------- topics
export interface TopicSet {
  sensorsState: string;
  eventsMotion: string;
  eventsTouch: string;
  eventsGesture: string;
  deviceSet: (device: string) => string;
  deviceState: (device: string) => string;
  deviceAck: (device: string) => string;
  heartbeat: string;
  deviceStatus: (deviceId: string) => string;
  /** `smarthome/room1/#` */
  all: string;
}

export function createTopics(room: string = DEFAULT_ROOM): TopicSet {
  const base = `${SITE}/${room}`;
  return {
    sensorsState: `${base}/sensors/state`,
    eventsMotion: `${base}/events/motion`,
    eventsTouch: `${base}/events/touch`,
    eventsGesture: `${base}/events/gesture`,
    deviceSet: (device) => `${base}/devices/${device}/set`,
    deviceState: (device) => `${base}/devices/${device}/state`,
    deviceAck: (device) => `${base}/devices/${device}/ack`,
    heartbeat: `${base}/system/heartbeat`,
    deviceStatus: (deviceId) => `${base}/system/status/${deviceId}`,
    all: `${base}/#`,
  };
}

export const TOPICS = createTopics();

export type ParsedTopic =
  | { kind: "sensorState" }
  | { kind: "event"; event: "motion" | "touch" | "gesture" }
  | { kind: "deviceSet"; device: string }
  | { kind: "deviceState"; device: string }
  | { kind: "deviceAck"; device: string }
  | { kind: "heartbeat" }
  | { kind: "deviceStatus"; deviceId: string }
  | { kind: "unknown"; topic: string };

/**
 * Classify an incoming MQTT topic. Returns structured routing info so the
 * backend never has to do ad-hoc string matching.
 */
export function parseTopic(topic: string, room: string = DEFAULT_ROOM): ParsedTopic {
  const base = `${SITE}/${room}/`;
  if (!topic.startsWith(base)) return { kind: "unknown", topic };
  const rest = topic.slice(base.length);
  const parts = rest.split("/");

  const [head, second, third, fourth] = parts;
  if (head === "sensors" && second === "state" && parts.length === 2) {
    return { kind: "sensorState" };
  }
  if (head === "events" && (second === "motion" || second === "touch" || second === "gesture")) {
    return { kind: "event", event: second };
  }
  if (head === "devices" && second && third && parts.length === 3) {
    if (third === "set") return { kind: "deviceSet", device: second };
    if (third === "state") return { kind: "deviceState", device: second };
    if (third === "ack") return { kind: "deviceAck", device: second };
  }
  if (head === "system" && second === "heartbeat" && parts.length === 2) {
    return { kind: "heartbeat" };
  }
  if (head === "system" && second === "status" && third && parts.length === 3) {
    return { kind: "deviceStatus", deviceId: third };
  }
  if (fourth !== undefined) {
    return { kind: "unknown", topic };
  }
  return { kind: "unknown", topic };
}
