import { exec, rows } from "../db/mysql";
import { logger } from "../logger";
import { publishRealtime } from "../realtime/bus";
import { deviceStore } from "./deviceStore";

/**
 * Heartbeat watchdog.
 *
 * LWT normally marks a board offline immediately, but a retained "online"
 * status can survive a crash, and a silently wedged ESP32 still looks online.
 * Heartbeats arrive every 30 s, so a board that has not been heard from for
 * BOARD_STALE_SECONDS is marked offline here (the boards trigger logs the
 * transition event and updates its devices; the in-memory device cache is
 * updated too so the API does not serve stale "online" flags).
 */
export async function sweepStaleBoards(staleSeconds: number): Promise<number> {
  try {
    const stale = await rows<{ board_id: string }>(
      `SELECT board_id
         FROM boards
        WHERE is_online = TRUE
          AND (last_seen_at IS NULL OR last_seen_at < NOW(3) - INTERVAL ? SECOND)`,
      [staleSeconds],
    );
    if (stale.length === 0) return 0;

    await exec(
      `UPDATE boards
          SET is_online = FALSE
        WHERE is_online = TRUE
          AND (last_seen_at IS NULL OR last_seen_at < NOW(3) - INTERVAL ? SECOND)`,
      [staleSeconds],
    );
    // Push the real offline transitions (the DB trigger already worked out
    // which devices belong to each board, but does not notify the bus).
    for (const board of stale) {
      const offlineDevices = deviceStore.setBoardOnline(board.board_id, false);
      const at = new Date().toISOString();
      for (const device of offlineDevices) {
        publishRealtime({ type: "device", at, device });
      }
    }
    logger.warn(
      { boardsMarkedOffline: stale.length, boards: stale.map((board) => board.board_id) },
      "Heartbeat watchdog marked stale board(s) offline",
    );
    return stale.length;
  } catch (err) {
    logger.warn({ err }, "Board heartbeat sweep failed");
    return 0;
  }
}
