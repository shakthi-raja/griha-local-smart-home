import type { ActionDto, DeviceDto, EventDto, SensorLatestDto } from "./domain";

/**
 * Live dashboard push over Server-Sent Events (`GET /api/stream`).
 *
 * Served by GET /api/stream. The stream opens with a full snapshot so a fresh
 * page renders without extra REST calls, then emits small incremental events as
 * the backend changes state. Comment frames (`: keep-alive`) keep proxies from
 * closing an idle connection; a typed `heartbeat` event lets the client detect a
 * dead stream.
 */

export interface RealtimeSnapshot {
  at: string;
  devices: DeviceDto[];
  sensors: SensorLatestDto;
  actions: ActionDto[];
  events: EventDto[];
}

export type RealtimeEvent =
  | ({ type: "snapshot" } & RealtimeSnapshot)
  | { type: "device"; at: string; device: DeviceDto }
  | { type: "sensors"; at: string; sensors: SensorLatestDto }
  | { type: "action"; at: string; action: ActionDto }
  | { type: "event"; at: string; event: EventDto }
  | { type: "heartbeat"; at: string };

export type RealtimeEventType = RealtimeEvent["type"];
