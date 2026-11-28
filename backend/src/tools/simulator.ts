/**
 * ESP32 simulator.
 *
 * Pretends to be both boards so the whole server side can be developed and
 * demonstrated before the real hardware exists:
 *   - esp32_sensor_01 : publishes retained sensor snapshots, motion events,
 *                       heartbeats, birth/LWT status
 *   - esp32_control_01: subscribes to device commands, acknowledges them,
 *                       publishes retained device state, touch events
 *
 * Usage:
 *   pnpm --filter @smarthome/api simulate            # realistic demo mode (both boards)
 *   SIM_MODE=idle pnpm --filter @smarthome/api simulate   # deterministic (tests)
 *   SIM_TOUCH=1 ...                                  # random touch overrides
 *   SIM_ROLE=control ...                             # only simulate the lights/fan board
 *   SIM_ROLE=sensor ...                              # only simulate the sensor board
 *
 * SIM_ROLE is useful while only one real ESP32 is connected: e.g. with the real
 * sensor board publishing you can run `SIM_ROLE=control make sim` so lights/fan
 * still work, and vice versa.
 */
import { randomUUID } from "node:crypto";
import mqtt, { type MqttClient } from "mqtt";
import {
  CONTROL_DEVICE_ID,
  DEVICE_NAMES,
  SENSOR_DEVICE_ID,
  createTopics,
  isDeviceName,
  isDeviceState,
  parseTopic,
  type DeviceAck,
  type DeviceCommand,
  type DeviceName,
  type DeviceState,
} from "@smarthome/shared";
import { config } from "../config";

const topics = createTopics(config.ROOM);
const intervalMs = Number(process.env.SIM_INTERVAL_MS ?? 2000);
const mode = process.env.SIM_MODE ?? "realistic";
const idle = mode === "idle";
const touchEnabled = process.env.SIM_TOUCH === "1";
const roleRaw = (process.env.SIM_ROLE ?? "both").toLowerCase();
const role = roleRaw === "sensor" || roleRaw === "control" ? roleRaw : "both";
const enableSensor = role === "sensor" || role === "both";
const enableControl = role === "control" || role === "both";

const sensorUser = process.env.MQTT_SENSOR_USER ?? "esp32_sensor_01";
const sensorPassword = process.env.MQTT_SENSOR_PASSWORD;
const controlUser = process.env.MQTT_CONTROL_USER ?? "esp32_control_01";
const controlPassword = process.env.MQTT_CONTROL_PASSWORD;

if (!sensorPassword || !controlPassword) {
  console.error("Missing MQTT credentials. Run ./scripts/bootstrap.sh first.");
  process.exit(1);
}

// ------------------------------------------------------------------ helpers
const startedAt = Date.now();
const log = (message: string, extra?: unknown): void =>
  console.log(`[sim ${new Date().toISOString().slice(11, 19)}] ${message}`, extra ?? "");

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));
const round1 = (value: number): number => Math.round(value * 10) / 10;

// ----------------------------------------------------------- sensor values
const sensorState = {
  temperature: 28.0,
  humidity: 62.0,
  brightness: 320,
  occupancy: false,
  distance_cm: 190.0,
};
let motionWindowEndsAt = 0;
const occupancyChangeAt = { value: Date.now() + 45_000 };

function stepSensors(): void {
  if (idle) {
    sensorState.temperature = 27.5;
    sensorState.humidity = 60.0;
    sensorState.brightness = 450;
    sensorState.occupancy = false;
    sensorState.distance_cm = 200.0;
    return;
  }
  const now = Date.now();
  sensorState.temperature = clamp(sensorState.temperature + (Math.random() - 0.48) * 0.35, 24, 33);
  sensorState.humidity = clamp(sensorState.humidity + (Math.random() - 0.5) * 1.2, 40, 80);

  // Brightness follows a slow random walk; stronger during "evening".
  const hour = new Date().getHours();
  const base = hour >= 18 || hour < 6 ? 60 : 420;
  sensorState.brightness = clamp(
    Math.round(sensorState.brightness + (base - sensorState.brightness) * 0.08 + (Math.random() - 0.5) * 30),
    5,
    900,
  );

  if (now > occupancyChangeAt.value) {
    sensorState.occupancy = !sensorState.occupancy;
    if (sensorState.occupancy) {
      motionWindowEndsAt = now + 20_000;
    }
    occupancyChangeAt.value = now + (40_000 + Math.random() * 60_000);
    log(`occupancy -> ${sensorState.occupancy}`);
  }
  if (motionWindowEndsAt > 0 && now > motionWindowEndsAt) {
    motionWindowEndsAt = 0;
  }
  sensorState.distance_cm = clamp(
    sensorState.occupancy
      ? sensorState.distance_cm + (Math.random() - 0.5) * 8
      : 220 + Math.random() * 60,
    30,
    400,
  );
}

