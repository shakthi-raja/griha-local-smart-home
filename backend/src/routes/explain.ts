import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ExplainStreamEvent } from "@smarthome/shared";
import { AppError } from "../errors";
import { explainQuestion, explainQuestionStream } from "../llm/explainService";
import { openSse } from "./sse";
import { parseWith } from "./util";

const explainBodySchema = z.object({
  question: z.string().min(1).max(500).optional(),
  action_id: z.number().int().positive().optional(),
});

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
   * (see @smarthome/shared streaming.ts). Client disconnects abort model generation; the shared
   * SSE helper owns headers/CORS, keep-alive comments and disconnect detection.
   */
  app.post("/explain/stream", async (request, reply) => {
    const body = parseWith(explainBodySchema, request.body ?? {});
    if (!body.question && body.action_id === undefined) {
      throw AppError.badRequest("Provide either a question or an action_id", "QUESTION_REQUIRED");
    }

    // Validation failures above stay plain JSON 400s; anything after the stream
    // opens is reported as an `error` event so the SSE contract holds.
    const sse = openSse<ExplainStreamEvent>(request, reply);
    try {
      await explainQuestionStream(
        {
          question: body.question ?? "Why did this happen?",
          actionId: body.action_id,
          signal: sse.signal,
        },
        (event) => {
          if (!sse.isDisconnected()) sse.send(event);
        },
      );
    } catch (err) {
      request.log.error({ err }, "Streaming explanation failed");
      if (!sse.isDisconnected()) {
        sse.send({
          type: "error",
          message: "The explanation stream failed. Please try again or use the non-streaming endpoint.",
        });
      }
    } finally {
      sse.close();
    }
    return reply;
  });
}
