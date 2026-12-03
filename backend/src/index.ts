import { config } from "./config";
import { closeInflux } from "./db/influx";
import { closeMysql } from "./db/mysql";
import { prewarmLlm } from "./llm/ollama";
import { logger } from "./logger";
import { startMqttClient, stopMqttClient } from "./mqtt/client";
import { handleMqttMessage } from "./mqtt/ingest";
import { buildServer } from "./server";
import { sweepTimedOutActions } from "./services/actionService";
import { sweepStaleBoards } from "./services/boardService";
import { automationEngine } from "./services/automationEngine";
import { deviceStore } from "./services/deviceStore";
import { restoreScheduledEffects } from "./services/effectService";
import { startRetentionJob } from "./services/retentionService";

async function main(): Promise<void> {
  logger.info(
    { env: config.NODE_ENV, room: config.ROOM, api: `${config.API_HOST}:${config.API_PORT}` },
    "Starting smart-home API",
  );

  try {
    await deviceStore.init();
  } catch (err) {
    logger.error({ err }, "Could not load devices from MySQL");
    logger.error("Hint: make sure the stack is up and the schema applied: make up && make db-init");
    process.exit(1);
  }

  startMqttClient(handleMqttMessage);

  // Restart recovery: timed effects/blinks that were running when the previous
  // process stopped are completed, re-armed or safely undone. Waits briefly for
  // MQTT so an overdue final command is actually delivered; never fatal.
  try {
    await restoreScheduledEffects({ waitForMqttMs: 3000 });
  } catch (err) {
    logger.error({ err }, "Scheduled-effect restore failed");
  }

  automationEngine.start();

  const sweeper = setInterval(() => {
    void sweepTimedOutActions();
  }, config.ACTION_SWEEP_INTERVAL_MS);

  // Heartbeat watchdog: catches missed LWTs / silently wedged boards.
  const boardSweeper = setInterval(() => {
    void sweepStaleBoards(config.BOARD_STALE_SECONDS);
  }, config.BOARD_SWEEP_INTERVAL_MS);

  // Old history rows are pruned just after boot and then periodically.
  const retentionJob = startRetentionJob();

  const app = buildServer();
  try {
    await app.listen({ host: config.API_HOST, port: config.API_PORT });
  } catch (err) {
    logger.error({ err }, "Failed to start HTTP server");
    process.exit(1);
  }
  logger.info(`API ready: http://${config.API_HOST}:${config.API_PORT}/api/health`);

  // Load the local LLM into RAM in the background (first request is fast).
  void prewarmLlm();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutting down");
    clearInterval(sweeper);
    clearInterval(boardSweeper);
    retentionJob.stop();
    automationEngine.stop();
    try {
      await app.close();
    } catch {
      /* ignore */
    }
    await stopMqttClient();
    await closeInflux();
    await closeMysql();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

main().catch((err: unknown) => {
  logger.error({ err }, "Fatal startup error");
  process.exit(1);
});