function publishSensorSnapshot(sensor: MqttClient): void {
  const payload = {
    device_id: SENSOR_DEVICE_ID,
    ts: new Date().toISOString(),
    temperature: round1(sensorState.temperature),
    humidity: round1(sensorState.humidity),
    brightness: sensorState.brightness,
    occupancy: sensorState.occupancy,
    distance_cm: round1(sensorState.distance_cm),
  };
  sensor.publish(topics.sensorsState, JSON.stringify(payload), { qos: 1, retain: true });
}

function publishMotion(sensor: MqttClient, value: boolean): void {
  sensor.publish(
    topics.eventsMotion,
    JSON.stringify({ device_id: SENSOR_DEVICE_ID, event: "motion", value, ts: new Date().toISOString() }),
    { qos: 1, retain: false },
  );
}

// -------------------------------------------------------- device states
const deviceStates: Record<DeviceName, DeviceState> = {
  light1: "ON",
  light2: "OFF",
  light3: "OFF",
  fan: "OFF",
};

function publishDeviceState(
  control: MqttClient,
  device: DeviceName,
  commandId?: string,
  boot = false,
): void {
  const payload: Record<string, unknown> = {
    device,
    state: deviceStates[device],
    device_id: CONTROL_DEVICE_ID,
    source: commandId ? "automation" : "device",
    ts: new Date().toISOString(),
  };
  if (commandId) payload.command_id = commandId;
  // Boot-time state reporting must not be mistaken for a manual override.
  if (boot) payload.boot = true;
  control.publish(topics.deviceState(device), JSON.stringify(payload), { qos: 1, retain: true });
}

function publishBirth(client: MqttClient, deviceId: string, firmware: string): void {
  client.publish(
    topics.deviceStatus(deviceId),
    JSON.stringify({ device_id: deviceId, online: true, fw: firmware, ts: new Date().toISOString() }),
    { qos: 1, retain: true },
  );
}

function connectClient(
  username: string,
  password: string,
  deviceId: string,
  firmware: string,
): MqttClient {
  const client = mqtt.connect(`mqtt://${config.MQTT_HOST}:${config.MQTT_PORT}`, {
    username,
    password,
    clientId: `${deviceId}-sim-${randomUUID().slice(0, 8)}`,
    clean: true,
    keepalive: 30,
    reconnectPeriod: 2000,
    will: {
      topic: topics.deviceStatus(deviceId),
      payload: JSON.stringify({ device_id: deviceId, online: false, reason: "lwt", ts: null }),
      qos: 1,
      retain: true,
    },
  });
  client.on("connect", () => {
    log(`${deviceId} connected`);
    publishBirth(client, deviceId, firmware);
  });
  client.on("error", (err) => log(`${deviceId} MQTT error: ${err.message}`));
  return client;
}

// ---------------------------------------------------------------- startup
const sensorClient = enableSensor
  ? connectClient(sensorUser, sensorPassword, SENSOR_DEVICE_ID, "sim-sensor-1.0.0")
  : null;
const controlClient = enableControl
  ? connectClient(controlUser, controlPassword, CONTROL_DEVICE_ID, "sim-control-1.0.0")
  : null;

