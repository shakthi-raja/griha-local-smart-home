import type { FastifyInstance } from "fastify";
import { metricsSnapshot } from "../services/metricsService";

export async function metricsRoutes(app: FastifyInstance): Promise<void> {
  /** Local, privacy-safe AI/voice metrics (no external telemetry). */
  app.get("/metrics", async () => metricsSnapshot());
}
