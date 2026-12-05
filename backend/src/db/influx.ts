import { InfluxDB, Point } from "@influxdata/influxdb-client";
import type { SensorSnapshot } from "@smarthome/shared";
import { config } from "../config";
import { logger } from "../logger";

/**
 * InfluxDB 2.x: one measurement ("sensor_readings") with a field per sensor
 * type and tags for room/device. Flux is used for the history queries.
 */

const client = new InfluxDB({ url: config.INFLUX_URL, token: config.INFLUX_TOKEN });
const writeApi = client.getWriteApi(config.INFLUX_ORG, config.INFLUX_BUCKET, "ms", {
  batchSize: 100,
  flushInterval: 1000,
  maxRetries: 3,
  maxRetryDelay: 10_000,
  minRetryDelay: 500,
});
const queryApi = client.getQueryApi(config.INFLUX_ORG);

const MEASUREMENT = "sensor_readings";

export type SensorName = "temperature" | "humidity" | "brightness" | "occupancy" | "distance";
export const SENSOR_NAMES: readonly SensorName[] = [
  "temperature",
  "humidity",
  "brightness",
  "occupancy",
  "distance",
];

export function isSensorName(value: string): value is SensorName {
  return (SENSOR_NAMES as readonly string[]).includes(value);
}

interface SensorMeta {
  field: string;
  unit: string;
}

const SENSOR_META: Record<SensorName, SensorMeta> = {
  temperature: { field: "temperature", unit: "°C" },
  humidity: { field: "humidity", unit: "%RH" },
  brightness: { field: "brightness", unit: "ADC" },
  occupancy: { field: "occupancy", unit: "bool" },
  distance: { field: "distance_cm", unit: "cm" },
};

export interface HistoryRow {
  time: string;
  value: number;
}

export type HistoryRange = "15m" | "1h" | "6h" | "24h" | "7d";

export const HISTORY_RANGES: readonly HistoryRange[] = ["15m", "1h", "6h", "24h", "7d"];

const RANGE_TO_FLUX: Record<HistoryRange, string> = {
  "15m": "-15m",
  "1h": "-1h",
  "6h": "-6h",
  "24h": "-24h",
  "7d": "-7d",
};

const RANGE_DEFAULT_WINDOW: Record<HistoryRange, string> = {
  "15m": "30s",
  "1h": "1m",
  "6h": "5m",
  "24h": "15m",
  "7d": "1h",
};

export function isHistoryRange(value: string): value is HistoryRange {
  return (HISTORY_RANGES as readonly string[]).includes(value);
}

export function defaultWindow(range: HistoryRange): string {
  return RANGE_DEFAULT_WINDOW[range];
}

const WINDOW_PATTERN = /^\d{1,3}(s|m|h|d)$/;

export function isValidWindow(value: string): boolean {
  return WINDOW_PATTERN.test(value);
}

let flushing = false;
async function flushSoon(): Promise<void> {
  if (flushing) return;
  flushing = true;
  try {
    await writeApi.flush();
  } catch (err) {
    logger.warn({ err }, "InfluxDB write failed - is the stack running?");
  } finally {
    flushing = false;
  }
}

/**
 * Write one merged sensor snapshot as a single point. Failures are logged
 * and never block MQTT ingest (the simulator/hardware must keep flowing).
 */
export function writeSensorSnapshot(snapshot: SensorSnapshot, receivedAt: Date): void {
  try {
    const point = new Point(MEASUREMENT)
      .tag("room", config.ROOM)
      .tag("device_id", snapshot.device_id)
      .timestamp(receivedAt);

    let hasField = false;
    const addFloat = (field: string, value: number | undefined): void => {
      if (typeof value === "number" && Number.isFinite(value)) {
        point.floatField(field, value);
        hasField = true;
      }
    };

    addFloat("temperature", snapshot.temperature);
    addFloat("humidity", snapshot.humidity);
    addFloat("brightness", snapshot.brightness);
    addFloat("distance_cm", snapshot.distance_cm);

    if (typeof snapshot.occupancy === "boolean") {
      point.booleanField("occupancy", snapshot.occupancy);
      hasField = true;
    }

    if (!hasField) return;

    writeApi.writePoint(point);
    void flushSoon();
  } catch (err) {
    logger.warn({ err }, "Could not enqueue InfluxDB point");
  }
}

/**
 * Aggregated history for one sensor. `range` and `window` are validated
 * before they reach Flux (no injection surface).
 */
export async function querySensorHistory(
  sensor: SensorName,
  range: HistoryRange,
  window: string,
): Promise<HistoryRow[]> {
  const meta = SENSOR_META[sensor];
  const flux = `
from(bucket: "${config.INFLUX_BUCKET}")
  |> range(start: ${RANGE_TO_FLUX[range]})
  |> filter(fn: (r) => r._measurement == "${MEASUREMENT}")
  |> filter(fn: (r) => r._field == "${meta.field}")
  |> aggregateWindow(every: ${window}, fn: mean, createEmpty: false)
  |> keep(columns: ["_time", "_value"])
  |> sort(columns: ["_time"])
`;

  const points: HistoryRow[] = [];
  const result = await queryApi.collectRows<{ _time?: string; _value?: unknown }>(flux);
  for (const row of result) {
    if (!row._time) continue;
    const raw = typeof row._value === "number" ? row._value : Number(row._value);
    if (!Number.isFinite(raw)) continue;
    points.push({ time: new Date(row._time).toISOString(), value: Math.round(raw * 100) / 100 });
  }
  return points;
}

