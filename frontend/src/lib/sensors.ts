import type {
  SensorHistoryDto,
  SensorLatestDto,
  SensorType,
} from "@smarthome/shared";

export type DisplaySensor = Exclude<SensorType, "distance">;

export interface SensorMeta {
  key: DisplaySensor;
  label: string;
  shortLabel: string;
  unit: string;
  digits: number;
  /** CSS variable name for the sensor's series colour. */
  tone: string;
  description: string;
}

export const SENSOR_META: Record<DisplaySensor, SensorMeta> = {
  temperature: {
    key: "temperature",
    label: "Temperature",
    shortLabel: "Temp",
    unit: "°C",
    digits: 1,
    tone: "var(--lamp)",
    description: "DHT22 · wall mounted",
  },
  humidity: {
    key: "humidity",
    label: "Humidity",
    shortLabel: "Humidity",
    unit: "%",
    digits: 0,
    tone: "var(--sage)",
    description: "DHT22 · wall mounted",
  },
  brightness: {
    key: "brightness",
    label: "Raw Brightness",
    shortLabel: "Light",
    unit: "ADC",
    digits: 0,
    tone: "var(--straw)",
    description: "LDR · raw ADC 0–4095, not calibrated lux",
  },
  occupancy: {
    key: "occupancy",
    label: "Occupancy",
    shortLabel: "Occupancy",
    unit: "",
    digits: 0,
    tone: "var(--iris)",
    description: "PIR · ceiling corner",
  },
};

export type HistoryRange = "15m" | "1h" | "6h" | "24h" | "48h" | "7d";

export const HISTORY_RANGE_META: Record<HistoryRange, { label: string; window: string; points: string }> = {
  "15m": { label: "15 min", window: "1m", points: "1 min" },
  "1h": { label: "1 hour", window: "5m", points: "5 min" },
  "6h": { label: "6 hours", window: "5m", points: "5 min" },
  "24h": { label: "24 hours", window: "5m", points: "5 min" },
  "48h": { label: "48 hours", window: "10m", points: "10 min" },
  "7d": { label: "7 days", window: "1h", points: "1 hour" },
};

export function historyValue(points: SensorHistoryDto["points"], index: number): number | undefined {
  const point = points[index];
  return point?.value;
}
