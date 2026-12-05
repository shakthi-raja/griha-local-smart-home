import { randomUUID } from "node:crypto";
import {
  createTopics,
  isDeviceName,
  isDeviceState,
  type CommandSource,
  type DeviceAck,
  type DeviceName,
  type DeviceState,
  type ExecutionStatus,
} from "@smarthome/shared";
import { config } from "../config";
import { exec, pool, rows } from "../db/mysql";
import { AppError } from "../errors";
import { logger } from "../logger";
import { publishJson } from "../mqtt/client";
import { publishRealtime } from "../realtime/bus";
import { deviceStore } from "./deviceStore";
import { logEvent } from "./eventService";
import { fetchActionDetail } from "./historyService";
import { setOverride } from "./overrideService";

const topics = createTopics(config.ROOM);

// ------------------------------------------------------- realtime push helpers
/**
 * Push the current DB view of one action to connected dashboards. Best-effort
 * by design: the realtime feed is a UX optimisation and must never fail a
 * command, so any lookup/emit error is only logged.
 */
async function publishActionEvent(actionId: number): Promise<void> {
  try {
    const detail = await fetchActionDetail(actionId);
    if (!detail) return;
    publishRealtime({ type: "action", at: new Date().toISOString(), action: detail.action });
  } catch (err) {
    logger.warn({ err, actionId }, "Could not publish realtime action frame");
  }
}

/** Push one device's server-side view (state/online) to connected dashboards. */
function publishDeviceEvent(device: string): void {
  const dto = deviceStore.toDto(device);
  if (!dto) return;
  publishRealtime({ type: "device", at: new Date().toISOString(), device: dto });
}

export interface CommandOutcome {
  device: DeviceName;
  deduped: boolean;
  action_id?: number;
  command_id?: string;
  state: DeviceState;
  status?: ExecutionStatus;
  /** DEVICE_OFFLINE / MQTT_OFFLINE / ACK_TIMEOUT / DEVICE_ERROR when known. */
  error_code?: string | null;
}

/** Resolve a single device or a device group into the list of devices. */
export async function resolveTargets(target: string): Promise<DeviceName[]> {
  if (isDeviceName(target)) return [target];
  const members = await rows<{ device_key: string }>(
    `SELECT device_key FROM group_members WHERE group_key = ? ORDER BY device_key`,
    [target],
  );
  const devices = members.map((row) => row.device_key).filter(isDeviceName);
  if (devices.length === 0) {
    throw AppError.notFound(`Unknown device or group: ${target}`);
  }
  return devices;
}

export interface SendCommandOptions {
  /** Device name ("light1") or group key ("all_lights"). */
  target: string;
  state: DeviceState;
  source: CommandSource;
  ruleId?: number | null;
  reasonContext?: unknown;
}

/**
 * Create the action rows, publish the MQTT commands and return the immediate
 * (PENDING) outcomes. Actual success is confirmed later by an ack message.
 */
