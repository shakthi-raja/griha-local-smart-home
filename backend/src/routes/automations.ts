import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  isDeviceName,
  type AutomationRuleDto,
  type CreateRuleBody,
  type ListResponse,
} from "@smarthome/shared";
import { AppError } from "../errors";
import { automationEngine } from "../services/automationEngine";
import {
  createRule,
  deleteRule,
  getEvaluations,
  getRuleById,
  listRules,
  updateRule,
} from "../services/ruleService";
import { parseWith } from "./util";

const conditionSchema = z.object({
  sensor_type: z.enum(["temperature", "humidity", "brightness", "occupancy", "distance"]),
  operator: z.enum([">", ">=", "<", "<=", "=", "!="]),
  value: z.union([z.string(), z.number(), z.boolean()]).transform((value) => String(value)),
  duration_seconds: z.number().int().min(0).max(3600).optional(),
  logic: z.enum(["all", "any"]).optional(),
});

const createRuleSchema = z.object({
  rule_name: z.string().min(3).max(128),
  description: z.string().max(1000).optional(),
  action_device: z.string().optional(),
  action_group: z.string().optional(),
  action_state: z.enum(["ON", "OFF"]),
  priority: z.number().int().min(1).max(1000).optional(),
  conditions: z.array(conditionSchema).min(1).max(6),
});

const patchRuleSchema = z.object({
  rule_name: z.string().min(3).max(128).optional(),
  description: z.string().max(1000).nullable().optional(),
  is_active: z.boolean().optional(),
  priority: z.number().int().min(1).max(1000).optional(),
});

export async function automationRoutes(app: FastifyInstance): Promise<void> {
  app.get("/automations", async (): Promise<ListResponse<AutomationRuleDto>> => {
    const items = await listRules();
    return { items, count: items.length };
  });

  app.get("/automations/:id", async (request) => {
    const params = request.params as { id: string };
    const ruleId = Number.parseInt(params.id, 10);
    if (!Number.isFinite(ruleId)) throw AppError.badRequest(`Invalid rule id: ${params.id}`);
    const rule = await getRuleById(ruleId);
    if (!rule) throw AppError.notFound(`Unknown rule: ${ruleId}`);
    return rule;
  });

  app.post("/automations", async (request, reply) => {
    const body = parseWith(createRuleSchema, request.body);

    let actionDevice: CreateRuleBody["action_device"] = null;
    if (body.action_device !== undefined) {
      if (!isDeviceName(body.action_device)) {
        throw AppError.badRequest(
          `action_device must be one of light1, light2, light3, fan (got "${body.action_device}")`,
        );
      }
      actionDevice = body.action_device;
    }

    const payload: CreateRuleBody = {
      rule_name: body.rule_name,
      description: body.description,
      action_device: actionDevice,
      action_group: body.action_group ?? null,
      action_state: body.action_state,
      priority: body.priority,
      conditions: body.conditions,
    };

    const rule = await createRule(payload, { createdBy: 1 });
    await automationEngine.reload();
    reply.code(201);
    return rule;
  });

  app.patch("/automations/:id", async (request) => {
    const params = request.params as { id: string };
    const ruleId = Number.parseInt(params.id, 10);
    if (!Number.isFinite(ruleId)) throw AppError.badRequest(`Invalid rule id: ${params.id}`);
    const patch = parseWith(patchRuleSchema, request.body);

    const existing = await getRuleById(ruleId);
    if (!existing) throw AppError.notFound(`Unknown rule: ${ruleId}`);

    const updated = await updateRule(ruleId, patch);
    await automationEngine.reload();
    return updated;
  });

  app.delete("/automations/:id", async (request) => {
    const params = request.params as { id: string };
    const ruleId = Number.parseInt(params.id, 10);
    if (!Number.isFinite(ruleId)) throw AppError.badRequest(`Invalid rule id: ${params.id}`);
    await deleteRule(ruleId);
    await automationEngine.reload();
    return { deleted: true, rule_id: ruleId };
  });

  app.get("/automations/:id/evaluations", async (request) => {
    const params = request.params as { id: string };
    const query = request.query as Record<string, unknown>;
    const ruleId = Number.parseInt(params.id, 10);
    if (!Number.isFinite(ruleId)) throw AppError.badRequest(`Invalid rule id: ${params.id}`);
    const limitRaw = typeof query.limit === "string" ? Number.parseInt(query.limit, 10) : 50;
    const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, limitRaw)) : 50;
    const items = await getEvaluations(ruleId, limit);
    return { items, count: items.length };
  });
}
