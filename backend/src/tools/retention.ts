/**
 * Prune relational history rows older than RETENTION_DAYS.
 *
 * The backend also runs this automatically (retentionService: once shortly
 * after boot, then every RETENTION_SWEEP_INTERVAL_MS). This CLI is for manual
 * inspection/cleanup without waiting for a sweep.
 *
 *   pnpm exec tsx src/tools/retention.ts            # dry-run: counts only
 *   pnpm exec tsx src/tools/retention.ts --apply    # actually delete
 *
 * Never touches PENDING commands (the ack/timeout machinery still needs them).
 */
import { closeMysql } from "../db/mysql";
import { pruneOldData } from "../services/retentionService";

const apply = process.argv.includes("--apply");
const result = await pruneOldData({ dryRun: !apply });

console.log(`${apply ? "APPLIED" : "DRY-RUN"} retention (${result.retentionDays} days, cutoff ${result.cutoff})`);
console.log(`  rule_evaluations : ${result.counts.rule_evaluations}`);
console.log(`  device_actions   : ${result.counts.device_actions}`);
console.log(`  events           : ${result.counts.events}`);
console.log(`  total            : ${result.total}`);
if (!apply) console.log("\nNo rows were deleted (pass --apply to delete).");

await closeMysql();
