/**
 * Phase 8 resilience / integration test.
 *
 * Covers the failure modes that matter for a live demo, without restarting
 * the backend itself (that scenario is checked by hand: stop the API and restart it):
 *
 *   1. MQTT broker restart          -> backend reconnects, retained state intact
 *   2. ESP32 crash (LWT) + reconnect -> board marked offline/online correctly
 *   3. Missing command ack          -> action becomes TIMEOUT (not stuck PENDING)
 *   4. Concurrent commands          -> all execute, no lost/corrupted actions
 *   5. Command de-duplication       -> repeat command is a no-op
 *   6. LLM unavailable              -> deterministic fallback keeps working
 *
 * Run: make resilience-smoke   (needs the stack + backend running)
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mqtt from "mqtt";
import { createTopics, type DeviceName, type DeviceState } from "@smarthome/shared";
import { config } from "../config";

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, "../..");
const repoRoot = path.resolve(backendDir, "..");
const BASE = `http://127.0.0.1:${config.API_PORT}`;
const topics = createTopics(config.ROOM);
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
const info = (message: string): void => {
  console.log(`  \x1b[2m     ${message}\x1b[0m`);
};

interface ApiResult<T> {
  status: number;
  body: T;
}

async function api<T>(pathname: string, init?: RequestInit, timeoutMs = 20_000): Promise<ApiResult<T>> {
  const response = await fetch(`${BASE}${pathname}`, {
    ...init,
    headers: { ...(init?.body ? { "content-type": "application/json" } : {}), ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: response.status, body: body as T };
}

async function waitFor<T>(
  label: string,
  probe: () => Promise<T | null | undefined | false>,
  timeoutMs = 15_000,
  intervalMs = 500,
): Promise<T | null> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await probe();
      if (value) return value;
    } catch {
      /* retry */
    }
    await sleep(intervalMs);
  }
  info(`timed out waiting for: ${label}`);
  return null;
}

function docker(args: string[]): { ok: boolean; output: string } {
  const result = spawnSync("docker", args, { cwd: repoRoot, encoding: "utf8", timeout: 60_000 });
  return { ok: result.status === 0, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
}

interface SimulatorHandle {
  child: ChildProcess;
  killCrash: () => void;
  killGraceful: () => Promise<void>;
}

function startSimulator(): SimulatorHandle {
  const child = spawn(
    path.join(backendDir, "node_modules", ".bin", "tsx"),
    ["src/tools/simulator.ts"],
    {
      cwd: backendDir,
      env: { ...process.env, SIM_MODE: "idle", SIM_INTERVAL_MS: "1000" },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true, // own process group so SIGKILL cannot orphan the node child
    },
  );
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });

  const killGroup = (signal: NodeJS.Signals): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        /* already gone */
      }
    }
  };

  return {
    child,
    killCrash: () => killGroup("SIGKILL"),
    killGraceful: async () => {
      killGroup("SIGTERM");
      await sleep(600);
    },
  };
}

async function sensorClient(): Promise<mqtt.MqttClient> {
  const client = mqtt.connect(`mqtt://${config.MQTT_HOST}:${config.MQTT_PORT}`, {
    username: process.env.MQTT_SENSOR_USER ?? "esp32_sensor_01",
    password: process.env.MQTT_SENSOR_PASSWORD,
    clientId: `resilience-${Date.now()}`,
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("MQTT connect timeout")), 5000);
    client.once("connect", () => {
      clearTimeout(timer);
      resolve();
    });
    client.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  return client;
}

async function setCommand(device: string, state: DeviceState): Promise<ApiResult<{
  results: Array<{ device: string; deduped: boolean; status?: string; action_id?: number }>;
}>> {
  return api(`/api/devices/${device}/commands`, {
    method: "POST",
    body: JSON.stringify({ state }),
  });
}

async function latestAction(device: string): Promise<{
  action_id: number;
  execution_status: string;
} | null> {
  const result = await api<{ items: Array<{ action_id: number; execution_status: string }> }>(
    `/api/actions?device=${device}&limit=1`,
  );
  return result.body.items?.[0] ?? null;
}

