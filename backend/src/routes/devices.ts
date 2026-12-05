import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  isDeviceName,
  type CommandResponseDto,
  type ListResponse,
  type DeviceDto,
} from "@smarthome/shared";
import { AppError } from "../errors";
import { resolveTargets, sendCommand } from "../services/actionService";
import { deviceStore } from "../services/deviceStore";
import { parseWith, queryInt } from "./util";

const commandBodySchema = z.object({
  state: z.enum(["ON", "OFF"]),
  source: z.enum(["manual", "llm", "schedule"]).optional(),
});

export async function deviceRoutes(app: FastifyInstance): Promise<void> {
  app.get("/devices", async (): Promise<ListResponse<DeviceDto>> => {
    const items = deviceStore.list();
    return { items, count: items.length };
  });

  app.get("/devices/:device", async (request) => {
    const params = request.params as { device: string };
    const device = params.device;
    if (isDeviceName(device)) {
      const entry = deviceStore.get(device);
      if (!entry) throw AppError.notFound(`Unknown device: ${device}`);
      return deviceStore.list().find((item) => item.device === device);
    }
    // Allow reading a group (e.g. all_lights) as its member list.
    const members = await resolveTargets(device);
    return {
      group: device,
      items: deviceStore.list().filter((item) => members.includes(item.device)),
    };
  });

  app.post("/devices/:device/commands", async (request): Promise<CommandResponseDto> => {
    const params = request.params as { device: string };
    const body = parseWith(commandBodySchema, request.body);
    const target = params.device;

    if (!isDeviceName(target)) {
      // must be a known group; resolveTargets throws when unknown
      await resolveTargets(target);
    }

    const { outcomes } = await sendCommand({
      target,
      state: body.state,
      source: body.source ?? "manual",
    });

    return {
      results: outcomes.map((outcome) => ({
        device: outcome.device,
        deduped: outcome.deduped,
        action_id: outcome.action_id,
        command_id: outcome.command_id,
        state: outcome.state,
        status: outcome.status,
        error_code: outcome.error_code ?? null,
      })),
    };
  });

  // GET /devices/:device/actions?limit=20 — convenience history endpoint
  app.get("/devices/:device/actions", async (request) => {
    const params = request.params as { device: string };
    if (!isDeviceName(params.device)) {
      throw AppError.badRequest(`Unknown device: ${params.device}`);
    }
    const limit = queryInt((request.query as Record<string, unknown>).limit, 20, 1, 100);
    // re-use the actions route query via dynamic import to keep this file small
    const { fetchActions } = await import("../services/historyService");
    return fetchActions({ device: params.device, limit });
  });
}
