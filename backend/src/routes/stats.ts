import type { FastifyInstance } from "fastify";
import { rows } from "../db/mysql";
import { queryInt } from "./util";

export async function statsRoutes(app: FastifyInstance): Promise<void> {
  /** Daily action + automation-trigger counts for the analytics screen. */
  app.get("/stats/activity", async (request) => {
    const days = queryInt((request.query as Record<string, unknown>).days, 7, 1, 30);
    const result = await rows<{
      day: string;
      actions: number | string;
      triggers: number | string;
      successful: number | string;
      failed: number | string;
    }>(
      `SELECT DATE_FORMAT(requested_at, '%Y-%m-%d') AS day,
              COUNT(*) AS actions,
              SUM(triggered_by = 'automation') AS triggers,
              SUM(execution_status = 'OK') AS successful,
              SUM(execution_status IN ('ERROR', 'TIMEOUT')) AS failed
         FROM device_actions
        WHERE requested_at >= CURDATE() - INTERVAL ? DAY
        GROUP BY DATE_FORMAT(requested_at, '%Y-%m-%d')
        ORDER BY day ASC`,
      [days],
    );
    const items = result.map((row) => ({
      day: row.day,
      actions: Number(row.actions),
      triggers: Number(row.triggers),
      successful: Number(row.successful),
      failed: Number(row.failed),
    }));
    return { items, count: items.length };
  });

  /**
   * Per-device usage incl. total ON time. Uses a CTE + window functions
   * (LEAD) to pair each ON transition with the next transition.
   */
  app.get("/stats/device-usage", async (request) => {
    const days = queryInt((request.query as Record<string, unknown>).days, 7, 1, 30);
    const result = await rows<{
      device: string;
      on_count: number | string;
      off_count: number | string;
      total_commands: number | string;
      total_on_seconds: number | string;
    }>(
      `WITH transitions AS (
         SELECT device_key, requested_at, new_state,
                LEAD(requested_at) OVER (PARTITION BY device_key ORDER BY requested_at) AS next_at
           FROM device_actions
          WHERE execution_status = 'OK'
            AND requested_at >= CURDATE() - INTERVAL ? DAY
       )
       SELECT device_key AS device,
              SUM(new_state = 'ON') AS on_count,
              SUM(new_state = 'OFF') AS off_count,
              COUNT(*) AS total_commands,
              COALESCE(SUM(CASE WHEN new_state = 'ON'
                                THEN TIMESTAMPDIFF(SECOND, requested_at, COALESCE(next_at, NOW(3)))
                                ELSE 0 END), 0) AS total_on_seconds
         FROM transitions
        GROUP BY device_key
        ORDER BY total_commands DESC`,
      [days],
    );
    const items = result.map((row) => ({
      device: row.device,
      on_count: Number(row.on_count),
      off_count: Number(row.off_count),
      total_commands: Number(row.total_commands),
      total_on_seconds: Number(row.total_on_seconds),
    }));
    return { items, count: items.length };
  });

  /** Rule effectiveness view (aggregates + LEFT JOIN). */
  app.get("/stats/rules", async () => {
    const items = await rows(
      `SELECT rule_id, rule_name, source, is_active, evaluation_count, matched_count,
              executed_count, deduped_count, execution_rate_pct, last_evaluated_at
         FROM v_rule_effectiveness
        ORDER BY matched_count DESC, rule_id ASC`,
    );
    return { items, count: items.length };
  });
}
