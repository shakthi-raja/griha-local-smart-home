/**
 * End-to-end smoke test for the Phase 3 backend.
 *
 * Prerequisites: Docker stack up + database initialised (make up && db-init),
 * backend running (make api). This tool starts its own idle ESP32 simulator,
 * exercises the HTTP API and the MQTT loop, then cleans up.
 *
 * Run:  make api-smoke
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mqtt from "mqtt";
import { createTopics } from "@smarthome/shared";
import { config } from "../config";

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, "../..");
const BASE = `http://127.0.0.1:${config.API_PORT}`;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
let failed = 0;
const ok = (message: string): void => {
  passed += 1;
  console.log(`  \x1b[32m[ OK ]\x1b[0m ${message}`);
};
const bad = (message: string): void => {
  failed += 1;
  console.log(`  \x1b[31m[FAIL]\x1b[0m ${message}`);
};

interface ApiResult<T> {
  status: number;
  body: T;
}

async function api<T>(pathname: string, init?: RequestInit): Promise<ApiResult<T>> {
  const response = await fetch(`${BASE}${pathname}`, {
    ...init,
    headers: { ...(init?.body ? { "content-type": "application/json" } : {}), ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(6000),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* leave as text */
  }
  return { status: response.status, body: body as T };
}

async function main(): Promise<void> {
  console.log(`\n=== Smart Home API smoke test (${BASE}) ===\n`);

  // -------------------------------------------------------------- 1. health
  const health = await api<{
    status: string;
    services: Record<string, { ok: boolean; detail?: string }>;
  }>("/api/health");
  const healthOk =
    health.status === 200 &&
    health.body.services.mysql?.ok === true &&
    health.body.services.influxdb?.ok === true &&
    health.body.services.mqtt?.ok === true;
  if (healthOk) ok("health: MySQL, InfluxDB and MQTT are all reachable");
  else bad(`health check failed: ${JSON.stringify(health.body)}`);

  // Start from a clean automation state: clear manual overrides from earlier runs.
  const reset = await api<{ cleared?: number }>("/api/system/overrides", { method: "DELETE" });
  if (reset.status === 200) ok(`manual overrides cleared at start (${reset.body.cleared ?? 0})`);
  else bad(`could not clear overrides: ${JSON.stringify(reset.body)}`);

  // -------------------------------------------- start an idle ESP32 simulator
  console.log("\n  starting idle ESP32 simulator (SIM_MODE=idle)...");
  const simulator = spawn(path.join(backendDir, "node_modules", ".bin", "tsx"), ["src/tools/simulator.ts"], {
    cwd: backendDir,
    env: { ...process.env, SIM_MODE: "idle", SIM_INTERVAL_MS: "1000" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let simulatorOutput = "";
  simulator.stdout?.on("data", (chunk: Buffer) => {
    simulatorOutput += chunk.toString();
  });
  simulator.stderr?.on("data", (chunk: Buffer) => {
    simulatorOutput += chunk.toString();
  });
  await sleep(3000);

  try {
    // ------------------------------------------------------------ 2. devices
    const devices = await api<{
      items: Array<{ device: string; state: string; online: boolean }>;
      count: number;
    }>("/api/devices");
    const deviceCount = devices.body.items?.length ?? 0;
    if (devices.status === 200 && deviceCount === 4) {
      ok(`devices: ${devices.body.items.map((item) => item.device).join(", ")}`);
    } else {
      bad(`devices endpoint: ${JSON.stringify(devices.body)}`);
    }

    // ------------------------------------------------------- 3. sensors latest
    const latest = await api<{ temperature: number | null; stale: boolean; updated_at: string | null }>(
      "/api/sensors/latest",
    );
    if (latest.status === 200 && typeof latest.body.temperature === "number" && !latest.body.stale) {
      ok(`sensors/latest: ${latest.body.temperature} °C, fresh (${latest.body.updated_at})`);
    } else {
      bad(`sensors/latest: ${JSON.stringify(latest.body)}`);
    }

    // -------------------------------------------- 4. manual command + ack loop
    const fan = devices.body.items?.find((item) => item.device === "fan");
    const fanTarget = fan?.state === "ON" ? "OFF" : "ON";
    const command = await api<{
      results: Array<{ device: string; deduped: boolean; action_id?: number; status?: string }>;
    }>("/api/devices/fan/commands", {
      method: "POST",
      body: JSON.stringify({ state: fanTarget }),
    });
    if (command.status === 200 && command.body.results?.length > 0 && !command.body.results[0]?.deduped) {
      ok(`command accepted: fan -> ${fanTarget} (action #${command.body.results[0]?.action_id})`);
    } else {
      bad(`command endpoint: ${JSON.stringify(command.body)}`);
    }

    let fanAck = false;
    for (let attempt = 0; attempt < 14; attempt += 1) {
      await sleep(500);
      const actions = await api<{ items: Array<{ device: string; execution_status: string }> }>(
        "/api/actions?device=fan&limit=1",
      );
      if (actions.body.items?.[0]?.execution_status === "OK") {
        fanAck = true;
        break;
      }
    }
    if (fanAck) ok("fan command acknowledged by simulator -> execution_status OK");
    else bad("fan command did not become OK within 7s (is the simulator able to ack?)");

    // ---------------------------------------- 5. automation end-to-end (rule #1)
    const topics = createTopics(config.ROOM);
    const sensorClient = mqtt.connect(`mqtt://${config.MQTT_HOST}:${config.MQTT_PORT}`, {
      username: process.env.MQTT_SENSOR_USER ?? "esp32_sensor_01",
      password: process.env.MQTT_SENSOR_PASSWORD,
      clientId: `api-smoke-${Date.now()}`,
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("MQTT connect timeout")), 4000);
      sensorClient.once("connect", () => {
        clearTimeout(timer);
        resolve();
      });
      sensorClient.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    const baselineActions = await api<{ items: Array<{ action_id: number }> }>("/api/actions?limit=1");
    const baselineActionId = baselineActions.body.items?.[0]?.action_id ?? 0;
    const baselineEvals = await api<{ items: Array<{ evaluation_id: number }> }>(
      "/api/automations/1/evaluations?limit=1",
    );
    const baselineEvalId = baselineEvals.body.items?.[0]?.evaluation_id ?? 0;

    sensorClient.publish(
      topics.sensorsState,
      JSON.stringify({
        device_id: "esp32_sensor_01",
        ts: new Date().toISOString(),
        temperature: 29.4,
        humidity: 61,
        brightness: 42,
        occupancy: true,
        distance_cm: 180,
      }),
      { qos: 1, retain: false },
    );

    let automationAction: { action_id: number; execution_status: string; rule_id: number | null } | null = null;
    for (let attempt = 0; attempt < 16; attempt += 1) {
      await sleep(500);
      const actions = await api<{
        items: Array<{ action_id: number; triggered_by: string; execution_status: string; rule_id: number | null }>;
      }>("/api/actions?limit=10");
      automationAction =
        actions.body.items?.find(
          (item) => item.triggered_by === "automation" && item.rule_id === 1 && item.action_id > baselineActionId,
        ) ?? null;
      if (automationAction) break;
    }
    if (automationAction) {
      ok(
        `automation rule #1 fired: action #${automationAction.action_id} (${automationAction.execution_status})`,
      );
    } else {
      bad('automation rule #1 did not fire on "motion + dim room" within 8s');
    }

    const evaluations = await api<{ items: Array<{ evaluation_id: number; outcome: string }> }>(
      "/api/automations/1/evaluations?limit=5",
    );
    const freshEvaluation = evaluations.body.items?.find((item) => item.evaluation_id > baselineEvalId);
    if (evaluations.status === 200 && freshEvaluation) {
      ok(`rule #1 decision recorded in rule_evaluations (outcome: ${freshEvaluation.outcome})`);
    } else {
      bad(`no fresh rule evaluation recorded: ${JSON.stringify(evaluations.body)}`);
    }

    // ------------------------------------------------------------- 6. history
    const history = await api<{ points: Array<{ time: string; value: number }> }>(
      "/api/sensors/history?sensor=temperature&range=15m&window=30s",
    );
    if (history.status === 200 && (history.body.points?.length ?? 0) > 0) {
      ok(`sensor history: ${history.body.points.length} temperature points in the last 15m`);
    } else {
      bad(`sensor history empty: ${JSON.stringify(history.body)}`);
    }

    const events = await api<{ items: Array<{ event_type: string }> }>("/api/events?limit=10");
    if (events.status === 200 && (events.body.items?.length ?? 0) > 0) {
      ok(`events: ${events.body.items.length} recent rows`);
    } else {
      bad(`events endpoint: ${JSON.stringify(events.body)}`);
    }

    const automations = await api<{ items: Array<{ rule_id: number; conditions: unknown[] }> }>(
      "/api/automations",
    );
    if (automations.status === 200 && (automations.body.items?.length ?? 0) >= 5) {
      ok(`automations: ${automations.body.items.length} rules with conditions`);
    } else {
      bad(`automations endpoint: ${JSON.stringify(automations.body)}`);
    }

    const activity = await api<{ items: Array<{ day: string; actions: number }> }>("/api/stats/activity?days=7");
    if (activity.status === 200 && (activity.body.items?.length ?? 0) > 0) {
      ok(`stats/activity: ${activity.body.items.length} day buckets`);
    } else {
      bad(`stats/activity: ${JSON.stringify(activity.body)}`);
    }

    const usage = await api<{ items: Array<{ device: string; total_on_seconds: number }> }>(
      "/api/stats/device-usage?days=7",
    );
    if (usage.status === 200 && (usage.body.items?.length ?? 0) > 0) {
      ok(`stats/device-usage: ${usage.body.items.map((item) => item.device).join(", ")}`);
    } else {
      bad(`stats/device-usage: ${JSON.stringify(usage.body)}`);
    }

    // ------------------------------- 6c. touch panel -> device command (TTP224)
    const touchBaseline = await api<{ items: Array<{ action_id: number }> }>(
      "/api/actions?device=light3&limit=1",
    );
    const touchBaselineId = touchBaseline.body.items?.[0]?.action_id ?? 0;
    sensorClient.publish(
      topics.eventsTouch,
      JSON.stringify({
        device_id: "esp32_sensor_01",
        event: "touch",
        control: "light3",
        value: true,
        ts: new Date().toISOString(),
      }),
      { qos: 1, retain: false },
    );
    let touchAction: { action_id: number; execution_status: string; triggered_by: string } | null = null;
    for (let attempt = 0; attempt < 14; attempt += 1) {
      await sleep(400);
      const actions = await api<{ items: Array<{ action_id: number; execution_status: string; triggered_by: string }> }>(
        "/api/actions?device=light3&limit=5",
      );
      touchAction =
        actions.body.items?.find(
          (item) =>
            item.action_id > touchBaselineId &&
            item.triggered_by === "manual" &&
            item.execution_status === "OK",
        ) ?? null;
      if (touchAction) break;
    }
    if (touchAction) {
      ok(`touch event turned into command #${touchAction.action_id} (manual) and was acked`);
    } else {
      bad("touch event was not translated into an acknowledged device command");
    }

    // -------------------------------------------------- cleanup (lights + fan off)
    await api("/api/devices/all_lights/commands", {
      method: "POST",
      body: JSON.stringify({ state: "OFF" }),
    });
    await api("/api/devices/fan/commands", {
      method: "POST",
      body: JSON.stringify({ state: "OFF" }),
    });
    await sleep(1200);
    const cleared = await api<{ cleared: number }>("/api/system/overrides", { method: "DELETE" });
    if (cleared.status === 200) ok(`cleanup: manual overrides cleared (${cleared.body.cleared ?? 0})`);
    else bad(`cleanup: could not clear overrides (${JSON.stringify(cleared.body)})`);

    sensorClient.end(true);
  } finally {
    simulator.kill("SIGTERM");
    await sleep(400);
    if (failed > 0 && simulatorOutput.trim().length > 0) {
      console.log("\n--- simulator output (tail) ---");
      console.log(simulatorOutput.split("\n").slice(-12).join("\n"));
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log("Check the API logs: the backend runs in another terminal.\n");
    process.exit(1);
  }
  console.log("Backend + MQTT + automation loop verified end-to-end.\n");
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
