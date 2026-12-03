"use client";

import { useEffect, useRef, useState } from "react";
import type { ActionDto, DeviceDto, EventDto, RealtimeSnapshot, SensorLatestDto } from "@smarthome/shared";
import { openRealtimeStream } from "./api";
import type { RealtimeStreamStatus } from "./api";

/** Reconnect cadence: 1 s doubling up to 30 s. */
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

/** `paused` means the tab is hidden and the stream was closed on purpose. */
export type LiveStreamStatus = RealtimeStreamStatus | "paused";

export interface LiveStreamHandlers {
  /** Full state after (re)connect — overwrite local state, do not merge. */
  onSnapshot: (snapshot: RealtimeSnapshot) => void;
  onDevice?: (device: DeviceDto) => void;
  onSensors?: (sensors: SensorLatestDto) => void;
  onAction?: (action: ActionDto) => void;
  onEvent?: (event: EventDto) => void;
}

export interface UseLiveStreamOptions extends LiveStreamHandlers {
  /** Turn the connection off entirely (e.g. a view that does not need it). */
  enabled?: boolean;
}

export interface UseLiveStreamResult {
  /** Connection state for a small "live / polling" indicator. */
  status: LiveStreamStatus;
}

/**
 * Keeps exactly one dashboard stream (`GET /api/stream`) alive for the view.
 *
 * The server's `snapshot` re-synchronises state after every reconnect, so a
 * dropped connection is safe. Drops reconnect with exponential backoff
 * (1 s → 30 s); the stream is closed while the tab is hidden and re-opened
 * (with a fresh snapshot) when it becomes visible again.
 *
 * Handlers are read through a ref: passing new callback identities on a
 * re-render never tears the connection down or opens a second one. This hook
 * only touches `document` inside effects, so the first server and client
 * renders are identical (`connecting`).
 */
export function useLiveStream(options: UseLiveStreamOptions): UseLiveStreamResult {
  const { enabled = true } = options;
  const [status, setStatus] = useState<LiveStreamStatus>("connecting");
  const handlersRef = useRef<LiveStreamHandlers>(options);
  handlersRef.current = options;

  useEffect(() => {
    if (!enabled) return;
    // Client-only: `document` / `window` do not exist during SSR.
    if (typeof window === "undefined" || typeof document === "undefined") return;

    let disposed = false;
    /** Invalidates callbacks from a connection that has been replaced. */
    let generation = 0;
    let controller: AbortController | null = null;
    let retryTimer: number | null = null;
    let backoffMs = RECONNECT_MIN_MS;

    function clearRetry(): void {
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    }

    function scheduleReconnect(): void {
      if (disposed) return;
      if (document.visibilityState === "hidden") {
        setStatus("paused");
        return;
      }
      const wait = backoffMs;
      backoffMs = Math.min(backoffMs * 2, RECONNECT_MAX_MS);
      clearRetry();
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        connect();
      }, wait);
    }

    function connect(): void {
      if (disposed) return;
      clearRetry();
      generation += 1;
      const myGeneration = generation;
      if (controller) {
        controller.abort();
        controller = null;
      }
      const local = new AbortController();
      controller = local;
      setStatus("connecting");
      void openRealtimeStream({
        signal: local.signal,
        onStatus: (next) => {
          if (disposed || myGeneration !== generation) return;
          // A connection that actually reached "live" resets the backoff so a
          // long-lived drop does not wait the full 30 s to recover.
          if (next === "live") backoffMs = RECONNECT_MIN_MS;
          setStatus(next);
        },
        onEvent: (event) => {
          if (disposed || myGeneration !== generation) return;
          const handlers = handlersRef.current;
          switch (event.type) {
            case "snapshot":
              handlers.onSnapshot(event);
              break;
            case "device":
              handlers.onDevice?.(event.device);
              break;
            case "sensors":
              handlers.onSensors?.(event.sensors);
              break;
            case "action":
              handlers.onAction?.(event.action);
              break;
            case "event":
              handlers.onEvent?.(event.event);
              break;
            case "heartbeat":
              break; // Liveness only; a dead socket surfaces as a stream close.
          }
        },
      })
        .then(() => {
          if (disposed || myGeneration !== generation) return;
          controller = null;
          scheduleReconnect();
        })
        .catch(() => {
          // `openRealtimeStream` resolves instead of rejecting, but never leave
          // the connection silently dead if that ever changes.
          if (disposed || myGeneration !== generation) return;
          controller = null;
          scheduleReconnect();
        });
    }

    function handleVisibility(): void {
      if (disposed) return;
      if (document.visibilityState === "hidden") {
        clearRetry();
        generation += 1; // Ignore late callbacks from the connection being closed.
        if (controller) {
          controller.abort();
          controller = null;
        }
        setStatus("paused");
        return;
      }
      // Re-open immediately and take a fresh snapshot.
      backoffMs = RECONNECT_MIN_MS;
      connect();
    }

    if (document.visibilityState === "hidden") {
      setStatus("paused");
    } else {
      connect();
    }
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", handleVisibility);
      clearRetry();
      generation += 1;
      if (controller) {
        controller.abort();
        controller = null;
      }
    };
    // Only `enabled` is a dependency: handlers and callbacks are read through
    // `handlersRef`, so re-renders never reconnect or duplicate the stream.
  }, [enabled]);

  return { status };
}
