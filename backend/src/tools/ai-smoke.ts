/**
 * End-to-end smoke test for the AI phase (Phase 5 + 6):
 *   - assistant intents (device control, sensor query, explain, rule creation)
 *   - natural-language rule creation endpoint
 *   - grounded explainability endpoint
 *   - offline voice round-trip through /api/voice/speak + /api/voice/transcribe
 *
 * Prerequisites: docker stack up, backend running (make api), Ollama running
 * with the model pulled. The tool starts its own idle ESP32 simulator.
 *
 * Run: make ai-smoke
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
    signal: AbortSignal.timeout(120_000),
  });
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.startsWith("audio/")) {
    const buffer = Buffer.from(await response.arrayBuffer());
    return { status: response.status, body: buffer as unknown as T };
  }
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: response.status, body: body as T };
}

interface AssistantResponse {
  intent: string;
  confidence: number;
  device?: string;
  state?: string;
  sensor?: string;
  reply: string;
  source?: string;
  latency_ms?: number;
  rule?: { rule_id: number; rule_name: string; action_group?: string | null; action_device?: string | null };
  data?: {
    evidence?: { action?: { action_id: number } | null };
  };
  effect?: {
    effect_id: number;
    status: string;
    cycles: number;
    actions: unknown[];
  } | null;
  action?: { action_id: number; execution_status: string } | null;
}

const createdRuleIds: number[] = [];

async function main(): Promise<void> {
  console.log(`\n=== Smart Home AI smoke test (${BASE}) ===\n`);

  const health = await api<{ services: Record<string, { ok: boolean; detail?: string }> }>("/api/health");
  if (health.body.services?.llm?.ok) ok(`LLM ready: ${health.body.services.llm.detail}`);
  else bad(`LLM not ready: ${JSON.stringify(health.body.services?.llm)}`);
  if (health.body.services?.voice?.ok) ok(`voice ready: ${health.body.services.voice.detail}`);
  else bad(`voice not ready: ${JSON.stringify(health.body.services?.voice)}`);

  console.log("\n  starting idle ESP32 simulator...");
  const simulator = spawn(
    path.join(backendDir, "node_modules", ".bin", "tsx"),
    ["src/tools/simulator.ts"],
    {
      cwd: backendDir,
      env: { ...process.env, SIM_MODE: "idle", SIM_INTERVAL_MS: "1000" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  await sleep(3000);

  try {
    // ------------------------------------------------ 1. sensor query intent
    const sensorIntent = await api<AssistantResponse>("/api/assistant/intent", {
      method: "POST",
      body: JSON.stringify({ text: "what is the temperature in my room?" }),
    });
    if (
      sensorIntent.status === 200 &&
      sensorIntent.body.intent === "QUERY_SENSOR" &&
      /temperature/i.test(sensorIntent.body.reply) &&
      /degrees/i.test(sensorIntent.body.reply)
    ) {
      ok(
        `intent QUERY_SENSOR (${sensorIntent.body.source}, ${sensorIntent.body.latency_ms}ms): "${sensorIntent.body.reply}"`,
      );
    } else {
      bad(`sensor intent: ${JSON.stringify(sensorIntent.body)}`);
    }

    // ------------------------------------------------ 2. device control intent
    const controlIntent = await api<AssistantResponse>("/api/assistant/intent", {
      method: "POST",
      body: JSON.stringify({ text: "turn on the fan" }),
    });
    if (
      controlIntent.status === 200 &&
      controlIntent.body.intent === "DEVICE_CONTROL" &&
      controlIntent.body.state === "ON"
    ) {
      ok(`intent DEVICE_CONTROL (${controlIntent.body.source}, ${controlIntent.body.latency_ms}ms): "${controlIntent.body.reply}"`);
    } else {
      bad(`device-control intent: ${JSON.stringify(controlIntent.body)}`);
    }

    let fanAck = false;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await sleep(400);
      const actions = await api<{ items: Array<{ execution_status: string }> }>("/api/actions?device=fan&limit=1");
      if (actions.body.items?.[0]?.execution_status === "OK") {
        fanAck = true;
        break;
      }
    }
    if (fanAck) ok("LLM-originated fan command was acknowledged by the device");
    else bad("fan command from the assistant did not reach OK");

    // ------------------------------------------------ 3. explain intent
    const explainIntent = await api<AssistantResponse>("/api/assistant/intent", {
      method: "POST",
      body: JSON.stringify({ text: "why did light1 turn on?" }),
    });
    if (
      explainIntent.status === 200 &&
      explainIntent.body.intent === "EXPLAIN_ACTION" &&
      explainIntent.body.reply.length > 20
    ) {
      ok(
        `intent EXPLAIN_ACTION (${explainIntent.body.source}, ${explainIntent.body.latency_ms}ms): "${explainIntent.body.reply}"`,
      );
    } else {
      bad(`explain intent: ${JSON.stringify(explainIntent.body)}`);
    }

    // ------------------------------------------------ 4. NL rule creation intent
    const ruleIntent = await api<AssistantResponse>("/api/assistant/intent", {
      method: "POST",
      body: JSON.stringify({ text: "turn on the lights when someone enters the room and it is dark" }),
    });
    if (
      ruleIntent.status === 200 &&
      ruleIntent.body.intent === "CREATE_AUTOMATION" &&
      ruleIntent.body.rule?.rule_id !== undefined
    ) {
      createdRuleIds.push(ruleIntent.body.rule.rule_id);
      ok(`intent CREATE_AUTOMATION -> rule #${ruleIntent.body.rule.rule_id} "${ruleIntent.body.rule.rule_name}"`);
      const rule = await api<{ conditions: Array<{ sensor_type: string }> }>(
        `/api/automations/${ruleIntent.body.rule.rule_id}`,
      );
      const sensors = rule.body.conditions?.map((condition) => condition.sensor_type) ?? [];
      if (sensors.includes("occupancy")) ok(`created rule conditions look right: ${sensors.join(", ")}`);
      else bad(`created rule conditions missing occupancy: ${JSON.stringify(rule.body.conditions)}`);
    } else {
      bad(`rule intent: ${JSON.stringify(ruleIntent.body)}`);
    }

    // ------------------------------------------------ 5. /api/assistant/rule
    const ruleEndpoint = await api<{ rule: { rule_id: number }; reply: string; parser: string }>(
      "/api/assistant/rule",
      {
        method: "POST",
        body: JSON.stringify({ text: "turn off the fan when the temperature drops below 27 degrees" }),
      },
    );
    if (ruleEndpoint.status === 201 && ruleEndpoint.body.rule?.rule_id !== undefined) {
      createdRuleIds.push(ruleEndpoint.body.rule.rule_id);
      ok(`POST /api/assistant/rule created rule #${ruleEndpoint.body.rule.rule_id} (${ruleEndpoint.body.parser}): "${ruleEndpoint.body.reply}"`);
    } else {
      bad(`assistant/rule: ${JSON.stringify(ruleEndpoint.body)}`);
    }

    // ------------------------------------------------ 6. grounded explanation
    const automationAction = await api<{ items: Array<{ action_id: number; triggered_by: string }> }>(
      "/api/actions?source=automation&status=OK&limit=1",
    );
    const actionId = automationAction.body.items?.[0]?.action_id;
    if (actionId !== undefined) {
      const explain = await api<{
        answer: string;
        source: string;
        latency_ms: number;
        evidence: { action?: { action_id: number } | null; events: unknown[] };
      }>("/api/explain", {
        method: "POST",
        body: JSON.stringify({ action_id: actionId }),
      });
      if (
        explain.status === 200 &&
        explain.body.answer.length > 20 &&
        explain.body.evidence?.action?.action_id === actionId
      ) {
        ok(
          `explain action #${actionId} (${explain.body.source}, ${explain.body.latency_ms}ms, ${explain.body.evidence.events?.length ?? 0} events): "${explain.body.answer}"`,
        );
      } else {
        bad(`explain endpoint: ${JSON.stringify(explain.body)}`);
      }
    } else {
      bad("no automation action available to explain");
    }

    // ------------------------------------------------ 7. offline voice round-trip
    const speech = await api<Buffer>("/api/voice/speak", {
      method: "POST",
      body: JSON.stringify({ text: "The current room temperature is twenty eight degrees Celsius." }),
    });
    if (speech.status === 200 && Buffer.isBuffer(speech.body) && speech.body.length > 10_000) {
      ok(`TTS produced ${speech.body.length} bytes of WAV audio`);
      const transcription = await api<{ text: string; latency_ms: number }>("/api/voice/transcribe", {
        method: "POST",
        headers: { "content-type": "audio/wav" },
        body: speech.body,
      });
      const text = transcription.body.text?.toLowerCase() ?? "";
      if (transcription.status === 200 && /temperature/.test(text) && /(28|twenty)/.test(text)) {
        ok(`STT round-trip (${transcription.body.latency_ms}ms): "${transcription.body.text}"`);
      } else {
        bad(`STT round-trip: ${JSON.stringify(transcription.body)}`);
      }
    } else {
      bad(`TTS failed: HTTP ${speech.status}`);
    }

    // ------------------------------------------------ 6d. timed effect intent
    const effectIntent = await api<AssistantResponse>("/api/assistant/intent", {
      method: "POST",
      body: JSON.stringify({ text: "blink all the lights twice" }),
    });
    const effectId = effectIntent.body.effect?.effect_id;
    if (effectIntent.status === 200 && effectIntent.body.intent === "TIMED_EFFECT" && effectId !== undefined) {
      ok(`intent TIMED_EFFECT started effect #${effectId}: "${effectIntent.body.reply}"`);
      let effectFinished = false;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        await sleep(400);
        const effect = await api<{ status: string; actions: unknown[]; restored?: unknown }>(
          `/api/effects/${effectId}`,
        );
        if (effect.body.status === "completed") {
          effectFinished = true;
          const actions = Array.isArray(effect.body.actions) ? effect.body.actions.length : 0;
          if (actions >= 2) ok(`effect completed with ${actions} recorded actions`);
          else bad(`effect completed but recorded only ${actions} actions`);
          break;
        }
        if (effect.body.status !== "running") break;
      }
      if (!effectFinished) bad("timed effect did not complete in time");
    } else {
      bad(`timed-effect intent failed: ${JSON.stringify(effectIntent.body)}`);
    }

    // ------------------------------------------------ cleanup
    for (const ruleId of createdRuleIds) {
      await api(`/api/automations/${ruleId}`, { method: "DELETE" });
    }
    await api("/api/system/overrides", { method: "DELETE" });
    await api("/api/devices/fan/commands", { method: "POST", body: JSON.stringify({ state: "OFF" }) });
  } finally {
    simulator.kill("SIGTERM");
    await sleep(400);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log("Check the backend logs (make api terminal).\n");
    process.exit(1);
  }
  console.log("Local LLM + explainability + offline voice verified end-to-end.\n");
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error("AI smoke test crashed:", err);
  process.exit(1);
});