async function deviceStates(): Promise<Record<string, { state: string; online: boolean }>> {
  const result = await api<{ items: Array<{ device: string; state: string; online: boolean }> }>("/api/devices");
  const map: Record<string, { state: string; online: boolean }> = {};
  for (const item of result.body.items ?? []) map[item.device] = { state: item.state, online: item.online };
  return map;
}

interface RuleSummary {
  rule_id: number;
  rule_name: string;
  is_active: boolean;
}

/**
 * Pause every active automation rule for the duration of the run.
 *
 * Without this, background rules can legitimately fire inside a measurement
 * window (the seeded "lights off when the room has been empty for 60s" rule is
 * the usual suspect) and make a state assertion look like a regression. The
 * resilience scenarios below own all device state changes; rules are restored
 * in cleanup.
 */
async function pauseActiveRules(): Promise<number[]> {
  const result = await api<{ items: RuleSummary[] }>("/api/automations");
  const paused: number[] = [];
  for (const rule of result.body.items ?? []) {
    if (!rule.is_active) continue;
    const updated = await api(`/api/automations/${rule.rule_id}`, {
      method: "PATCH",
      body: JSON.stringify({ is_active: false }),
    });
    if (updated.status === 200) paused.push(rule.rule_id);
    else bad(`could not pause rule #${rule.rule_id}: ${JSON.stringify(updated.body)}`);
  }
  return paused;
}

async function resumeRules(ruleIds: number[]): Promise<void> {
  for (const ruleId of ruleIds) {
    const updated = await api(`/api/automations/${ruleId}`, {
      method: "PATCH",
      body: JSON.stringify({ is_active: true }),
    });
    if (updated.status !== 200) bad(`could not restore rule #${ruleId}`);
  }
}

