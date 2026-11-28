/**
 * Real-hardware touch test (TTP224 → MQTT → backend → relay command).
 *
 * No simulator is started: this exercises the real sensor/control boards.
 * It publishes `events/touch` exactly like the sensor firmware does, then
 * verifies the backend:
 *   - logs the touch event
 *   - turns it into a device command (source = manual, reason = touch_panel)
 *   - the real control board acknowledges it and the device state toggles
 *   - a repeated event inside the debounce window does not double-toggle
 *
 * Run:  make touch-smoke        (both real boards + backend must be online)
 * Env:  TOUCH_DEVICE=light3|light2|light1|fan   (default: light3)
 */
import mqtt from "mqtt";
import { createTopics, type DeviceName } from "@smarthome/shared";
import { config } from "../config";

const API = `http://127.0.0.1:${config.API_PORT}`;
const topics = createTopics(config.ROOM);
const device = (process.env.TOUCH_DEVICE ?? "light3") as DeviceName;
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

async function api<T>(pathname: string, init?: RequestInit): Promise<ApiResult<T>> {
  const response = await fetch(`${API}${pathname}`, {
    ...init,
    headers: { ...(init?.body ? { "content-type": "application/json" } : {}), ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(20_000),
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

interface ActionRow {
  action_id: number;
  device: string;
  new_state: string;
  triggered_by: string;
  execution_status: string;
}

async function latestAction(actionDevice: string): Promise<ActionRow | null> {
  const result = await api<{ items: ActionRow[] }>(`/api/actions?device=${actionDevice}&limit=1`);
  return result.body.items?.[0] ?? null;
}

async function deviceState(actionDevice: string): Promise<string | null> {
  const result = await api<{ items: Array<{ device: string; state: string; online: boolean }> }>("/api/devices");
  const found = result.body.items?.find((item) => item.device === actionDevice);
  return found?.online ? found.state : null;
}

async function waitForAction(
  baselineId: number,
  actionDevice: string,
  timeoutMs = 10_000,
): Promise<ActionRow | null> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const action = await latestAction(actionDevice);
    if (action && action.action_id > baselineId && action.execution_status !== "PENDING") return action;
    await sleep(400);
  }
  return null;
}

async function touchEventCount(): Promise<number> {
  const result = await api<{ items: Array<{ event_id: number }> }>("/api/events?type=touch&limit=100");
  return result.body.items?.length ?? 0;
}

async function main(): Promise<void> {
  console.log(`\n=== Real-hardware touch test (${device}) ===\n`);

  const health = await api<{ services: Record<string, { ok: boolean }> }>("/api/health");
  if (!health.body.services?.mqtt?.ok) {
    bad("backend/MQTT is not healthy - start the stack and `make api` first");
    process.exit(1);
  }

  const stateBefore = await deviceState(device);
  if (stateBefore === null) {
    bad(`${device} is offline - connect the real control board first (fan needs the 4th relay)`);
    process.exit(1);
  }
  const actionBefore = await latestAction(device);
  const baselineId = actionBefore?.action_id ?? 0;
  const touchCountBefore = await touchEventCount();
  console.log(`  starting state: ${device} = ${stateBefore} (action baseline #${baselineId})`);
  const expectedAfterFirst = stateBefore === "ON" ? "OFF" : "ON";

  const client = mqtt.connect(`mqtt://${config.MQTT_HOST}:${config.MQTT_PORT}`, {
    username: process.env.MQTT_SENSOR_USER ?? "esp32_sensor_01",
    password: process.env.MQTT_SENSOR_PASSWORD,
    clientId: `touch-smoke-${Date.now()}`,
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

  const publishTouch = (): void => {
    client.publish(
      topics.eventsTouch,
      JSON.stringify({
        device_id: "esp32_sensor_01",
        event: "touch",
        control: device,
        value: true,
        ts: new Date().toISOString(),
      }),
      { qos: 1, retain: false },
    );
  };

  try {
    // 1. one press -> toggle + real ack
    publishTouch();
    const firstAction = await waitForAction(baselineId, device);
    if (firstAction?.execution_status === "OK" && firstAction.triggered_by === "manual") {
      ok(`touch press produced command #${firstAction.action_id} (manual) and the real board acked OK`);
    } else {
      bad(`touch did not produce an acked command: ${JSON.stringify(firstAction)}`);
    }
    const stateAfterFirst = await deviceState(device);
    if (stateAfterFirst === expectedAfterFirst) ok(`device toggled ${stateBefore} -> ${stateAfterFirst}`);
    else bad(`device state ${stateAfterFirst}, expected ${expectedAfterFirst}`);

    if (firstAction) {
      const detail = await api<{ action: { reason: string | null } }>(`/api/actions/${firstAction.action_id}`);
      if (detail.body.action?.reason?.toLowerCase().includes("touch")) {
        ok(`explainability reason recorded: "${detail.body.action.reason}"`);
      } else {
        bad(`action reason does not mention the touch panel: ${JSON.stringify(detail.body.action?.reason)}`);
      }
    }

    const touchCountAfter = await touchEventCount();
    if (touchCountAfter > touchCountBefore) ok(`touch event logged (${touchCountBefore} -> ${touchCountAfter})`);
    else bad("touch event was not written to the event log");

    // 2. second press -> toggles back (wait out the debounce window first)
    await sleep(900);
    const secondBaseline = (await latestAction(device))?.action_id ?? 0;
    publishTouch();
    const secondAction = await waitForAction(secondBaseline, device);
    const stateAfterSecond = await deviceState(device);
    if (secondAction?.execution_status === "OK" && stateAfterSecond === stateBefore) {
      ok(`second touch toggled back to ${stateAfterSecond}`);
    } else {
      bad(`second touch failed: action=${JSON.stringify(secondAction)} state=${stateAfterSecond}`);
    }

    // 3. debounce: two presses 80 ms apart must yield one toggle
    await sleep(900);
    const debounceBaseline = (await latestAction(device))?.action_id ?? 0;
    publishTouch();
    await sleep(80);
    publishTouch();
    await sleep(2500);
    const afterDebounce = await api<{ items: ActionRow[] }>(`/api/actions?device=${device}&limit=10`);
    const newActions = (afterDebounce.body.items ?? []).filter((action) => action.action_id > debounceBaseline);
    if (newActions.length === 1) {
      ok(`debounce: 2 touch events within 80 ms produced exactly 1 command (${newActions[0]?.execution_status})`);
    } else {
      bad(`debounce failed: ${newActions.length} commands from 2 rapid touch events`);
    }

    // 4. restore the original state (wait out debounce again)
    await sleep(900);
    const restoreBaseline = (await latestAction(device))?.action_id ?? 0;
    publishTouch();
    const restoreAction = await waitForAction(restoreBaseline, device);
    const restored = await deviceState(device);
    if (restoreAction?.execution_status === "OK" && restored === stateBefore) {
      ok(`device restored to ${restored}`);
    } else {
      bad(`could not restore device state: action=${JSON.stringify(restoreAction)} state=${restored}`);
    }
  } finally {
    client.end(true);
    await api("/api/system/overrides", { method: "DELETE" });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log("Check the backend logs and that both real boards are connected.\n");
    process.exit(1);
  }
  console.log("Touch → command → relay → ack flow verified on real hardware.\n");
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error("Touch test crashed:", err);
  process.exit(1);
});
