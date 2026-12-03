import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { SSE_HEADERS, type ExplainStreamEvent } from "@smarthome/shared";
import { AppError } from "../errors";
import { explainQuestion, explainQuestionStream } from "../llm/explainService";
import { parseWith } from "./util";

const explainBodySchema = z.object({
  question: z.string().min(1).max(500).optional(),
  action_id: z.number().int().positive().optional(),
});

interface SseSession {
  writeEvent: (event: ExplainStreamEvent) => void;
  signal: AbortSignal;
  isDisconnected: () => boolean;
  end: () => void;
}

/**
 * Take over the response with an SSE stream: 200 + streaming headers, headers
 * flushed immediately and an abort controller wired to client disconnects.
 * Once this returns Fastify no longer owns the reply (reply.hijack()).
 */
function openSseSession(request: FastifyRequest, reply: FastifyReply): SseSession {
  // A hijacked response bypasses Fastify's own header writing: carry over the
  // CORS headers @fastify/cors already set on the reply (origin: true), then
  // add the SSE contract headers. Without this the browser blocks the stream
  // cross-origin (dashboard on :3000 -> API on :8000).
  const headers: Record<string, string> = { ...SSE_HEADERS };
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (name.startsWith("access-control-") || name === "vary") {
      headers[name] = Array.isArray(value) ? value.join(", ") : String(value);
    }
  }
  reply.hijack();
  reply.raw.writeHead(200, headers);
  // Flush the headers now so the browser/proxy starts parsing events at once.
  reply.raw.flushHeaders();

  const writeEvent = (event: ExplainStreamEvent): void => {
    if (reply.raw.writableEnded || reply.raw.destroyed) return;
    reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  };

  const controller = new AbortController();
  let disconnected = false;
  const abort = (): void => {
    if (reply.raw.writableEnded) return;
    disconnected = true;
    controller.abort();
  };
  // `request.raw` emits "close" as soon as its POST body has been consumed
  // (Node >= 16), so on its own it does not mean the client went away - only
  // abort from it once the socket is actually gone. `reply.raw` "close" is the
  // reliable disconnect signal for a hijacked streaming response.
  request.raw.on("aborted", abort);
  request.raw.on("close", () => {
    if (request.raw.socket?.destroyed !== false) abort();
  });
  reply.raw.on("close", abort);

  return {
    writeEvent,
    signal: controller.signal,
    isDisconnected: () => disconnected,
    end: () => {
      if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
    },
  };
}

export async function explainRoutes(app: FastifyInstance): Promise<void> {
  /** Grounded explanation: facts come from MySQL + InfluxDB, never invented. */
  app.post("/explain", async (request) => {
    const body = parseWith(explainBodySchema, request.body ?? {});
    if (!body.question && body.action_id === undefined) {
      throw AppError.badRequest("Provide either a question or an action_id", "QUESTION_REQUIRED");
    }
    return explainQuestion({
      question: body.question ?? "Why did this happen?",
      actionId: body.action_id,
    });
  });

  /**
   * Progressive version of POST /explain: the grounded deterministic answer is
   * sent immediately, then the local model's phrasing is streamed token by
   * token and the authoritative answer arrives as a `final` event
   * (see @smarthome/shared streaming.ts). Client disconnects abort model generation.
   */
  app.post("/explain/stream", async (request, reply) => {
    const body = parseWith(explainBodySchema, request.body ?? {});
    if (!body.question && body.action_id === undefined) {
      throw AppError.badRequest("Provide either a question or an action_id", "QUESTION_REQUIRED");
    }

    // Validation failures above stay plain JSON 400s; anything after the stream
    // opens is reported as an `error` event so the SSE contract holds.
    const sse = openSseSession(request, reply);
    try {
      await explainQuestionStream(
        {
          question: body.question ?? "Why did this happen?",
          actionId: body.action_id,
          signal: sse.signal,
        },
        sse.writeEvent,
      );
    } catch (err) {
      request.log.error({ err }, "Streaming explanation failed");
      if (!sse.isDisconnected()) {
        sse.writeEvent({
          type: "error",
          message: "The explanation stream failed. Please try again or use the non-streaming endpoint.",
        });
      }
    } finally {
      sse.end();
    }
    return reply;
  });
}
