import type { FastifyInstance } from "fastify";
import { VERSION, type HealthDto, type ServiceHealth } from "@smarthome/shared";
import { config } from "../config";
import { pingMysql } from "../db/mysql";
import { influxHealth } from "../db/influx";
import { llmHealth } from "../llm/ollama";
import { mqttHealth } from "../mqtt/client";
import { voiceHealth } from "../voice/voiceService";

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
    const [mysql, influxdb, llm] = await Promise.all([safe(pingMysql), influxHealth(), llmHealth()]);
    const mqtt = mqttHealth();
    const voice = voiceHealth();

    const services: HealthDto["services"] = {
      mysql,
      influxdb,
      mqtt,
      voice: {
        ok: voice.ok,
        detail: voice.ok ? "whisper.cpp STT + Piper TTS ready" : `${voice.stt.detail}; ${voice.tts.detail}`,
      },
    };
    if (config.LLM_ENABLED) {
      services.llm = { ok: llm.ok, detail: llm.detail };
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
