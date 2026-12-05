import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError } from "../errors";
import {
  cancelEffect,
  getActiveEffect,
  getActiveEffects,
  getEffect,
  startBlinkEffect,
  startTimedAction,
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

const timedActionSchema = z.object({
  device: z.string().optional(),
  delay_ms: z.number().int(),
  initial_state: z.enum(["ON", "OFF"]).nullable().optional(),
  final_state: z.enum(["ON", "OFF"]),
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

  /** "Turn the light on now, off after 10 seconds" / "turn the fan off in 2 minutes". */
  app.post("/effects/timed", async (request, reply) => {
    const body = parseWith(timedActionSchema, request.body ?? {});
    const effect = await startTimedAction({
      target: body.device ?? "all_lights",
      delay_ms: body.delay_ms,
      initial_state: body.initial_state ?? null,
      final_state: body.final_state,
      source: body.source,
    });
    reply.code(202);
    return effect;
  });

  app.get("/effects/active", async () => ({ active: getActiveEffect(), all: getActiveEffects() }));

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
