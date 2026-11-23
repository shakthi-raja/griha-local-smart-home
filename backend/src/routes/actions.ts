import type { FastifyInstance } from "fastify";
import type { CommandSource, ExecutionStatus } from "@smarthome/shared";
import { AppError } from "../errors";
import { fetchActionDetail, fetchActions } from "../services/historyService";
import { queryInt, queryString } from "./util";

const STATUSES: readonly ExecutionStatus[] = ["PENDING", "OK", "ERROR", "TIMEOUT"];
const SOURCES: readonly CommandSource[] = ["manual", "automation", "llm", "schedule"];

export async function actionRoutes(app: FastifyInstance): Promise<void> {
  app.get("/actions", async (request) => {
    const query = request.query as Record<string, unknown>;
    const statusRaw = queryString(query.status);
    if (statusRaw && !STATUSES.includes(statusRaw as ExecutionStatus)) {
      throw AppError.badRequest(`Unknown status "${statusRaw}"`);
    }
    const sourceRaw = queryString(query.source);
    if (sourceRaw && !SOURCES.includes(sourceRaw as CommandSource)) {
      throw AppError.badRequest(`Unknown source "${sourceRaw}"`);
    }
    return fetchActions({
      device: queryString(query.device),
      status: statusRaw as ExecutionStatus | undefined,
      source: sourceRaw as CommandSource | undefined,
      limit: queryInt(query.limit, 30, 1, 200),
    });
  });

  app.get("/actions/:id", async (request) => {
    const params = request.params as { id: string };
    const actionId = Number.parseInt(params.id, 10);
    if (!Number.isFinite(actionId) || actionId <= 0) {
      throw AppError.badRequest(`Invalid action id: ${params.id}`);
    }
    const detail = await fetchActionDetail(actionId);
    if (!detail) throw AppError.notFound(`Unknown action: ${actionId}`);
    return detail;
  });
}