async function main(): Promise<void> {
  console.log(`\n=== Phase 8 resilience test (${BASE}) ===\n`);

  const health = await api<{ services: Record<string, { ok: boolean }> }>("/api/health");
  if (health.body.services?.mqtt?.ok && health.body.services?.mysql?.ok) ok("backend + MQTT connected at start");
  else bad(`backend not healthy at start: ${JSON.stringify(health.body)}`);

  let simulator: SimulatorHandle | null = null;
  let pausedRules: number[] = [];

  try {
    // Isolate the run from background automation: rules may legitimately fire
    // during a scenario and change device state mid-measurement.
    pausedRules = await pauseActiveRules();
    if (pausedRules.length > 0) ok(`paused ${pausedRules.length} automation rule(s) for test isolation`);

    // ------------------------------------------------------------------
    // 1. MQTT broker restart -> backend reconnects, retained state intact
    console.log("\n1) MQTT broker restart");
    simulator = startSimulator();
    const onlineBefore = await waitFor(
      "simulator online",
      async () => {
        const states = await deviceStates();
        return Object.keys(states).length === 4 && Object.values(states).every((item) => item.online)
          ? states
          : null;
      },
      15_000,
      500,
    );
    if (onlineBefore) ok("simulator online, 4 devices known");
    else bad(`devices before restart: ${JSON.stringify(await deviceStates())}`);
    // Let the retained boot-state publishes land before sampling the baseline.
    await sleep(1200);
    const before = await deviceStates();

    const restart = docker(["compose", "restart", "mosquitto"]);
    if (restart.ok) ok("mosquitto restarted");
    else bad(`mosquitto restart failed: ${restart.output.slice(-200)}`);

    const brokerHealthy = await waitFor(
      "mosquitto healthy",
      async () => docker(["inspect", "-f", "{{.State.Health.Status}}", "sh-mosquitto"]).output === "healthy",
      30_000,
      1000,
    );
    if (brokerHealthy) ok("broker healthy again");
    else bad("broker did not become healthy");

    const reconnected = await waitFor(
      "backend MQTT reconnect",
      async () => (await api<{ services: Record<string, { ok: boolean }> }>("/api/health")).body.services.mqtt?.ok,
      20_000,
      1000,
    );
    if (reconnected) ok("backend reconnected to the broker automatically");
    else bad("backend did not reconnect to MQTT");

    await sleep(2500);
    const afterRestart = await deviceStates();
    const sameStates = Object.entries(before).every(
      ([device, value]) => afterRestart[device]?.state === value.state,
    );
    if (sameStates) ok("retained device states survived the broker restart");
    else bad(`device states changed across broker restart: ${JSON.stringify(afterRestart)}`);

    // ------------------------------------------------------------------
    // 2. ESP32 crash (LWT) then reconnect
    console.log("\n2) ESP32 crash via LWT, then reconnect");
    simulator.killCrash();
    const offline = await waitFor(
      "boards marked offline by LWT",
      async () => {
        const states = await deviceStates();
        return Object.values(states).every((item) => item.online === false) ? states : null;
      },
      15_000,
      700,
    );
    if (offline) ok("LWT marked both boards/offline states after the crash");
    else bad("devices were not marked offline after the simulator crash");

    simulator = startSimulator();
    const backOnline = await waitFor(
      "devices online again",
      async () => {
        const states = await deviceStates();
        return Object.values(states).every((item) => item.online === true) ? states : null;
      },
      15_000,
      700,
    );
    if (backOnline) ok("simulator reconnected and devices are online again");
    else bad("devices did not come back online after reconnect");

    // ------------------------------------------------------------------
    // 3. Missing ack -> TIMEOUT
    console.log("\n3) Missing command ack becomes TIMEOUT");
    const targetState = (await deviceStates()).light2?.state === "ON" ? "OFF" : "ON";
    const timeoutAttempt = async (): Promise<boolean> => {
      const command = await setCommand("light2", targetState);
      if (command.status !== 200 || command.body.results?.[0]?.deduped) return false;
      simulator?.killCrash();
      const action = await waitFor(
        "action TIMEOUT",
        async () => {
          const latest = await latestAction("light2");
          return latest && latest.execution_status === "TIMEOUT" ? latest : null;
        },
        12_000,
        600,
      );
      return action !== null;
    };
    let timedOut = false;
    for (let attempt = 0; attempt < 2 && !timedOut; attempt += 1) {
      timedOut = await timeoutAttempt();
      if (!timedOut) {
        simulator = startSimulator();
        await sleep(2000);
      }
    }
    if (timedOut) ok("un-acked command became TIMEOUT (no stuck PENDING row)");
    else bad("command without ack never reached TIMEOUT");

    // ------------------------------------------------------------------
    // 4 + 5. Concurrent commands and de-duplication
    console.log("\n4) Concurrent commands + de-duplication");
    simulator = startSimulator();
    await sleep(2500);
    const devices: DeviceName[] = ["light1", "light2", "light3", "fan"];
    const starting = await deviceStates();
    const desired: Record<string, DeviceState> = {};
    for (const device of devices) {
      desired[device] = starting[device]?.state === "ON" ? "OFF" : "ON";
    }

    const concurrent = await Promise.all(
      devices.map((device) => setCommand(device, desired[device] as DeviceState)),
    );
    const accepted = concurrent.filter((result) => result.status === 200).length;
    if (accepted === devices.length) ok(`${devices.length} commands issued in parallel, all accepted`);
    else bad(`only ${accepted}/${devices.length} parallel commands accepted`);

    const allFinished = await waitFor(
      "all concurrent actions finished",
      async () => {
        const results = await Promise.all(devices.map((device) => latestAction(device)));
        return results.every((action) => action && (action.execution_status === "OK" || action.execution_status === "ERROR"))
          ? results
          : null;
      },
      15_000,
      600,
    );
    const okCount = allFinished
      ? allFinished.filter((action) => action?.execution_status === "OK").length
      : 0;
    if (okCount === devices.length) ok(`all ${devices.length} concurrent commands acknowledged OK`);
    else bad(`only ${okCount}/${devices.length} concurrent commands acknowledged OK`);

    const converged = await deviceStates();
    const statesMatch = devices.every((device) => converged[device]?.state === desired[device]);
    if (statesMatch) ok("device states converged to the requested values");
    else bad(`state mismatch after concurrent commands: ${JSON.stringify(converged)}`);

    // de-dup: a repeated command in the same state is a no-op
    const repeated = await setCommand("light1", desired.light1 as DeviceState);
    if (repeated.status === 200 && repeated.body.results?.[0]?.deduped) {
      ok("repeat command in the same state was de-duplicated (no MQTT spam)");
    } else {
      bad(`repeat command was not de-duplicated: ${JSON.stringify(repeated.body)}`);
    }

    // ------------------------------------------------------------------
    // 6. LLM unavailable -> deterministic fallback
    console.log("\n6) Local LLM unavailable -> deterministic fallback");
    const stopOllama = docker(["stop", "sh-ollama"]);
    if (stopOllama.ok) ok("Ollama container stopped for the failure test");
    else bad(`could not stop Ollama: ${stopOllama.output.slice(-200)}`);

    const fallbackIntent = await api<{ intent: string; source?: string; reply: string }>(
      "/api/assistant/intent",
      { method: "POST", body: JSON.stringify({ text: "turn on the fan" }) },
      30_000,
    );
    // Simple commands are answered by the deterministic fast path (or the
    // fallback parser) even when the LLM is down - both are valid here.
    if (
      fallbackIntent.status === 200 &&
      fallbackIntent.body.intent === "DEVICE_CONTROL" &&
      (fallbackIntent.body.source === "fallback" || fallbackIntent.body.source === "fast") &&
      fallbackIntent.body.reply.length > 0
    ) {
      ok(`fallback intent worked without the LLM (${fallbackIntent.body.source}) ("${fallbackIntent.body.reply}")`);
    } else {
      bad(`fallback intent failed: ${JSON.stringify(fallbackIntent.body)}`);
    }

    const actionAfterFallback = await waitFor(
      "fan action acknowledged",
      async () => {
        const latest = await latestAction("fan");
        return latest && latest.execution_status === "OK" ? latest : null;
      },
      10_000,
      500,
    );
    if (actionAfterFallback) ok("fallback-issued command still executed through MQTT end-to-end");
    else bad("fallback-issued command did not execute");

    const fallbackExplain = await api<{ answer: string; source: string }>(
      "/api/explain",
      { method: "POST", body: JSON.stringify({ question: "why did the fan turn on?" }) },
      30_000,
    );
    if (
      fallbackExplain.status === 200 &&
      fallbackExplain.body.source === "fallback" &&
      fallbackExplain.body.answer.length > 10
    ) {
      ok("explainability produced a grounded answer without the LLM");
    } else {
      bad(`fallback explain failed: ${JSON.stringify(fallbackExplain.body)}`);
    }
  } finally {
    // ------------------------------------------------------------- cleanup
    console.log("\ncleanup");
    if (simulator) await simulator.killGraceful();
    const startOllama = docker(["start", "sh-ollama"]);
    if (startOllama.ok) ok("Ollama container restarted");
    else bad(`could not restart Ollama: ${startOllama.output.slice(-200)}`);
    await api("/api/system/overrides", { method: "DELETE" });
    await api("/api/devices/all_lights/commands", { method: "POST", body: JSON.stringify({ state: "OFF" }) });
    await api("/api/devices/fan/commands", { method: "POST", body: JSON.stringify({ state: "OFF" }) });
    await resumeRules(pausedRules);
    if (pausedRules.length > 0) ok(`restored ${pausedRules.length} automation rule(s)`);
    const leftovers = spawnSync("pgrep", ["-f", "src/tools/simulator.ts"], { encoding: "utf8" });
    if ((leftovers.stdout ?? "").trim().length > 0) bad("simulator process left running after cleanup");
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log("Check the backend logs for details\n");
    process.exit(1);
  }
  console.log("Restart / reconnect / timeout / concurrency / LLM-outage behaviour verified.\n");
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error("Resilience test crashed:", err);
  process.exit(1);
});
