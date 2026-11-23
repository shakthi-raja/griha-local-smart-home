import type { FastifyInstance } from "fastify";
import type { SensorHistoryDto } from "@smarthome/shared";
import {
  defaultWindow,
  isHistoryRange,
  isSensorName,
  isValidWindow,
  querySensorHistory,
  rangeStart,
  sensorUnit,
} from "../db/influx";
import { AppError } from "../errors";
import { sensorStore } from "../services/sensorStore";
import { queryString } from "./util";

export async function sensorRoutes(app: FastifyInstance): Promise<void> {
  app.get("/sensors/latest", async () => sensorStore.toDto());

  app.get("/sensors/history", async (request): Promise<SensorHistoryDto> => {
    const query = request.query as Record<string, unknown>;

    const sensorRaw = queryString(query.sensor) ?? "temperature";
    if (!isSensorName(sensorRaw)) {
      throw AppError.badRequest(
        `Unknown sensor "${sensorRaw}" (expected temperature, humidity, brightness, occupancy or distance)`,
      );
    }

    const rangeRaw = queryString(query.range) ?? "1h";
    if (!isHistoryRange(rangeRaw)) {
      throw AppError.badRequest(`Unknown range "${rangeRaw}" (expected 15m, 1h, 6h, 24h or 7d)`);
    }

    const windowRaw = queryString(query.window) ?? defaultWindow(rangeRaw);
    if (!isValidWindow(windowRaw)) {
      throw AppError.badRequest(
        `Invalid window "${windowRaw}" (expected e.g. 30s, 1m, 5m, 1h)`,
      );
    }

    const points = await querySensorHistory(sensorRaw, rangeRaw, windowRaw);
    return {
      sensor: sensorRaw,
      unit: sensorUnit(sensorRaw),
      from: rangeStart(rangeRaw).toISOString(),
      to: new Date().toISOString(),
      points,
    };
  });
}
