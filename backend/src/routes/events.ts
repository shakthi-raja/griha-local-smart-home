import type { FastifyInstance } from "fastify";
import type { EventType } from "@smarthome/shared";
import { AppError } from "../errors";
import { fetchEvents } from "../services/historyService";
import { queryInt, queryString } from "./util";

const EVENT_TYPES: readonly EventType[] = [
  "motion",
  "touch",
  "gesture",
  "device_status",
  "automation",
  "command",
  "system",
  "ack",
  "sensor",
  "override",
];

export async function eventRoutes(app: FastifyInstance): Promise<void> {
  app.get("/events", async (request) => {
    const query = request.query as Record<string, unknown>;
    const typeRaw = queryString(query.type);
    if (typeRaw && !EVENT_TYPES.includes(typeRaw as EventType)) {
      throw AppError.badRequest(`Unknown event type "${typeRaw}"`);
    }
    return fetchEvents({
      type: typeRaw as EventType | undefined,
      device: queryString(query.device_id) ?? queryString(query.device),
      limit: queryInt(query.limit, 50, 1, 300),
    });
  });
}
