import mqtt, { type MqttClient } from "mqtt";
import { createTopics } from "@smarthome/shared";
import { config } from "../config";
import { logger } from "../logger";

/**
 * `retained` is true when the broker replays a stored message on subscribe
 * (e.g. right after a backend restart). It describes the past, not a board
 * that is talking to us right now.
 */
export type MqttMessageHandler = (topic: string, raw: string, retained: boolean) => void;

const topics = createTopics(config.ROOM);

let client: MqttClient | null = null;
let connected = false;

export function startMqttClient(onMessage: MqttMessageHandler): void {
  const url = `mqtt://${config.MQTT_HOST}:${config.MQTT_PORT}`;
  client = mqtt.connect(url, {
    username: config.MQTT_BACKEND_USER,
    password: config.MQTT_BACKEND_PASSWORD,
    clientId: `smarthome-backend-${process.pid}`,
    clean: true,
    keepalive: 30,
    reconnectPeriod: 2000,
    connectTimeout: 5000,
  });

  client.on("connect", () => {
    connected = true;
    logger.info({ url }, "MQTT connected");
    client?.subscribe(topics.all, { qos: 1 }, (err) => {
      if (err) logger.error({ err }, "MQTT subscribe failed");
      else logger.info({ topic: topics.all }, "MQTT subscribed");
    });
  });
  client.on("reconnect", () => logger.debug("MQTT reconnecting..."));
  client.on("close", () => {
    if (connected) logger.warn("MQTT connection closed");
    connected = false;
  });
  client.on("offline", () => {
    connected = false;
    logger.warn("MQTT offline");
  });
  client.on("error", (err) => logger.error({ err }, "MQTT error"));
  client.on("message", (topic, payload, packet) => {
    try {
      onMessage(topic, payload.toString(), packet.retain === true);
    } catch (err) {
      logger.error({ err, topic }, "MQTT message handler threw");
    }
  });
}

export function isMqttConnected(): boolean {
  return connected;
}

/**
 * Publish a command. Deliberately refuses to queue while offline: a command
 * must not be delivered minutes later when the broker reconnects.
 */
export async function publishJson(topic: string, payload: unknown, qos: 0 | 1 = 1): Promise<void> {
  if (!client || !connected) throw new Error("MQTT_NOT_CONNECTED");
  await new Promise<void>((resolve, reject) => {
    client!.publish(topic, JSON.stringify(payload), { qos, retain: false }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

export function mqttHealth(): { ok: boolean; detail?: string } {
  return connected
    ? { ok: true, detail: `connected to ${config.MQTT_HOST}:${config.MQTT_PORT}` }
    : { ok: false, detail: "not connected" };
}

export async function stopMqttClient(): Promise<void> {
  connected = false;
  if (!client) return;
  try {
    await client.endAsync(true);
  } catch {
    /* ignore */
  }
  client = null;
}
