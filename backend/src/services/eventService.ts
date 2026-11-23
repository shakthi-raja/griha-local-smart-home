import { exec } from "../db/mysql";
import { logger } from "../logger";
import type { EventType } from "@smarthome/shared";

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
 * Append an event to the relational event log. Logging must never break
 * message handling, so failures are swallowed with a warning.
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
    return result.insertId;
  } catch (err) {
    logger.warn({ err, description: input.description }, "Failed to write event log row");
    return null;
  }
}
