import {
  DEVICE_NAMES,
  isDeviceName,
  type DeviceDto,
  type DeviceName,
  type DeviceState,
} from "@smarthome/shared";
import { rows } from "../db/mysql";
import { logger } from "../logger";

interface DeviceRow {
  device_key: string;
  device_name: string;
  device_type: "light" | "fan";
  current_state: DeviceState;
  is_online: number;
  last_seen_at: Date | null;
  controller_board_id: string;
}

interface DeviceEntry {
  key: DeviceName;
  name: string;
  type: "light" | "fan";
  state: DeviceState;
  online: boolean;
  lastSeenAt: Date | null;
  controller: string;
}

const ORDER = new Map<string, number>(DEVICE_NAMES.map((name, index) => [name, index]));

/**
 * In-memory device state cache. MySQL is the source of truth; this cache is
 * hydrated at startup and kept in sync by MQTT state/ack messages. It gives
 * the command path a synchronous "current state" read for de-duplication.
 */
class DeviceStore {
  private devices = new Map<DeviceName, DeviceEntry>();
  private ready = false;

  async init(): Promise<void> {
    const result = await rows<DeviceRow>(
      `SELECT device_key, device_name, device_type, current_state, is_online,
              last_seen_at, controller_board_id
         FROM devices`,
    );
    this.devices.clear();
    for (const row of result) {
      if (!isDeviceName(row.device_key)) continue;
      this.devices.set(row.device_key, {
        key: row.device_key,
        name: row.device_name,
        type: row.device_type,
        state: row.current_state,
        online: Boolean(row.is_online),
        lastSeenAt: row.last_seen_at,
        controller: row.controller_board_id,
      });
    }
    this.ready = true;
    logger.info({ devices: this.devices.size }, "Device store loaded from MySQL");
  }

  isReady(): boolean {
    return this.ready;
  }

  get(device: string): DeviceEntry | undefined {
    if (!isDeviceName(device)) return undefined;
    return this.devices.get(device);
  }

  list(): DeviceDto[] {
    return [...this.devices.values()]
      .sort((a, b) => (ORDER.get(a.key) ?? 99) - (ORDER.get(b.key) ?? 99))
      .map((entry) => ({
        device: entry.key,
        name: entry.name,
        type: entry.type,
        state: entry.state,
        online: entry.online,
        last_seen_at: entry.lastSeenAt?.toISOString() ?? null,
        controller: entry.controller,
      }));
  }

  /** Returns the previous state when it changed. */
  applyState(
    device: DeviceName,
    state: DeviceState,
    options: { online?: boolean; lastSeenAt?: Date | null } = {},
  ): { previous: DeviceState | null; changed: boolean } {
    const entry = this.devices.get(device);
    if (!entry) return { previous: null, changed: false };
    const previous = entry.state;
    entry.state = state;
    if (options.online !== undefined) entry.online = options.online;
    if (options.lastSeenAt !== undefined) entry.lastSeenAt = options.lastSeenAt;
    return { previous, changed: previous !== state };
  }

  setOnline(device: DeviceName, online: boolean, lastSeenAt: Date | null = new Date()): void {
    const entry = this.devices.get(device);
    if (!entry) return;
    entry.online = online;
    entry.lastSeenAt = lastSeenAt;
  }

  setBoardOnline(boardId: string, online: boolean): void {
    for (const entry of this.devices.values()) {
      if (entry.controller === boardId) {
        entry.online = online;
        if (online) entry.lastSeenAt = new Date();
      }
    }
  }

  touch(device: DeviceName): void {
    const entry = this.devices.get(device);
    if (entry) entry.lastSeenAt = new Date();
  }

  getStates(): Record<DeviceName, DeviceState> {
    const out = {} as Record<DeviceName, DeviceState>;
    for (const [key, entry] of this.devices) out[key] = entry.state;
    return out;
  }
}

export const deviceStore = new DeviceStore();
export type { DeviceEntry };
