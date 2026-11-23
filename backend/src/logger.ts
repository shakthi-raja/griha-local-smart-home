import pino from "pino";
import { config } from "./config";

/**
 * Standalone logger for modules outside the Fastify request lifecycle
 * (MQTT ingest, automation engine, background sweepers).
 */
export const logger = pino({
  level: config.LOG_LEVEL,
  base: undefined,
  timestamp: pino.stdTimeFunctions.isoTime,
  ...(config.NODE_ENV === "development"
    ? {
        transport: {
          target: "pino-pretty",
          options: { colorize: true, translateTime: "SYS:HH:MM:ss", ignore: "pid,hostname" },
        },
      }
    : {}),
});