export interface SensorStatResult {
  value: number;
  /** When the min/max occurred (null for averages). */
  at: Date | null;
  samples: number;
}

/**
 * min / max / mean of one numeric sensor between two instants. The sensor and
 * function come from fixed allowlists and the instants are ISO strings, so
 * nothing user-typed reaches the Flux text.
 */
export async function querySensorStat(
  sensor: SensorName,
  from: Date,
  to: Date,
  fn: "avg" | "min" | "max",
): Promise<SensorStatResult | null> {
  const meta = SENSOR_META[sensor];
  const base = `
from(bucket: "${config.INFLUX_BUCKET}")
  |> range(start: ${from.toISOString()}, stop: ${to.toISOString()})
  |> filter(fn: (r) => r._measurement == "${MEASUREMENT}")
  |> filter(fn: (r) => r._field == "${meta.field}")
  |> group()`;
  const reducer = fn === "avg" ? "mean()" : fn === "min" ? "min()" : "max()";
  const [aggregate, count] = await Promise.all([
    queryApi.collectRows<{ _time?: string; _value?: unknown }>(`${base}\n  |> ${reducer}`),
    queryApi.collectRows<{ _value?: unknown }>(`${base}\n  |> count()`),
  ]);
  const row = aggregate[0];
  const raw = typeof row?._value === "number" ? row._value : Number(row?._value);
  if (!row || !Number.isFinite(raw)) return null;
  const samples = Number(count[0]?._value ?? 0);
  return {
    value: Math.round(raw * 10) / 10,
    at: fn !== "avg" && row._time ? new Date(row._time) : null,
    samples: Number.isFinite(samples) ? samples : 0,
  };
}

export function sensorUnit(sensor: SensorName): string {
  return SENSOR_META[sensor].unit;
}

export function rangeStart(range: HistoryRange): Date {
  const ms: Record<HistoryRange, number> = {
    "15m": 15 * 60_000,
    "1h": 60 * 60_000,
    "6h": 6 * 60 * 60_000,
    "24h": 24 * 60 * 60_000,
    "7d": 7 * 24 * 60 * 60_000,
  };
  return new Date(Date.now() - ms[range]);
}

export interface SensorSnapshotAt {
  temperature?: number;
  humidity?: number;
  brightness?: number;
  occupancy?: boolean;
  distance_cm?: number;
}

const round = (value: number, digits = 1): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

/**
 * Mean numeric sensor values and last occupancy value around a timestamp.
 * Used by the explainability engine to state what the room was like when an
 * action happened (evidence, not guesses).
 */
export async function querySensorSnapshotAround(
  center: Date,
  windowSeconds = 120,
): Promise<SensorSnapshotAt> {
  const start = new Date(center.getTime() - windowSeconds * 1000).toISOString();
  const stop = new Date(center.getTime() + windowSeconds * 1000).toISOString();
  const result: SensorSnapshotAt = {};

  try {
    const numericRows = await queryApi.collectRows<{ _field?: string; _value?: unknown }>(`
from(bucket: "${config.INFLUX_BUCKET}")
  |> range(start: ${start}, stop: ${stop})
  |> filter(fn: (r) => r._measurement == "${MEASUREMENT}")
  |> filter(fn: (r) => r._field == "temperature" or r._field == "humidity" or r._field == "brightness" or r._field == "distance_cm")
  |> mean()
  |> keep(columns: ["_field", "_value"])
`);
    for (const row of numericRows) {
      const value = typeof row._value === "number" ? row._value : Number(row._value);
      if (!row._field || !Number.isFinite(value)) continue;
      if (row._field === "temperature") result.temperature = round(value);
      else if (row._field === "humidity") result.humidity = round(value);
      else if (row._field === "brightness") result.brightness = Math.round(value);
      else if (row._field === "distance_cm") result.distance_cm = round(value);
    }

    const occupancyRows = await queryApi.collectRows<{ _value?: unknown }>(`
from(bucket: "${config.INFLUX_BUCKET}")
  |> range(start: ${start}, stop: ${stop})
  |> filter(fn: (r) => r._measurement == "${MEASUREMENT}")
  |> filter(fn: (r) => r._field == "occupancy")
  |> last()
  |> keep(columns: ["_value"])
`);
    const occupancy = occupancyRows[0]?._value;
    if (typeof occupancy === "boolean") result.occupancy = occupancy;
    else if (occupancy === "true" || occupancy === "false") result.occupancy = occupancy === "true";
  } catch (err) {
    logger.warn({ err }, "Could not read InfluxDB snapshot for explainability");
  }

  return result;
}

/** Health probe via the HTTP /health endpoint (avoids relying on client internals). */
export async function influxHealth(): Promise<{ ok: boolean; detail?: string }> {
  try {
    const res = await fetch(`${config.INFLUX_URL}/health`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` };
    const body = (await res.json()) as { status?: string };
    return { ok: body.status === "pass", detail: body.status };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function closeInflux(): Promise<void> {
  try {
    await writeApi.close();
  } catch {
    /* ignore */
  }
}