if (controlClient) {
  const control = controlClient;
  control.on("connect", () => {
    control.subscribe(topics.deviceSet("+"), { qos: 1 });
    for (const device of DEVICE_NAMES) publishDeviceState(control, device, undefined, true);

    control.on("message", (topic, raw) => {
      const parsed = parseTopic(topic, config.ROOM);
      if (parsed.kind !== "deviceSet") return;
      let command: DeviceCommand;
      try {
        command = JSON.parse(raw.toString()) as DeviceCommand;
      } catch {
        log("invalid command JSON", raw.toString());
        return;
      }
      const { command_id: commandId, device, state } = command;
      if (!isDeviceName(device) || !isDeviceState(state)) {
        log("invalid command", command);
        return;
      }
      // Simulate relay switching latency.
      setTimeout(() => {
        deviceStates[device] = state;
        publishDeviceState(control, device, commandId);
        const ack: DeviceAck = {
          command_id: commandId,
          device,
          status: "OK",
          state,
          error: null,
          ts: new Date().toISOString(),
        };
        control.publish(topics.deviceAck(device), JSON.stringify(ack), { qos: 1, retain: false });
        log(`acked ${device} -> ${state}`);
      }, 60 + Math.floor(Math.random() * 80));
    });
  });
}

if (sensorClient) {
  const sensor = sensorClient;
  sensor.on("connect", () => {
    publishSensorSnapshot(sensor);
  });
}

// -------------------------------------------------------------- loops
const sensorLoop =
  sensorClient !== null
    ? setInterval(() => {
        const sensor = sensorClient;
        if (!sensor) return;
        const wasOccupancy = sensorState.occupancy;
        stepSensors();
        if (sensorState.occupancy !== wasOccupancy) {
          publishMotion(sensor, sensorState.occupancy);
        }
        publishSensorSnapshot(sensor);
      }, intervalMs)
    : null;

const heartbeatLoop = setInterval(() => {
  const uptime = Math.round((Date.now() - startedAt) / 1000);
  const base = { uptime_s: uptime, wifi_rssi: -58, free_heap: 81234, ts: new Date().toISOString() };
  sensorClient?.publish(
    topics.heartbeat,
    JSON.stringify({ device_id: SENSOR_DEVICE_ID, fw: "sim-sensor-1.0.0", ...base }),
    { qos: 0, retain: false },
  );
  controlClient?.publish(
    topics.heartbeat,
    JSON.stringify({ device_id: CONTROL_DEVICE_ID, fw: "sim-control-1.0.0", ...base }),
    { qos: 0, retain: false },
  );
}, 30_000);

const touchLoop =
  touchEnabled && controlClient
    ? setInterval(() => {
        const control = controlClient;
        if (!control) return;
        const device = DEVICE_NAMES[Math.floor(Math.random() * DEVICE_NAMES.length)];
        if (!device) return;
        deviceStates[device] = deviceStates[device] === "ON" ? "OFF" : "ON";
        control.publish(
          topics.eventsTouch,
          JSON.stringify({
            device_id: CONTROL_DEVICE_ID,
            event: "touch",
            control: device,
            value: true,
            ts: new Date().toISOString(),
          }),
          { qos: 1, retain: false },
        );
        publishDeviceState(control, device);
        log(`touch toggled ${device} -> ${deviceStates[device]}`);
      }, 90_000)
    : null;

log(
  `simulator started (role=${role}, mode=${mode}, interval=${intervalMs}ms, touch=${touchEnabled})`,
);

// ------------------------------------------------------------- shutdown
let stopping = false;
const shutdown = (): void => {
  if (stopping) return;
  stopping = true;
  if (sensorLoop) clearInterval(sensorLoop);
  clearInterval(heartbeatLoop);
  if (touchLoop) clearInterval(touchLoop);
  const activeClients: Array<[MqttClient, string]> = [];
  if (sensorClient) activeClients.push([sensorClient, SENSOR_DEVICE_ID]);
  if (controlClient) activeClients.push([controlClient, CONTROL_DEVICE_ID]);
  for (const [client, id] of activeClients) {
    client.publish(
      topics.deviceStatus(id),
      JSON.stringify({ device_id: id, online: false, reason: "shutdown", ts: new Date().toISOString() }),
      { qos: 1, retain: true },
    );
    client.end(true);
  }
  log("simulator stopped");
  setTimeout(() => process.exit(0), 200);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
