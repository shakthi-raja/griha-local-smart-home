import { config } from "../config";
import { exec, rows } from "../db/mysql";
import { logger } from "../logger";

/**
 * Data retention for the relational history tables.
 *
 * MySQL holds the explainability trail (rule_evaluations, device_actions) and
 * the event log (events). All three grow forever in a busy deployment, so a
 * background sweep deletes rows older than RETENTION_DAYS (default 90 days).
 * InfluxDB is handled separately by scripts/influx-retention.sh (bucket TTL).
 *
 * Safety rules:
 *  - FK-safe order: children first (rule_evaluations -> device_actions ->
 *    events). Incoming references are ON DELETE SET NULL / CASCADE, so no
 *    delete here can violate a foreign key.
 *  - commands that are still PENDING are never deleted: the ack/timeout
 *    machinery may still need them.
 *  - `dryRun` returns the same predicates as counts, without deleting.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Wait a little after boot before the first sweep (let startup traffic settle). */
const STARTUP_SWEEP_DELAY_MS = 10_000;

export interface RetentionCounts {
  rule_evaluations: number;
  device_actions: number;
  events: number;
}

export interface PruneResult {
  dryRun: boolean;
  retentionDays: number;
  /** ISO timestamp of the cutoff: rows strictly older than this are pruned. */
  cutoff: string;
  counts: RetentionCounts;
  total: number;
}

function retentionCutoff(retentionDays: number = config.RETENTION_DAYS): Date {
  return new Date(Date.now() - retentionDays * DAY_MS);
}

async function countCutoffRows(
  table: "rule_evaluations" | "device_actions" | "events",
  predicate: string,
  cutoff: Date,
): Promise<number> {
  const result = await rows<{ count: number }>(
    `SELECT COUNT(*) AS count FROM ${table} WHERE ${predicate}`,
    [cutoff],
  );
  return Number(result[0]?.count ?? 0);
}

/**
 * Delete (or, with dryRun, only count) history rows older than the cutoff.
 * Never throws for empty tables; DB errors are propagated so the caller/sweeper
 * can log them and retry on the next interval.
 */
export async function pruneOldData(options: { dryRun?: boolean } = {}): Promise<PruneResult> {
  const dryRun = options.dryRun === true;
  const retentionDays = config.RETENTION_DAYS;
  const cutoff = retentionCutoff(retentionDays);

  // Same predicates for the dry run and the real DELETE.
  // FK-safe deletion order, and PENDING commands are always kept.
  const evaluationPredicate = "evaluated_at < ?";
  const actionPredicate = "requested_at < ? AND execution_status <> 'PENDING'";
  const eventPredicate = "occurred_at < ?";

  let counts: RetentionCounts;
  if (dryRun) {
    const [ruleEvaluations, deviceActions, events] = await Promise.all([
      countCutoffRows("rule_evaluations", evaluationPredicate, cutoff),
      countCutoffRows("device_actions", actionPredicate, cutoff),
      countCutoffRows("events", eventPredicate, cutoff),
    ]);
    counts = { rule_evaluations: ruleEvaluations, device_actions: deviceActions, events };
  } else {
    // Order matters for FK safety: delete the evaluation trail first, then the
    // commands it points at, then the event log that references both.
    const evaluations = await exec(`DELETE FROM rule_evaluations WHERE ${evaluationPredicate}`, [cutoff]);
    const actions = await exec(`DELETE FROM device_actions WHERE ${actionPredicate}`, [cutoff]);
    const events = await exec(`DELETE FROM events WHERE ${eventPredicate}`, [cutoff]);
    counts = {
      rule_evaluations: evaluations.affectedRows,
      device_actions: actions.affectedRows,
      events: events.affectedRows,
    };
  }

  const total = counts.rule_evaluations + counts.device_actions + counts.events;
  const context = {
    dryRun,
    retentionDays,
    cutoff: cutoff.toISOString(),
    counts,
    total,
  };
  if (dryRun) {
    logger.info(context, "Data retention dry-run: old rows that would be deleted");
  } else {
    logger.info(context, "Data retention sweep deleted old rows");
  }

  return { dryRun, retentionDays, cutoff: cutoff.toISOString(), counts, total };
}

export interface RetentionJob {
  stop(): void;
}

/**
 * Start the periodic retention sweep: one run shortly after boot (10 s) and
 * then every RETENTION_SWEEP_INTERVAL_MS. The returned handle must be stopped
 * during shutdown.
 */
export function startRetentionJob(): RetentionJob {
  let stopped = false;
  const sweep = async (): Promise<void> => {
    if (stopped) return;
    try {
      await pruneOldData();
    } catch (err) {
      logger.error({ err }, "Data retention sweep failed - will retry next interval");
    }
  };

  const startupTimer = setTimeout(() => {
    void sweep();
  }, STARTUP_SWEEP_DELAY_MS);
  const interval = setInterval(() => {
    void sweep();
  }, config.RETENTION_SWEEP_INTERVAL_MS);

  logger.info(
    {
      retentionDays: config.RETENTION_DAYS,
      sweepIntervalMs: config.RETENTION_SWEEP_INTERVAL_MS,
      startupDelayMs: STARTUP_SWEEP_DELAY_MS,
    },
    "Data retention job started",
  );

  return {
    stop(): void {
      if (stopped) return;
      stopped = true;
      clearTimeout(startupTimer);
      clearInterval(interval);
      logger.info("Data retention job stopped");
    },
  };
}
