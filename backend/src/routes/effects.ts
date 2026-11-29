import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError } from "../errors";
import {
  cancelEffect,
  getActiveEffect,
  getEffect,
  startBlinkEffect,
} from "../services/effectService";
import { parseWith } from "./util";

const blinkSchema = z.object({
  device: z.string().optional(),
  cycles: z.number().int().optional(),
  on_ms: z.number().int().optional(),
  off_ms: z.number().int().optional(),
  restore: z.boolean().optional(),
  source: z.enum(["llm", "manual"]).optional(),
});

export async function effectRoutes(app: FastifyInstance): Promise<void> {
  /** Start a bounded blink effect on one device or a group. */
  app.post("/effects/blink", async (request, reply) => {
    const body = parseWith(blinkSchema, request.body ?? {});
    const effect = await startBlinkEffect(body);
    reply.code(202);
    return effect;
  });

  app.get("/effects/active", async () => ({ active: getActiveEffect() }));

  app.get("/effects/:id", async (request) => {
    const params = request.params as { id: string };
    const effectId = Number.parseInt(params.id, 10);
    if (!Number.isFinite(effectId) || effectId <= 0) {
      throw AppError.badRequest(`Invalid effect id: ${params.id}`);
    }
    const effect = getEffect(effectId);
    if (!effect) throw AppError.notFound(`Unknown effect: ${effectId}`);
    return effect;
  });

  app.post("/effects/:id/cancel", async (request) => {
    const params = request.params as { id: string };
    const effectId = Number.parseInt(params.id, 10);
    if (!Number.isFinite(effectId) || effectId <= 0) {
      throw AppError.badRequest(`Invalid effect id: ${params.id}`);
    }
    return { effect_id: effectId, cancelled: cancelEffect(effectId) };
  });
}
