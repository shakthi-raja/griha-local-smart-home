import type { FastifyInstance } from "fastify";
import type { RealtimeEvent, RealtimeSnapshot } from "@smarthome/shared";
import { logger } from "../logger";
import { subscribeRealtime } from "../realtime/bus";
import { deviceStore } from "../services/deviceStore";
import { fetchActions, fetchEvents } from "../services/historyService";
import { sensorStore } from "../services/sensorStore";
import { openSse, type SseSession } from "./sse";

/** Snapshot sizes: enough for the dashboard's first paint, small enough to be cheap. */
const SNAPSHOT_ACTIONS = 10;
const SNAPSHOT_EVENTS = 12;

/**
 * Typed heartbeat cadence. In addition to this event the shared helper writes
 * `: keep-alive` comment frames every 10 s, which keep proxies from closing an
 * idle connection; the typed event is what lets the browser detect a dead
 * stream (a stalled connection still satisfies the proxy).
 */
const HEARTBEAT_MS = 30_000;

/** Drop a client whose socket backlog grows past this: it reconnects and resnapshots. */
const MAX_BUFFERED_BYTES = 512 * 1024;

/**
 * Bound on events buffered between opening the stream and finishing the
 * snapshot queries. The snapshot itself re-synchronises state, so dropping a
 * delta in that sub-second window is safe; growing without bound is not.
 */
const MAX_BUFFERED_EVENTS = 100;

/**
 * Build the one-shot snapshot a fresh dashboard renders before live deltas.
 * The in-memory device/sensor state is always available; history tables may be
 * down (degraded stack), in which case the snapshot still opens with empty
 * lists and the client falls back to slow REST polling.
 */
async function loadSnapshot(): Promise<RealtimeSnapshot> {
  const at = new Date().toISOString();
  const devices = deviceStore.list();
  const sensors = sensorStore.toDto();
  try {
    const [actions, events] = await Promise.all([
      fetchActions({ limit: SNAPSHOT_ACTIONS }),
      fetchEvents({ limit: SNAPSHOT_EVENTS }),
    ]);
    return { at, devices, sensors, actions: actions.items, events: events.items };
  } catch (err) {
    logger.warn({ err }, "Realtime snapshot history unavailable; sending partial snapshot");
    return { at, devices, sensors, actions: [], events: [] };
  }
}

/**
 * `GET /api/stream` - the live dashboard push channel.
 *
 * Opens an SSE session, sends one `snapshot` frame, then forwards every event
 * published on the in-process bus until the client goes away. The stream must
 * never throw into the connection: the snapshot/forwarding work is best-effort
 * and cleanup (unsubscribe + timers) is driven by the helper's abort signal.
 */
export async function streamRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Sessions currently open on this server instance. A hijacked SSE response is
   * a live socket: without ending them on shutdown, `app.close()` waits for
   * every long-lived dashboard connection to go away first, wedging API
   * restarts. `preClose` is the documented hook for exactly this (it runs
   * before the HTTP server's close() starts waiting), and Fastify runs it for
   * encapsulated plugins too.
   */
  const sessions = new Set<SseSession<RealtimeEvent>>();
  app.addHook("preClose", async () => {
    for (const session of sessions) session.close();
    sessions.clear();
  });

  app.get("/stream", async (request, reply) => {
    let sse: SseSession<RealtimeEvent>;
    try {
      sse = openSse<RealtimeEvent>(request, reply);
    } catch (err) {
      request.log.warn({ err }, "Could not open the realtime SSE stream");
      return;
    }
    sessions.add(sse);

    let stopped = false;
    let snapshotSent = false;
    let unsubscribe: (() => void) | null = null;
    let heartbeat: NodeJS.Timeout | null = null;
    const buffered: RealtimeEvent[] = [];

    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      sessions.delete(sse);
      sse.close();
    };

    const deliver = (event: RealtimeEvent): void => {
      if (stopped || sse.isDisconnected()) return;
      try {
        sse.send(event);
      } catch (err) {
        request.log.warn({ err, eventType: event.type }, "Realtime write failed; closing stream");
        stop();
        return;
      }
      // Slow consumer: the socket buffer is not draining. Dropping the
      // connection is kinder than growing the backend's memory without bound;
      // the dashboard reconnects (with backoff) and takes a fresh snapshot.
      if (reply.raw.writableLength > MAX_BUFFERED_BYTES) {
        request.log.warn(
          { bufferedBytes: reply.raw.writableLength },
          "Dropping slow realtime client",
        );
        stop();
      }
    };

    // The helper aborts this signal when the client disconnects, so cleanup
    // runs even if the connection drops before/during the snapshot queries.
    sse.signal.addEventListener("abort", stop, { once: true });

    // Subscribe before reading the snapshot so no delta published during the
    // (few ms) DB queries is lost; buffered deltas are replayed after it.
    if (stopped) return;
    unsubscribe = subscribeRealtime((event) => {
      if (stopped) return;
      if (snapshotSent) {
        deliver(event);
        return;
      }
      if (buffered.length < MAX_BUFFERED_EVENTS) buffered.push(event);
    });

    try {
      const snapshot = await loadSnapshot();
      if (stopped) return;
      deliver({ type: "snapshot", ...snapshot });
      snapshotSent = true;
      for (const event of buffered.splice(0)) deliver(event);
    } catch (err) {
      // Defensive: loadSnapshot is expected not to throw, but never leave a
      // half-open stream around if it somehow does.
      request.log.warn({ err }, "Realtime snapshot failed");
      stop();
      return;
    }

    if (stopped) return;
    heartbeat = setInterval(() => {
      deliver({ type: "heartbeat", at: new Date().toISOString() });
    }, HEARTBEAT_MS);
    heartbeat.unref?.();
  });
}
