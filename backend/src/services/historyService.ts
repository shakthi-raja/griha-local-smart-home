import type {
  ActionDto,
  CommandSource,
  EventDto,
  EventType,
  ExecutionStatus,
  ListResponse,
} from "@smarthome/shared";
import { rows } from "../db/mysql";

interface ActionRow {
  action_id: number;
  command_id: string;
  device_key: string;
  command: string;
  previous_state: string | null;
  new_state: string;
  execution_status: ExecutionStatus;
  triggered_by: CommandSource;
  rule_id: number | null;
  rule_name: string | null;
  requested_at: Date;
  executed_at: Date | null;
  error_code: string | null;
  reason_context: unknown;
}

interface EventRow {
  event_id: number;
  occurred_at: Date;
  board_id: string | null;
  device_key: string | null;
  event_type: EventType;
  description: string;
  source: string;
  payload: unknown;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Turn the stored reason_context JSON into a human sentence for the UI. */
function reasonText(reasonContext: unknown): string | null {
  const parsed = parseJson(reasonContext);
  if (typeof parsed !== "object" || parsed === null) return null;
  const ctx = parsed as Record<string, unknown>;
  if (typeof ctx.explanation === "string") return ctx.explanation;
  if (typeof ctx.rule_name === "string") return `Triggered by rule "${ctx.rule_name}"`;
  if (typeof ctx.requested_via === "string") return `Requested via ${ctx.requested_via}`;
  if (typeof ctx.changed_via === "string") return `Changed via ${ctx.changed_via}`;
  if (typeof ctx.source === "string") return `Source: ${ctx.source}`;
  return null;
}

function mapAction(row: ActionRow): ActionDto {
  return {
    action_id: row.action_id,
    command_id: row.command_id,
    device: row.device_key,
    command: row.command,
    previous_state: row.previous_state,
    new_state: row.new_state,
    execution_status: row.execution_status,
    triggered_by: row.triggered_by,
    rule_id: row.rule_id,
    rule_name: row.rule_name,
    requested_at: row.requested_at.toISOString(),
    executed_at: row.executed_at?.toISOString() ?? null,
    error_code: row.error_code,
    reason: reasonText(row.reason_context),
  };
}

export function mapEvent(row: EventRow): EventDto {
  return {
    event_id: row.event_id,
    occurred_at: row.occurred_at.toISOString(),
    device_id: row.device_key ?? row.board_id,
    event_type: row.event_type,
    description: row.description,
    source: row.source,
    payload: parseJson(row.payload),
  };
}

const ACTION_SELECT = `
  SELECT a.action_id, a.command_id, a.device_key, a.command, a.previous_state,
         a.new_state, a.execution_status, a.triggered_by, a.rule_id, r.rule_name,
         a.requested_at, a.executed_at, a.error_code, a.reason_context
    FROM device_actions a
    LEFT JOIN automation_rules r ON r.rule_id = a.rule_id
`;

export interface ActionFilters {
  device?: string;
  status?: ExecutionStatus;
  source?: CommandSource;
  limit: number;
}

export async function fetchActions(filters: ActionFilters): Promise<ListResponse<ActionDto>> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filters.device) {
    where.push("a.device_key = ?");
    params.push(filters.device);
  }
  if (filters.status) {
    where.push("a.execution_status = ?");
    params.push(filters.status);
  }
  if (filters.source) {
    where.push("a.triggered_by = ?");
    params.push(filters.source);
  }
  const sql = `${ACTION_SELECT}
    ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY a.requested_at DESC
    LIMIT ?`;
  params.push(filters.limit);

  const result = await rows<ActionRow>(sql, params);
  const items = result.map(mapAction);
  return { items, count: items.length };
}

export async function fetchActionDetail(
  actionId: number,
): Promise<{ action: ActionDto; events: EventDto[] } | null> {
  const actionRows = await rows<ActionRow>(`${ACTION_SELECT} WHERE a.action_id = ? LIMIT 1`, [actionId]);
  const actionRow = actionRows[0];
  if (!actionRow) return null;
  const eventRows = await rows<EventRow>(
    `SELECT event_id, occurred_at, board_id, device_key, event_type, description, source, payload
       FROM events
      WHERE action_id = ?
      ORDER BY occurred_at ASC`,
    [actionId],
  );
  return { action: mapAction(actionRow), events: eventRows.map(mapEvent) };
}

export interface EventFilters {
  type?: EventType;
  device?: string;
  limit: number;
}

export async function fetchEvents(filters: EventFilters): Promise<ListResponse<EventDto>> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filters.type) {
    where.push("event_type = ?");
    params.push(filters.type);
  }
  if (filters.device) {
    where.push("(device_key = ? OR board_id = ?)");
    params.push(filters.device, filters.device);
  }
  const sql = `
    SELECT event_id, occurred_at, board_id, device_key, event_type, description, source, payload
      FROM events
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY occurred_at DESC
      LIMIT ?`;
  params.push(filters.limit);
  const result = await rows<EventRow>(sql, params);
  const items = result.map(mapEvent);
  return { items, count: items.length };
}
