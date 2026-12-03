import type { EventDto, EventType } from "@smarthome/shared";
import { exec } from "../db/mysql";
import { logger } from "../logger";
import { publishRealtime } from "../realtime/bus";

export type EventSource = "device" | "backend" | "automation" | "llm" | "manual" | "schedule";

export interface LogEventInput {
  occurredAt?: Date;
  boardId?: string | null;
  deviceKey?: string | null;
  type: EventType;
  description: string;
  source: EventSource;
  payload?: unknown;
  actionId?: number | null;
}

/**
 * Append an event to the relational event log and push it to live dashboards.
 * Logging must never break message handling, so failures are swallowed with a
 * warning; the realtime push is best-effort on top of that.
 */
export async function logEvent(input: LogEventInput): Promise<number | null> {
  const occurredAt = input.occurredAt ?? new Date();
  try {
    const result = await exec(
      `INSERT INTO events
         (occurred_at, received_at, board_id, device_key, event_type, description, source, payload, action_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        occurredAt,
        new Date(),
        input.boardId ?? null,
        input.deviceKey ?? null,
        input.type,
        input.description.slice(0, 255),
        input.source,
        input.payload === undefined ? null : JSON.stringify(input.payload),
        input.actionId ?? null,
      ],
    );
    const eventId = result.insertId;
    try {
      // Same shape as GET /api/events (historyService.mapEvent): the client can
      // append the row straight into its timeline.
      const event: EventDto = {
        event_id: eventId,
        occurred_at: occurredAt.toISOString(),
        device_id: input.deviceKey ?? input.boardId ?? null,
        event_type: input.type,
        description: input.description.slice(0, 255),
        source: input.source,
        payload: input.payload ?? null,
      };
      publishRealtime({ type: "event", at: new Date().toISOString(), event });
    } catch (err) {
      logger.warn({ err, eventId }, "Could not publish realtime event frame");
    }
    return eventId;
  } catch (err) {
    logger.warn({ err, description: input.description }, "Failed to write event log row");
    return null;
  }
}
