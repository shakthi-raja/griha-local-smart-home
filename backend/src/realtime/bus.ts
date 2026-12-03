import type { RealtimeEvent } from "@smarthome/shared";
import { logger } from "../logger";

/** Receives every realtime event published on the in-process bus. */
export type RealtimeListener = (event: RealtimeEvent) => void;

/**
 * In-process publish/subscribe bus for live dashboard push (`GET /api/stream`,
 * see routes/stream.ts).
 *
 * There is no queue and no replay: an event reaches only the listeners that are
 * subscribed at that instant. Publishing is best-effort and never throws - a
 * broken listener (or a client whose connection just went away) must not break
 * the MQTT ingest or command pipeline that publishes the event.
 */
const listeners = new Set<RealtimeListener>();

/** Publish one event to every currently attached stream listener. Never throws. */
export function publishRealtime(event: RealtimeEvent): void {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch (err) {
      // Keep going: one bad subscriber must not affect the publisher or the
      // other subscribers.
      logger.warn({ err, eventType: event.type }, "Realtime subscriber failed");
    }
  }
}

/**
 * Attach a listener. Returns an idempotent unsubscribe function so consumers
 * can clean up on disconnect without leaking a dead stream into the bus.
 */
export function subscribeRealtime(listener: RealtimeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Number of attached subscribers (diagnostics and verification). */
export function realtimeSubscriberCount(): number {
  return listeners.size;
}
