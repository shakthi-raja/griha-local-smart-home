import type { FastifyInstance } from "fastify";
import { healthRoutes } from "./health";
import { sensorRoutes } from "./sensors";
import { deviceRoutes } from "./devices";
import { actionRoutes } from "./actions";
import { eventRoutes } from "./events";
import { automationRoutes } from "./automations";
import { statsRoutes } from "./stats";
import { systemRoutes } from "./system";
import { assistantRoutes } from "./assistant";
import { explainRoutes } from "./explain";
import { voiceRoutes } from "./voice";
import { effectRoutes } from "./effects";
import { metricsRoutes } from "./metrics";
import { streamRoutes } from "./stream";

/** All REST routes are mounted under /api by server.ts. */
export async function registerRoutes(app: FastifyInstance): Promise<void> {
  await app.register(healthRoutes);
  await app.register(sensorRoutes);
  await app.register(deviceRoutes);
  await app.register(actionRoutes);
  await app.register(eventRoutes);
  await app.register(automationRoutes);
  await app.register(statsRoutes);
  await app.register(systemRoutes);
  await app.register(assistantRoutes);
  await app.register(explainRoutes);
  await app.register(voiceRoutes);
  await app.register(effectRoutes);
  await app.register(metricsRoutes);
  await app.register(streamRoutes);
}
