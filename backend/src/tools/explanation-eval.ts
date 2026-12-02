/**
 * Explanation-grounding evaluation.
 *
 * The explainability endpoint is the part of the AI layer a user is most likely
 * to trust, so this tool checks that explanations are anchored to real recorded
 * facts instead of plausible-sounding text:
 *
 *   - evidence returned by the API matches the action that was requested
 *   - automation explanations cite the correct rule and rule id
 *   - manual / assistant / scheduled explanations do NOT invent an automation
 *   - the sensor snapshot recorded with the decision is surfaced (and stale
 *     sensors such as the removed distance sensor never are)
 *   - unknown actions are refused honestly instead of fabricated
 *   - the no-context refusal path stays under a latency budget
 *
 * It creates its own action history through the public API + an idle control
 * board simulator, pauses automation rules for isolation, and restores them in
 * cleanup. It does not depend on real hardware or on the LLM being warm.
 *
 * Run: make explanation-eval
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mqtt from "mqtt";
import type { AutomationRuleDto } from "@smarthome/shared";
import { createTopics } from "@smarthome/shared";
import { config } from "../config";

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, "../..");
const API = `http://127.0.0.1:${config.API_PORT}`;
const topics = createTopics(config.ROOM);
const NO_CONTEXT_LATENCY_BUDGET_MS = 2000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Check {
  label: string;
  pass: boolean;
}

interface ScenarioReport {
  name: string;
  passed: number;
  total: number;
  failures: string[];
}

const reports: ScenarioReport[] = [];
let totalChecks = 0;
let passedChecks = 0;

interface ApiResult<T> {
  status: number;
  body: T;
}

interface ActionLite {
  action_id: number;
  device: string;
  new_state: string;
  triggered_by: string;
  rule_id: number | null;
  rule_name: string | null;
  execution_status: string;
  requested_at: string;
}

interface ExplainBody {
  question: string;
  answer: string;
  evidence: {
    action: ActionLite | null;
    rule: { rule_id: number; rule_name: string } | null;
    events: unknown[];
    sensor_snapshot: Record<string, unknown> | null;
  };
  source: "llm" | "fallback";
  latency_ms: number;
}

const DEVICE_LABELS: Record<string, string[]> = {
  light1: ["ceiling light", "main light"],
  light2: ["desk lamp", "lamp"],
  light3: ["ambient light", "accent light"],
  fan: ["fan"],
};

async function api<T>(pathname: string, init?: RequestInit, timeoutMs = 30_000): Promise<ApiResult<T>> {
  const response = await fetch(`${API}${pathname}`, {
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
  console.warn(`     (timed out waiting for ${label})`);
  return null;
}

function mentionsDevice(answer: string, device: string): boolean {
  const text = answer.toLowerCase();
  if (text.includes(device.toLowerCase())) return true;
  return (DEVICE_LABELS[device] ?? []).some((label) => text.includes(label));
}

function mentionedRuleNames(answer: string, ruleNames: string[]): string[] {
  const text = answer.toLowerCase();
  return ruleNames.filter((name) => text.includes(name.toLowerCase()));
}

function setActive(ruleId: number, active: boolean): Promise<ApiResult<AutomationRuleDto>> {
  return api(`/api/automations/${ruleId}`, { method: "PATCH", body: JSON.stringify({ is_active: active }) });
}

async function explain(body: { question: string; action_id: number }): Promise<ExplainBody> {
  const response = await api<ExplainBody>("/api/explain", { method: "POST", body: JSON.stringify(body) });
  if (response.status !== 200) throw new Error(`explain HTTP ${response.status}: ${JSON.stringify(response.body)}`);
  return response.body;
}

function scenario(name: string, checks: Check[], answer: string, source: string, latencyMs: number): void {
  const failures = checks.filter((check) => !check.pass).map((check) => check.label);
  const passed = checks.length - failures.length;
  totalChecks += checks.length;
  passedChecks += passed;
  reports.push({ name, passed, total: checks.length, failures });
  if (failures.length === 0) {
    console.log(`  \x1b[32m[ OK ]\x1b[0m ${name}: ${passed}/${checks.length} checks (${source}, ${latencyMs} ms)`);
  } else {
    console.log(`  \x1b[31m[FAIL]\x1b[0m ${name}: failed ${failures.join("; ")} (${source}, ${latencyMs} ms)`);
  }
  console.log(`         \x1b[2m"${answer.slice(0, 220)}"\x1b[0m`);
}

interface SimulatorHandle {
  child: ChildProcess;
  killGraceful: () => Promise<void>;
}

function startControlSimulator(): SimulatorHandle {
  const child = spawn(path.join(backendDir, "node_modules", ".bin", "tsx"), ["src/tools/simulator.ts"], {
    cwd: backendDir,
    env: { ...process.env, SIM_ROLE: "control", SIM_MODE: "idle", SIM_INTERVAL_MS: "1000" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stdout?.on("data", () => undefined);
  child.stderr?.on("data", () => undefined);
  return {
    child,
    killGraceful: async () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          /* already gone */
        }
      }
      await sleep(700);
    },
  };
}

