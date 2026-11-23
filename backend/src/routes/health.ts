import type { FastifyInstance } from "fastify";
import { VERSION, type HealthDto, type ServiceHealth } from "@smarthome/shared";
import { config } from "../config";
import { pingMysql } from "../db/mysql";
import { influxHealth } from "../db/influx";
import { mqttHealth } from "../mqtt/client";

const startedAt = Date.now();

async function safe(fn: () => Promise<void>): Promise<ServiceHealth> {
  try {
    await fn();
    return { ok: true };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get("/health", async (): Promise<HealthDto> => {
    const [mysql, influxdb] = await Promise.all([safe(pingMysql), influxHealth()]);
    const mqtt = mqttHealth();

    const services: HealthDto["services"] = { mysql, influxdb, mqtt };
    if (config.LLM_ENABLED) {
      services.llm = { ok: false, detail: "local LLM is enabled but health is checked by the assistant route" };
    }

    const required = [mysql.ok, influxdb.ok, mqtt.ok];
    return {
      status: required.every(Boolean) ? "ok" : "degraded",
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      services,
      version: VERSION,
    };
  });
}
