import { isDeviceName, type DeviceName, type DeviceState } from "@smarthome/shared";
import { exec, rows } from "../db/mysql";
import { config } from "../config";
import { logger } from "../logger";

export interface ActiveOverride {
  state: DeviceState;
  expiresAt: Date;
}

/**
 * Manual overrides: when a device is changed locally (touch panel / physical
 * switch) automation must not immediately undo it. Overrides expire after a
 * configurable window.
 */
export async function setOverride(
  devices: DeviceName[],
  state: DeviceState,
  reason: string,
): Promise<void> {
  for (const device of devices) {
    try {
      await exec(
        `INSERT INTO device_overrides (device_key, overridden_state, reason, expires_at)
         VALUES (?, ?, ?, DATE_ADD(NOW(3), INTERVAL ? MINUTE))
         ON DUPLICATE KEY UPDATE
           overridden_state = VALUES(overridden_state),
           reason = VALUES(reason),
           expires_at = VALUES(expires_at)`,
        [device, state, reason, config.OVERRIDE_MINUTES],
      );
    } catch (err) {
      logger.warn({ err, device }, "Could not store manual override");
    }
  }
}

export async function getActiveOverrides(): Promise<Map<DeviceName, ActiveOverride>> {
  const result = new Map<DeviceName, ActiveOverride>();
  try {
    const rowsFound = await rows<{ device_key: string; overridden_state: DeviceState; expires_at: Date }>(
      `SELECT device_key, overridden_state, expires_at
         FROM device_overrides
        WHERE expires_at > NOW(3)`,
    );
    for (const row of rowsFound) {
      if (!isDeviceName(row.device_key)) continue;
      result.set(row.device_key, { state: row.overridden_state, expiresAt: row.expires_at });
    }
  } catch (err) {
    logger.warn({ err }, "Could not read manual overrides");
  }
  return result;
}

/** Remove manual overrides for specific devices (used after a timed effect). */
export async function clearOverridesFor(devices: DeviceName[]): Promise<void> {
  if (devices.length === 0) return;
  try {
    await exec(
      `DELETE FROM device_overrides WHERE device_key IN (${devices.map(() => "?").join(",")})`,
      devices,
    );
  } catch (err) {
    logger.warn({ err }, "Could not clear overrides for devices");
  }
}

export async function clearExpiredOverrides(): Promise<void> {
  try {
    await exec(`DELETE FROM device_overrides WHERE expires_at <= NOW(3)`);
  } catch {
    /* non-critical */
  }
}
