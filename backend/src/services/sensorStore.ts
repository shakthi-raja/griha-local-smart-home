import type { SensorLatestDto, SensorSnapshot } from "@smarthome/shared";
import { config } from "../config";

export interface SensorState {
  temperature: number | null;
  humidity: number | null;
  brightness: number | null;
  occupancy: boolean | null;
  distance_cm: number | null;
  /** Server clock of the last accepted snapshot. */
  updatedAt: Date | null;
  sourceDevice: string | null;
}

/**
 * In-memory merged view of the room's sensor snapshot. ESP32 #1 publishes
 * partial snapshots; a missing field means "unchanged". This store is the
 * fast path for the API and the automation engine; InfluxDB keeps history.
 */
class SensorStore {
  private state: SensorState = {
    temperature: null,
    humidity: null,
    brightness: null,
    occupancy: null,
    distance_cm: null,
    updatedAt: null,
    sourceDevice: null,
  };

  apply(snapshot: SensorSnapshot): SensorState {
    if (typeof snapshot.temperature === "number" && Number.isFinite(snapshot.temperature)) {
      this.state.temperature = snapshot.temperature;
    }
    if (typeof snapshot.humidity === "number" && Number.isFinite(snapshot.humidity)) {
      this.state.humidity = snapshot.humidity;
    }
    if (typeof snapshot.brightness === "number" && Number.isFinite(snapshot.brightness)) {
      this.state.brightness = snapshot.brightness;
    }
    if (typeof snapshot.occupancy === "boolean") {
      this.state.occupancy = snapshot.occupancy;
    }
    if (typeof snapshot.distance_cm === "number" && Number.isFinite(snapshot.distance_cm)) {
      this.state.distance_cm = snapshot.distance_cm;
    }
    this.state.updatedAt = new Date();
    this.state.sourceDevice = snapshot.device_id ?? this.state.sourceDevice;
    return this.get();
  }

  /** Explicit occupancy update coming from a PIR motion event. */
  setOccupancy(occupancy: boolean): void {
    this.state.occupancy = occupancy;
    this.state.updatedAt = new Date();
  }

  get(): SensorState {
    return { ...this.state };
  }

  isStale(): boolean {
    if (!this.state.updatedAt) return true;
    const ageMs = Date.now() - this.state.updatedAt.getTime();
    return ageMs > config.SENSOR_STALE_SECONDS * 1000;
  }

  toDto(): SensorLatestDto {
    const stale = this.isStale();
    return {
      temperature: this.state.temperature,
      humidity: this.state.humidity,
      brightness: this.state.brightness,
      occupancy: this.state.occupancy,
      distance_cm: this.state.distance_cm,
      updated_at: this.state.updatedAt?.toISOString() ?? null,
      stale,
      source_device: this.state.sourceDevice,
    };
  }
}

export const sensorStore = new SensorStore();