export async function sendCommand(options: SendCommandOptions): Promise<{
  targets: DeviceName[];
  outcomes: CommandOutcome[];
}> {
  const targets = await resolveTargets(options.target);
  const outcomes: CommandOutcome[] = [];
  const sentTo: DeviceName[] = [];

  for (const device of targets) {
    const entry = deviceStore.get(device);
    if (!entry) {
      if (isDeviceName(options.target)) throw AppError.notFound(`Unknown device: ${device}`);
      logger.warn({ device }, "Group member not loaded in device store - skipping");
      continue;
    }

    if (entry.state === options.state && entry.online) {
      // Already in the requested state: do not spam the ESP32 with a no-op.
      // Only trusted while the board is online - an offline board's last
      // known state is stale, so the command is attempted (and reported as
      // "board offline") instead of claiming the device is already in state.
      outcomes.push({ device, deduped: true, state: options.state });
      continue;
    }

    const commandId = randomUUID();
    const previousState = entry.state;

    let actionId: number;
    try {
      const result = await exec(
        `INSERT INTO device_actions
           (command_id, device_key, command, previous_state, new_state,
            execution_status, triggered_by, rule_id, reason_context)
         VALUES (?, ?, 'SET', ?, ?, 'PENDING', ?, ?, ?)`,
        [
          commandId,
          device,
          previousState,
          options.state,
          options.source,
          options.ruleId ?? null,
          options.reasonContext === undefined ? null : JSON.stringify(options.reasonContext),
        ],
      );
      actionId = result.insertId;
    } catch (err) {
      logger.error({ err, device }, "Could not create device_actions row");
      throw AppError.serviceUnavailable("Could not record the command");
    }

    // The dashboard shows the command as pending immediately, then updates it
    // when the ack/ERROR/TIMEOUT frame for the same action_id arrives.
    await publishActionEvent(actionId);

    try {
      await publishJson(topics.deviceSet(device), {
        command_id: commandId,
        device,
        command: "SET",
        state: options.state,
        source: options.source,
        reason_id: options.ruleId ?? null,
        ts: new Date().toISOString(),
      });
    } catch (err) {
      logger.error({ err, device }, "MQTT publish failed - marking action ERROR");
      await exec(
        `UPDATE device_actions
            SET execution_status = 'ERROR', error_code = 'MQTT_OFFLINE', completed_at = NOW(3)
          WHERE action_id = ? AND execution_status = 'PENDING'`,
        [actionId],
      );
      await publishActionEvent(actionId);
      publishDeviceEvent(device);
      outcomes.push({
        device,
        deduped: false,
        action_id: actionId,
        command_id: commandId,
        state: options.state,
        status: "ERROR",
        error_code: "MQTT_OFFLINE",
      });
      continue;
    }

    sentTo.push(device);

    // A board that has been offline for a while will not receive this publish
    // (the command topic is not retained), so waiting three seconds just to
    // show a red "timeout" is bad UX. Mark it immediately as not confirmed,
    // with an explicit reason the assistant and dashboard can explain.
    const lastSeenMs = entry.lastSeenAt ? Date.now() - entry.lastSeenAt.getTime() : Number.POSITIVE_INFINITY;
    const boardOffline = !entry.online && lastSeenMs > 10_000;
    if (boardOffline) {
      await exec(
        `UPDATE device_actions
            SET execution_status = 'TIMEOUT', error_code = 'DEVICE_OFFLINE', completed_at = NOW(3)
          WHERE action_id = ? AND execution_status = 'PENDING'`,
        [actionId],
      );
      await publishActionEvent(actionId);
      outcomes.push({
        device,
        deduped: false,
        action_id: actionId,
        command_id: commandId,
        state: options.state,
        status: "TIMEOUT",
        error_code: "DEVICE_OFFLINE",
      });
      logger.info({ device, actionId }, "Command not delivered: board offline");
      continue;
    }

    outcomes.push({
      device,
      deduped: false,
      action_id: actionId,
      command_id: commandId,
      state: options.state,
      status: "PENDING",
    });

    await logEvent({
      type: "command",
      description: `Command sent: ${device} ${options.state} (${options.source}${
        options.ruleId ? `, rule #${options.ruleId}` : ""
      })`,
      source: options.source,
      deviceKey: device,
      actionId,
      payload: {
        command_id: commandId,
        state: options.state,
        source: options.source,
        rule_id: options.ruleId ?? null,
      },
    });
  }

  return { targets, outcomes };
}

interface ActionResultRow {
  action_id: number;
  execution_status: ExecutionStatus;
  device_key: string;
  new_state: DeviceState;
  triggered_by: string;
}

/** Handle an ack from the ESP32 control board. */
export async function handleDeviceAck(ack: DeviceAck): Promise<void> {
  if (typeof ack.command_id !== "string" || ack.command_id.length === 0) return;

  const found = await rows<ActionResultRow>(
    `SELECT action_id, execution_status, device_key, new_state, triggered_by
       FROM device_actions
      WHERE command_id = ?
      LIMIT 1`,
    [ack.command_id],
  );
  const action = found[0];
  if (!action) {
    logger.warn({ commandId: ack.command_id }, "Ack for unknown command");
    await logEvent({
      type: "ack",
      description: `Unknown command ack: ${ack.command_id}`,
      source: "device",
      payload: ack,
    });
    return;
  }
  if (action.execution_status !== "PENDING") {
    logger.debug({ actionId: action.action_id }, "Duplicate ack ignored");
    return;
  }

  const status: ExecutionStatus = ack.status === "OK" ? "OK" : "ERROR";
  const resultingState: DeviceState = isDeviceState(ack.state)
    ? ack.state
    : action.new_state;

  // The AFTER UPDATE trigger syncs devices.current_state, writes the ack
  // event and bumps rule statistics when the command came from automation.
  await exec(
    `UPDATE device_actions
        SET execution_status = ?, new_state = ?, executed_at = NOW(3),
            completed_at = NOW(3), error_code = ?
      WHERE action_id = ? AND execution_status = 'PENDING'`,
    [status, resultingState, status === "ERROR" ? (ack.error ?? "DEVICE_ERROR") : null, action.action_id],
  );
  await publishActionEvent(action.action_id);

  if (status === "OK") {
    const device = action.device_key;
    if (isDeviceName(device)) {
      deviceStore.applyState(device, resultingState, { online: true, lastSeenAt: new Date() });
      publishDeviceEvent(device);

      // A user-initiated change (dashboard or voice) becomes a manual override
      // only once the device has actually acknowledged it, so failed commands
      // never mute automation.
      if (action.triggered_by === "manual" || action.triggered_by === "llm") {
        const reason = action.triggered_by === "llm" ? "llm_command" : "manual_ui";
        await setOverride([device], resultingState, reason);
        await logEvent({
          type: "override",
          description: `Manual override: ${device} ${resultingState} for ${config.OVERRIDE_MINUTES} min (${reason})`,
          source: action.triggered_by === "llm" ? "llm" : "manual",
          deviceKey: device,
          payload: { state: resultingState, minutes: config.OVERRIDE_MINUTES, action_id: action.action_id },
        });
      }
    }
  }
  logger.info(
    { actionId: action.action_id, device: action.device_key, state: resultingState, status },
    "Command acknowledged",
  );
}

/** Mark commands that never produced an ack as TIMEOUT (runs every few seconds). */
export async function sweepTimedOutActions(): Promise<void> {
  try {
    // The procedure only reports a row count, so select the same candidates
    // first: dashboards need the TIMEOUT ActionDto (action_id) as well as the
    // event row the DB trigger writes.
    const candidates = await rows<{ action_id: number }>(
      `SELECT action_id
         FROM device_actions
        WHERE execution_status = 'PENDING'
          AND requested_at < NOW(3) - INTERVAL ? SECOND`,
      [config.COMMAND_TIMEOUT_SECONDS],
    );
    await pool.query("CALL sp_expire_pending_actions(?)", [config.COMMAND_TIMEOUT_SECONDS]);
    for (const candidate of candidates) {
      await publishActionEvent(candidate.action_id);
    }
  } catch (err) {
    logger.warn({ err }, "Pending-action sweep failed");
  }
}