async function connectSensor(): Promise<mqtt.MqttClient> {
  const client = mqtt.connect(`mqtt://${config.MQTT_HOST}:${config.MQTT_PORT}`, {
    username: process.env.MQTT_SENSOR_USER ?? "esp32_sensor_01",
    password: process.env.MQTT_SENSOR_PASSWORD,
    clientId: `explain-eval-${Date.now()}`,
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

function newestActionId(items: ActionLite[]): number {
  return items.reduce((max, item) => Math.max(max, item.action_id), 0);
}

async function main(): Promise<void> {
  const health = await api<{ services: Record<string, { ok: boolean }> }>("/api/health");
  if (health.status !== 200 || !health.body.services?.mqtt?.ok) {
    console.log("Backend/MQTT is not healthy. Start the stack and `make api` first.");
    process.exit(1);
  }
  console.log("\n=== Explanation grounding evaluation ===\n");

  const rulesResponse = await api<{ items: AutomationRuleDto[] }>("/api/automations");
  const rules = rulesResponse.body.items ?? [];
  const ruleNames = rules.map((rule) => rule.rule_name);
  const activeRuleIds = rules.filter((rule) => rule.is_active).map((rule) => rule.rule_id);
  const targetRule = rules.find((rule) => rule.rule_name.toLowerCase().includes("motion"));
  if (!targetRule) {
    console.log("Seeded automation rule 'Auto lighting on motion' was not found. Run `make db-init` first.");
    process.exit(1);
  }

  let simulator: SimulatorHandle | null = null;
  let sensor: mqtt.MqttClient | null = null;

  try {
    simulator = startControlSimulator();
    const online = await waitFor(
      "control board online",
      async () => {
        const devices = await api<{ items: Array<{ online: boolean }> }>("/api/devices");
        return devices.body.items?.length === 4 && devices.body.items.every((item) => item.online)
          ? devices
          : null;
      },
      15_000,
      500,
    );
    if (!online) throw new Error("control board simulator did not come online");

    // Isolate the scenarios from background automation.
    for (const ruleId of activeRuleIds) await setActive(ruleId, false);

    // ---------------------------------------------------------------- 1. unknown action
    {
      const body = await explain({ question: "why did this happen?", action_id: 999_999 });
      scenario(
        "unknown action is refused honestly",
        [
          { label: "evidence has no action", pass: body.evidence.action === null },
          { label: "evidence has no rule", pass: body.evidence.rule === null },
          { label: "answer says it could not find", pass: /could not find a recorded action/i.test(body.answer) },
          { label: "fallback path used", pass: body.source === "fallback" },
          {
            label: `latency <= ${NO_CONTEXT_LATENCY_BUDGET_MS} ms`,
            pass: (body.latency_ms ?? 0) <= NO_CONTEXT_LATENCY_BUDGET_MS,
          },
        ],
        body.answer,
        body.source,
        body.latency_ms ?? 0,
      );
    }

    // ---------------------------------------------------------------- 2. manual action
    let manualAction: ActionLite | null = null;
    {
      const devices = await api<{ items: Array<{ device: string; state: string }> }>("/api/devices");
      const current = devices.body.items?.find((item) => item.device === "light1")?.state ?? "OFF";
      const nextState = current === "ON" ? "OFF" : "ON";
      const command = await api<{ results: Array<{ action_id?: number }> }>("/api/devices/light1/commands", {
        method: "POST",
        body: JSON.stringify({ state: nextState }),
      });
      const actionId = command.body.results?.[0]?.action_id;
      if (!actionId) throw new Error("manual command did not return an action id");
      manualAction = await waitFor(
        "manual action OK",
        async () => {
          const detail = await api<{ action: ActionLite }>(`/api/actions/${actionId}`);
          return detail.body.action?.execution_status === "OK" ? detail.body.action : null;
        },
        10_000,
        400,
      );
      if (!manualAction) throw new Error("manual action did not reach OK");
      const body = await explain({ question: "why did the light change?", action_id: manualAction.action_id });
      const otherRules = mentionedRuleNames(body.answer, ruleNames);
      scenario(
        "manual action is attributed to the user",
        [
          { label: "evidence matches requested action", pass: body.evidence.action?.action_id === manualAction.action_id },
          { label: "evidence device matches", pass: body.evidence.action?.device === "light1" },
          { label: "triggered_by=manual", pass: body.evidence.action?.triggered_by === "manual" },
          { label: "no rule attached", pass: body.evidence.rule === null },
          { label: "answer names the device", pass: mentionsDevice(body.answer, "light1") },
          { label: "answer does not claim a rule fired", pass: !/because the automation rule/i.test(body.answer) },
          { label: "answer does not cite another rule", pass: otherRules.length === 0 },
          { label: "no distance sensor value leaked", pass: body.evidence.sensor_snapshot?.distance_cm == null },
        ],
        body.answer,
        body.source,
        body.latency_ms ?? 0,
      );
    }

    // ------------------------------------------------------------ 3. assistant action
    {
      const baseline = await api<{ items: ActionLite[] }>("/api/actions?device=fan&limit=5");
      const baselineId = newestActionId(baseline.body.items ?? []);
      const devices = await api<{ items: Array<{ device: string; state: string }> }>("/api/devices");
      const fanState = devices.body.items?.find((item) => item.device === "fan")?.state ?? "OFF";
      if (fanState === "ON") {
        await api("/api/devices/fan/commands", { method: "POST", body: JSON.stringify({ state: "OFF" }) });
        await sleep(600);
      }
      const reply = await api<{ action?: ActionLite | null }>("/api/assistant/intent", {
        method: "POST",
        body: JSON.stringify({ text: "turn on the fan", session_id: "explain-eval" }),
      });
      const assistantAction = await waitFor(
        "assistant action recorded",
        async () => {
          const latest = await api<{ items: ActionLite[] }>("/api/actions?device=fan&limit=5");
          return (
            (latest.body.items ?? []).find(
              (item) => item.action_id > baselineId && item.triggered_by === "llm" && item.execution_status === "OK",
            ) ?? null
          );
        },
        10_000,
        400,
      );
      if (!assistantAction) throw new Error(`assistant command recorded no action: ${JSON.stringify(reply.body)}`);
      const body = await explain({ question: "why did the fan turn on?", action_id: assistantAction.action_id });
      const otherRules = mentionedRuleNames(body.answer, ruleNames);
      scenario(
        "assistant action is attributed to the assistant",
        [
          { label: "evidence matches requested action", pass: body.evidence.action?.action_id === assistantAction.action_id },
          { label: "triggered_by=llm", pass: body.evidence.action?.triggered_by === "llm" },
          { label: "no rule attached", pass: body.evidence.rule === null },
          { label: "answer names the fan", pass: mentionsDevice(body.answer, "fan") },
          { label: "answer does not claim a rule fired", pass: !/because the automation rule/i.test(body.answer) },
          { label: "answer does not cite another rule", pass: otherRules.length === 0 },
        ],
        body.answer,
        body.source,
        body.latency_ms ?? 0,
      );
    }

    // ----------------------------------------------------------- 4. automation action
    {
      await setActive(targetRule.rule_id, true);
      // Park all lights OFF so the rule has a real transition to make.
      await api("/api/devices/all_lights/commands", { method: "POST", body: JSON.stringify({ state: "OFF" }) });
      await sleep(700);
      // The setup command created a manual override; automation is (correctly)
      // suppressed while an override is active. Clear it so the rule can fire.
      await api("/api/system/overrides", { method: "DELETE" });
      const baseline = await api<{ items: ActionLite[] }>("/api/actions?source=automation&limit=10");
      const baselineId = newestActionId(baseline.body.items ?? []);

      sensor = await connectSensor();
      // Reset the sensor state first so the engine's rule latch is released:
      // rules latch after firing and will not fire again on identical readings.
      sensor.publish(
        topics.sensorsState,
        JSON.stringify({
          device_id: "esp32_sensor_01",
          ts: new Date().toISOString(),
          temperature: 27.5,
          humidity: 60,
          brightness: 450,
          occupancy: false,
        }),
        { qos: 1, retain: false },
      );
      await sleep(900);
      sensor.publish(
        topics.sensorsState,
        JSON.stringify({
          device_id: "esp32_sensor_01",
          ts: new Date().toISOString(),
          temperature: 29.4,
          humidity: 61,
          brightness: 42,
          occupancy: true,
        }),
        { qos: 1, retain: false },
      );

      const automated = await waitFor(
        "automation rule action",
        async () => {
          const actions = await api<{ items: ActionLite[] }>("/api/actions?source=automation&limit=10");
          return (
            (actions.body.items ?? []).find(
              (item) => item.action_id > baselineId && item.rule_id === targetRule.rule_id && item.execution_status === "OK",
            ) ?? null
          );
        },
        15_000,
        400,
      );
      if (!automated) throw new Error("motion/dark snapshot did not trigger the seeded automation rule");

      const body = await explain({
        question: `why did ${automated.device} turn on?`,
        action_id: automated.action_id,
      });
      const snapshot = body.evidence.sensor_snapshot;
      const otherRules = mentionedRuleNames(body.answer, ruleNames).filter((name) => name !== targetRule.rule_name);
      const citesRule =
        body.answer.toLowerCase().includes(targetRule.rule_name.toLowerCase()) ||
        /automation rule/i.test(body.answer);
      scenario(
        "automation action cites the rule that fired",
        [
          { label: "evidence matches requested action", pass: body.evidence.action?.action_id === automated.action_id },
          { label: "evidence rule id matches", pass: body.evidence.rule?.rule_id === targetRule.rule_id },
          { label: "evidence rule name matches", pass: body.evidence.rule?.rule_name === targetRule.rule_name },
          { label: "triggered_by=automation", pass: body.evidence.action?.triggered_by === "automation" },
          { label: "answer cites the rule", pass: citesRule },
          { label: "answer does not cite another rule", pass: otherRules.length === 0 },
          { label: "answer names the device", pass: mentionsDevice(body.answer, automated.device) },
          { label: "decision snapshot is recorded", pass: snapshot !== null && typeof snapshot === "object" },
          { label: "decision snapshot shows occupancy", pass: snapshot?.occupancy === true },
          { label: "decision snapshot shows dark ADC", pass: typeof snapshot?.brightness === "number" && (snapshot.brightness as number) < 200 },
          { label: "no distance sensor value leaked", pass: snapshot?.distance_cm == null },
          { label: "no lux wording", pass: !/\blux\b/i.test(body.answer) },
        ],
        body.answer,
        body.source,
        body.latency_ms ?? 0,
      );
    }

    // ------------------------------------------------------ 5. delayed (timer) action
    // "turn on X for N seconds" executes an assistant command now and the
    // automatic off-command later; both carry the assistant as their source.
    {
      const baseline = await api<{ items: ActionLite[] }>("/api/actions?device=light2&limit=10");
      const baselineId = newestActionId(baseline.body.items ?? []);
      const start = await api<{ reply: string }>("/api/assistant/intent", {
        method: "POST",
        body: JSON.stringify({ text: "turn on the desk lamp for 3 seconds", session_id: "explain-eval" }),
      });
      const timed = await waitFor(
        "timer auto-off action",
        async () => {
          const actions = await api<{ items: ActionLite[] }>("/api/actions?device=light2&limit=10");
          return (
            (actions.body.items ?? []).find(
              (item) =>
                item.action_id > baselineId &&
                item.new_state === "OFF" &&
                item.triggered_by === "llm" &&
                item.execution_status === "OK",
            ) ?? null
          );
        },
        20_000,
        500,
      );
      if (!timed) throw new Error(`timed action did not record its auto-off command: ${JSON.stringify(start.body)}`);
      const body = await explain({
        question: "why did the desk lamp turn off?",
        action_id: timed.action_id,
      });
      const otherRules = mentionedRuleNames(body.answer, ruleNames);
      scenario(
        "delayed (timer) action is attributed to the assistant",
        [
          { label: "evidence matches requested action", pass: body.evidence.action?.action_id === timed.action_id },
          { label: "triggered_by=llm", pass: body.evidence.action?.triggered_by === "llm" },
          { label: "no rule attached", pass: body.evidence.rule === null },
          { label: "answer names the device", pass: mentionsDevice(body.answer, "light2") },
          { label: "answer does not claim a rule fired", pass: !/because the automation rule/i.test(body.answer) },
          { label: "answer does not cite another rule", pass: otherRules.length === 0 },
        ],
        body.answer,
        body.source,
        body.latency_ms ?? 0,
      );
    }
  } finally {
    if (sensor) sensor.end(true);
    if (simulator) await simulator.killGraceful();
    for (const ruleId of activeRuleIds) await setActive(ruleId, true);
    await api("/api/system/overrides", { method: "DELETE" });
  }

  console.log("\n=== summary ===");
  for (const report of reports) {
    const ok = report.failures.length === 0;
    console.log(`  ${ok ? "\x1b[32m✓\x1b[0m" : "\x1b[31m✗\x1b[0m"} ${report.name.padEnd(46)} ${report.passed}/${report.total} checks`);
  }
  console.log(`\n  total: ${passedChecks}/${totalChecks} grounding checks passed`);
  if (passedChecks < totalChecks) {
    console.log("\n\x1b[31mExplanation grounding regression detected.\x1b[0m\n");
    process.exit(1);
  }
  console.log("\n\x1b[32mExplanation grounding verified: evidence, attribution and refusals are anchored to recorded facts.\x1b[0m\n");
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error("Explanation evaluation crashed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
