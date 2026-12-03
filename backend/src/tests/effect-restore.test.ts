/**
 * Unit tests for the pure restart-restore planner in `services/effectService`.
 *
 * These exercise only `planRestore(row, now)`: no database, no MQTT, no
 * network. The planner decides what to do with every `scheduled_effects` row
 * that was still 'running' when the backend stopped:
 *   - blink                             -> restore saved states and fail the row
 *   - delayed/auto_off due (<= now)     -> apply final_state immediately
 *   - delayed/auto_off still in future  -> wait the remaining delay
 *
 * Run from `backend/`:  pnpm test:unit
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

// effectService pulls in the normal backend module graph (config + a lazy MySQL
// pool). Fill in only the secrets the config schema requires so the suite also
// runs without a local .env (e.g. CI); dotenv never overrides existing values.
process.env.MQTT_BACKEND_PASSWORD ??= "unit-test-password";
process.env.MYSQL_PASSWORD ??= "unit-test-password";
process.env.INFLUX_TOKEN ??= "unit-test-token";

const { planRestore } = await import("../services/effectService");

const NOW = new Date("2026-01-01T12:00:00.000Z");

describe("planRestore for delayed / auto_off rows", () => {
  it("completes an overdue delayed action immediately", () => {
    assert.deepEqual(
      planRestore({ mode: "delayed", finishes_at: new Date("2026-01-01T11:59:00.000Z") }, NOW),
      { kind: "complete-now" },
    );
  });

  it("completes an overdue auto_off action immediately", () => {
    assert.deepEqual(
      planRestore({ mode: "auto_off", finishes_at: new Date("2026-01-01T11:00:00.000Z") }, NOW),
      { kind: "complete-now" },
    );
  });

  it("treats a finishing instant exactly at `now` as due (<= now)", () => {
    assert.deepEqual(
      planRestore({ mode: "auto_off", finishes_at: new Date("2026-01-01T12:00:00.000Z") }, NOW),
      { kind: "complete-now" },
    );
  });

  it("re-arms a future delayed action with the remaining delay in ms", () => {
    assert.deepEqual(
      planRestore({ mode: "delayed", finishes_at: new Date("2026-01-01T12:00:05.000Z") }, NOW),
      { kind: "rearm", delay_ms: 5000 },
    );
  });

  it("re-arms a future auto_off action with the remaining delay in ms", () => {
    assert.deepEqual(
      planRestore({ mode: "auto_off", finishes_at: new Date("2026-01-01T12:01:30.500Z") }, NOW),
      { kind: "rearm", delay_ms: 90_500 },
    );
  });

  it("accepts ISO datetime strings as well as Date objects", () => {
    assert.deepEqual(
      planRestore({ mode: "auto_off", finishes_at: "2026-01-01T12:00:10.000Z" }, NOW),
      { kind: "rearm", delay_ms: 10_000 },
    );
  });

  it("completes a timed row whose finishes_at is NULL (cannot be scheduled)", () => {
    assert.deepEqual(planRestore({ mode: "delayed", finishes_at: null }, NOW), { kind: "complete-now" });
    assert.deepEqual(planRestore({ mode: "auto_off", finishes_at: null }, NOW), { kind: "complete-now" });
  });
});

describe("planRestore for blink rows", () => {
  it("restores and fails an interrupted blink regardless of finishes_at", () => {
    assert.deepEqual(
      planRestore({ mode: "blink", finishes_at: new Date("2026-01-01T11:59:00.000Z") }, NOW),
      { kind: "restore-and-fail" },
    );
    assert.deepEqual(
      planRestore({ mode: "blink", finishes_at: new Date("2026-01-01T12:05:00.000Z") }, NOW),
      { kind: "restore-and-fail" },
    );
    assert.deepEqual(planRestore({ mode: "blink", finishes_at: null }, NOW), { kind: "restore-and-fail" });
  });
});
