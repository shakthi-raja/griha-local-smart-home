import type { FastifyReply, FastifyRequest } from "fastify";
import { SSE_HEADERS } from "@smarthome/shared";

/**
 * Shared SSE (Server-Sent Events) session helper.
 *
 * A hijacked Fastify response bypasses Fastify's own header writing, so this
 * copies the CORS headers @fastify/cors already put on the reply and then adds
 * the streaming headers. It also owns the boring-but-critical parts every
 * stream needs: keep-alive comments, disconnect detection, abort signalling and
 * idempotent close. See the shared streaming.ts and realtime.ts types for the event
 * contracts.
 */
export interface SseSession<E extends { type: string }> {
  /** Write one typed event frame. Best-effort: silently ignored once closed. */
  send: (event: E) => void;
  /** Write an SSE comment frame (ignored by clients, keeps proxies alive). */
  comment: (text?: string) => void;
  /** Stop the keep-alive timer and end the response. Idempotent. */
  close: () => void;
  /** Aborted when the client goes away; pass to model/DB work to cancel it. */
  readonly signal: AbortSignal;
  isDisconnected: () => boolean;
}

export interface OpenSseOptions {
  /** Comment keep-alive interval; defaults to 10 s. 0 disables it. */
  keepAliveMs?: number;
}

export function openSse<E extends { type: string }>(
  request: FastifyRequest,
  reply: FastifyReply,
  options: OpenSseOptions = {},
): SseSession<E> {
  const headers: Record<string, string> = { ...SSE_HEADERS };
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (name.startsWith("access-control-") || name === "vary") {
      headers[name] = Array.isArray(value) ? value.join(", ") : String(value);
    }
  }
  reply.hijack();
  reply.raw.writeHead(200, headers);
  // Flush immediately so the browser/proxy starts parsing events at once.
  reply.raw.flushHeaders();

  const controller = new AbortController();
  let disconnected = false;
  let closed = false;
  let keepAlive: NodeJS.Timeout | null = null;

  const markDisconnected = (): void => {
    if (reply.raw.writableEnded) return;
    disconnected = true;
    controller.abort();
  };

  // Node >= 16 emits `request.raw` "close" as soon as the POST body has been
  // consumed, so only a destroyed socket counts as the client leaving;
  // `reply.raw` "close" is the reliable disconnect signal for a stream.
  request.raw.on("aborted", markDisconnected);
  request.raw.on("close", () => {
    if (request.raw.socket?.destroyed !== false) markDisconnected();
  });
  reply.raw.on("close", markDisconnected);
  reply.raw.on("error", markDisconnected);

  const write = (frame: string): void => {
    if (closed || reply.raw.writableEnded || reply.raw.destroyed) return;
    reply.raw.write(frame);
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (keepAlive) clearInterval(keepAlive);
    keepAlive = null;
    if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
  };

  const intervalMs = options.keepAliveMs ?? 10_000;
  if (intervalMs > 0) {
    keepAlive = setInterval(() => {
      if (disconnected || closed) return;
      write(": keep-alive\n\n");
    }, intervalMs);
    keepAlive.unref?.();
  }

  return {
    send: (event) => write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
    comment: (text = "keep-alive") => write(`: ${text}\n\n`),
    close,
    signal: controller.signal,
    isDisconnected: () => disconnected,
  };
}
