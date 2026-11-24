/**
 * Seed InfluxDB with realistic sensor history so the analytics screens and
 * the Grafana dashboard look good before real hardware exists.
 *
 *   pnpm --filter @smarthome/api seed:influx            # append 48h
 *   SEED_RESET=1 ... seed:influx                        # wipe sensor_readings first
 *   SEED_HOURS=72 ... seed:influx                       # custom window
 */
import { InfluxDB, Point } from "@influxdata/influxdb-client";
import { config } from "../config";

const hours = Number(process.env.SEED_HOURS ?? 48);
const reset = process.env.SEED_RESET === "1";
const MEASUREMENT = "sensor_readings";

const client = new InfluxDB({ url: config.INFLUX_URL, token: config.INFLUX_TOKEN });
const writeApi = client.getWriteApi(config.INFLUX_ORG, config.INFLUX_BUCKET, "ms", {
  batchSize: 2000,
  flushInterval: 2000,
  maxRetries: 3,
});

const round1 = (value: number): number => Math.round(value * 10) / 10;

async function deleteExisting(): Promise<void> {
  const response = await fetch(
    `${config.INFLUX_URL}/api/v2/delete?org=${encodeURIComponent(config.INFLUX_ORG)}&bucket=${encodeURIComponent(config.INFLUX_BUCKET)}`,
    {
      method: "POST",
      headers: {
        Authorization: `Token ${config.INFLUX_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        start: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
        stop: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        predicate: `_measurement="${MEASUREMENT}"`,
      }),
    },
  );
  if (!response.ok) {
    throw new Error(`InfluxDB delete failed: HTTP ${response.status} ${await response.text()}`);
  }
  console.log("  existing sensor_readings deleted");
}

async function main(): Promise<void> {
  if (reset) await deleteExisting();

  const now = Date.now();
  const points: Point[] = [];
  const minutes = hours * 60;

  for (let index = minutes; index >= 0; index -= 1) {
    const ts = new Date(now - index * 60_000);
    const hour = ts.getHours() + ts.getMinutes() / 60;

    // Daily temperature curve: cool at night, peaks mid-afternoon.
    const daily = Math.sin(((hour - 9) / 24) * Math.PI * 2);
    const temperature = round1(27.2 + 3.4 * daily + (Math.sin(index / 11) + Math.cos(index / 7)) * 0.25);
    const humidity = round1(62 - 10 * daily + Math.sin(index / 9) * 2.5);

    // Brightness: daylight curve plus a dim "evening lamp" period.
    const daylight = Math.max(0, Math.sin(((hour - 6) / 12) * Math.PI));
    const evening = hour >= 19 || hour < 1 ? 45 + Math.sin(index / 5) * 15 : 0;
    const brightness = Math.round(Math.max(3, 780 * daylight * daylight + evening + Math.sin(index / 3) * 8));

    // Occupancy: morning and evening activity windows.
    const activeWindow =
      (hour >= 7.5 && hour <= 9.5) || (hour >= 18 && hour <= 23.5) || (hour >= 12 && hour <= 13.5);
    const occupancy = activeWindow ? Math.sin(index / 8) > -0.55 : Math.sin(index / 5) > 0.92;
    const distance = occupancy ? round1(60 + Math.abs(Math.sin(index / 4)) * 190) : round1(260 + Math.abs(Math.sin(index / 6)) * 90);

    const point = new Point(MEASUREMENT)
      .tag("room", config.ROOM)
      .tag("device_id", "esp32_sensor_01")
      .timestamp(ts)
      .floatField("temperature", temperature)
      .floatField("humidity", humidity)
      .floatField("brightness", brightness)
      .booleanField("occupancy", occupancy)
      .floatField("distance_cm", distance);
    points.push(point);

    if (points.length >= 500) {
      writeApi.writePoints(points.splice(0, points.length));
    }
  }
  if (points.length > 0) writeApi.writePoints(points);
  await writeApi.flush();
  await writeApi.close();

  console.log(`  wrote ${minutes + 1} minute points (${hours}h) to ${config.INFLUX_BUCKET}/${MEASUREMENT}`);
  console.log("  open Grafana: http://localhost:3001");
}

main().catch((err: unknown) => {
  console.error("Failed to seed InfluxDB:", err);
  process.exit(1);
});
