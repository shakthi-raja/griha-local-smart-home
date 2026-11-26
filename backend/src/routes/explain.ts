import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError } from "../errors";
import { explainQuestion } from "../llm/explainService";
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
}
