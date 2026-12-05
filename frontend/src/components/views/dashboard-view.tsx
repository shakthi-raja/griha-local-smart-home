"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import type { ActionDto, DeviceDto, DeviceName, EventDto, HistoryPointDto } from "@smarthome/shared";
import { ArrowRight, SlidersHorizontal, Sparkles } from "lucide-react";
import { api } from "@/lib/api";
import { useApiData } from "@/lib/use-api";
import { useLiveStream } from "@/lib/use-live-stream";
import type { LiveStreamStatus } from "@/lib/use-live-stream";
import { useToast } from "@/components/ui/toast";
import { Badge, PageHeader, Panel, PanelHeader, RelativeTime, Skeleton, StatusDot } from "@/components/ui";
import { RoomMap } from "@/components/room-map";
import { ActivityFeed, buildActivity, DeviceTile, SensorCard } from "@/components/widgets";
import { DEVICE_LABELS } from "@/lib/mock-data";
import { formatNumber, greetingFor } from "@/lib/format";

/**
 * Polling is now a slow reconciliation fallback for when `/api/stream` is
 * unavailable (backend predates the route) or a live event was missed; the
 * stream normally keeps these queries current without refetching.
 */
const RECONCILE_MS = 60_000;
const ACTION_LIMIT = 10;
const EVENT_LIMIT = 12;

function historyBounds(points: HistoryPointDto[] | undefined): { values: number[]; min: number; max: number; delta: number } | null {
  if (!points || points.length < 2) return null;
  const values = points.map((point) => point.value);
  const first = values[0] ?? 0;
  const last = values[values.length - 1] ?? 0;
  return { values, min: Math.min(...values), max: Math.max(...values), delta: last - first };
}

/** Apply one `device` delta to the REST-loaded device list. */
function patchDevice(previous: DeviceDto[] | undefined, patch: DeviceDto): DeviceDto[] {
  if (!previous) return [patch];
  return previous.map((device) => (device.device === patch.device ? { ...device, ...patch } : device));
}

/** Upsert an `action` delta: new rows go on top, status changes update in place. */
function upsertAction(previous: ActionDto[] | undefined, action: ActionDto): ActionDto[] {
  const list = previous ?? [];
  const index = list.findIndex((item) =>
    action.action_id > 0
      ? item.action_id === action.action_id
      : item.command_id === action.command_id && item.device === action.device,
  );
  let next: ActionDto[];
  if (index === -1) {
    next = [action, ...list];
  } else {
    const existing = list[index];
    // The command POST reply is a thinner copy of the live `action` frame (it
    // does not carry `error_code`). Keep the detail the SSE delta already
    // learned instead of downgrading the row to "error code unknown".
    const merged: ActionDto =
      existing && action.error_code === null
        ? { ...existing, ...action, error_code: existing.error_code }
        : action;
    next = list.map((item, position) => (position === index ? merged : item));
  }
  return next.slice(0, ACTION_LIMIT);
}

/** Prepend an `event` delta, de-duplicating by id (the log is append-only). */
function upsertEvent(previous: EventDto[] | undefined, event: EventDto): EventDto[] {
  const list = previous ?? [];
  const rest = event.event_id > 0 ? list.filter((item) => item.event_id !== event.event_id) : list;
  return [event, ...rest].slice(0, EVENT_LIMIT);
}

/** Unobtrusive connection state: push updates, reconnecting, or polling. */
function LiveIndicator({ status }: { status: LiveStreamStatus }) {
  const live = status === "live";
  const tone = live ? "sage" : status === "paused" ? "straw" : "neutral";
  const label = live ? "Live" : status === "paused" ? "Paused" : status === "connecting" ? "Connecting" : "Polling";
  return (
    <span
      className="inline-flex items-center gap-1.5 text-2xs font-medium text-subtle"
      title={
        live
          ? "Streaming updates from the local server over Server-Sent Events"
          : status === "paused"
            ? "Live stream paused while this tab is hidden"
            : "No live stream — refreshing from the REST API every 60 s"
      }
    >
      <StatusDot tone={tone} pulse={live} />
      {label}
    </span>
  );
}

export function DashboardView() {
  const { show: showToast } = useToast();
  const [greeting, setGreeting] = useState("Welcome back");
  const [pending, setPending] = useState<DeviceName[]>([]);

  const devicesQuery = useApiData("dashboard-devices", () => api.devices(), { refreshMs: RECONCILE_MS });
  const latestQuery = useApiData("dashboard-latest", () => api.latestSensors(), { refreshMs: RECONCILE_MS });
  const actionsQuery = useApiData("dashboard-actions", () => api.actions(ACTION_LIMIT), { refreshMs: RECONCILE_MS });
  const eventsQuery = useApiData("dashboard-events", () => api.events(EVENT_LIMIT), { refreshMs: RECONCILE_MS });
  const temperatureHistory = useApiData("dashboard-history-temp", () => api.sensorHistory("temperature", "24h", "5m"));
  const humidityHistory = useApiData("dashboard-history-humidity", () => api.sensorHistory("humidity", "24h", "5m"));
  const brightnessHistory = useApiData("dashboard-history-brightness", () => api.sensorHistory("brightness", "24h", "5m"));

  useEffect(() => {
    setGreeting(greetingFor(new Date()));
  }, []);

  const devices = devicesQuery.data ?? [];
  const latest = latestQuery.data;
  const actions = actionsQuery.data ?? [];
  const events = eventsQuery.data ?? [];

  const { setData: setDevices } = devicesQuery;
  const { setData: setActions } = actionsQuery;
  const { setData: setLatest } = latestQuery;
  const { setData: setEvents } = eventsQuery;

  // One live connection: the opening `snapshot` overwrites state after every
  // reconnect, then deltas patch it in place — no refetch, no loading flicker.
  const live = useLiveStream({
    onSnapshot: (snapshot) => {
      setDevices(snapshot.devices);
      setLatest(snapshot.sensors);
      setActions(snapshot.actions.slice(0, ACTION_LIMIT));
      setEvents(snapshot.events.slice(0, EVENT_LIMIT));
    },
    onDevice: (device) => setDevices((previous) => patchDevice(previous, device)),
    onSensors: (sensors) => setLatest(sensors),
    onAction: (action) => setActions((previous) => upsertAction(previous, action)),
    onEvent: (event) => setEvents((previous) => upsertEvent(previous, event)),
  });

  const occupancy = latest?.occupancy ?? devices.length > 0;
  const onlineCount = devices.filter((device) => device.state === "ON").length;

  const toggleDevice = useCallback(
    async (target: DeviceDto) => {
      const next = target.state === "ON" ? "OFF" : "ON";
      setPending((previous) => [...previous, target.device]);
      setDevices((previous) =>
        previous?.map((device) => (device.device === target.device ? { ...device, state: next } : device)),
      );
      try {
        const result = await api.sendCommand(target.device, next, "manual");
        // The SSE `action` delta for this command usually lands before the
        // request resolves; upsert by action id so the REST reply patches that
        // row instead of adding a second copy (which produced duplicate
        // `action-<id>` feed keys).
        setActions((previous) => upsertAction(previous, result.data));
        showToast(`${target.name} switched ${next === "ON" ? "on" : "off"}`, "success");
      } finally {
        setPending((previous) => previous.filter((device) => device !== target.device));
      }
    },
    [setActions, setDevices, showToast],
  );

  const toggleFromMap = useCallback(
    (device: DeviceName) => {
      const target = devices.find((item) => item.device === device);
      if (target) void toggleDevice(target);
    },
    [devices, toggleDevice],
  );

  const temperature = historyBounds(temperatureHistory.data?.points);
  const humidity = historyBounds(humidityHistory.data?.points);
  const brightness = historyBounds(brightnessHistory.data?.points);

  // Presence strip from the motion events the backend already returns
  // (the history endpoint only covers numeric sensors).
  const presence = useMemo(() => {
    if (events.length === 0) return null;
    const motionEvents = events
      .filter((event: EventDto) => event.event_type === "motion")
      .slice()
      .sort((a, b) => new Date(a.occurred_at).getTime() - new Date(b.occurred_at).getTime());
    const step = 15 * 60_000;
    const count = 48;
    const end = Date.now();
    const slots: Array<{ time: string; occupied: boolean }> = [];
    let occupied = false;
    let cursor = 0;
    for (let index = 0; index < count; index += 1) {
      const time = end - (count - 1 - index) * step;
      while (cursor < motionEvents.length && new Date(motionEvents[cursor]?.occurred_at ?? 0).getTime() <= time) {
        const payload = motionEvents[cursor]?.payload as { value?: unknown } | undefined;
        if (typeof payload?.value === "boolean") occupied = payload.value;
        cursor += 1;
      }
      slots.push({ time: new Date(time).toISOString(), occupied });
    }
    return slots;
  }, [events]);

  const lastMotion = useMemo(() => {
    const motion = events.find((event) => event.event_type === "motion" && event.description.toLowerCase().includes("detected"));
    return motion?.occurred_at ?? null;
  }, [events]);

  const activity = useMemo(() => buildActivity(actions, events, DEVICE_LABELS), [actions, events]);
  const latestDecision = useMemo<ActionDto | undefined>(() => actions.find((action) => action.rule_name !== null), [actions]);
  const devicesLoading = devicesQuery.loading && !devicesQuery.data;
  const sensorsLoading = latestQuery.loading && !latestQuery.data;
  const activityLoading = (actionsQuery.loading && !actionsQuery.data) || (eventsQuery.loading && !eventsQuery.data);

  const conditionLine = useMemo(() => {
    if (!latest) return "Live conditions, device state and recent decisions — all served from the computer in this room.";
    const temperatureText = latest.temperature === null ? null : `${formatNumber(latest.temperature)} °C`;
    const occupancyText = latest.occupancy ? "and the room is occupied" : "and the room is empty";
    const deviceText = onlineCount === 0 ? "all devices are off" : `${onlineCount} of ${devices.length} devices on`;
    return temperatureText ? `It is ${temperatureText} ${occupancyText}; ${deviceText}.` : `The ${occupancyText}; ${deviceText}.`;
  }, [devices.length, latest, onlineCount]);

  return (
    <div className="animate-fade-up">
      <PageHeader
        title={
          <span suppressHydrationWarning>
            {greeting}
            <span className="text-[color:var(--subtle)]">.</span>
          </span>
        }
        lead={conditionLine}
      >
        <LiveIndicator status={live.status} />
        <Link href="/devices" className="btn-quiet">
          <SlidersHorizontal className="h-4 w-4" strokeWidth={1.9} aria-hidden />
          Devices
        </Link>
        <Link href="/assistant" className="btn-primary">
          <Sparkles className="h-4 w-4" strokeWidth={1.9} aria-hidden />
          Ask the assistant
        </Link>
      </PageHeader>

      {latest?.stale ? (
        <div className="mb-4 flex items-center gap-2 rounded-lg border border-line bg-raised px-3.5 py-2 text-xs text-muted">
          <StatusDot tone="clay" />
          The last sensor snapshot is more than five minutes old — showing the most recent readings.
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <Panel className="flex flex-col overflow-hidden lg:col-span-7">
          <PanelHeader
            title="The room right now"
            subtitle="Tap a lamp or the fan in the plan to switch it"
            action={
              <Badge tone={occupancy ? "iris" : "neutral"}>
                <StatusDot tone={occupancy ? "iris" : "neutral"} pulse={occupancy} />
                {occupancy ? "Occupied" : "Empty"}
              </Badge>
            }
          />
          {devicesLoading ? (
            <div className="px-5 pb-5 pt-2">
              <Skeleton className="aspect-[680/430] w-full rounded-xl" />
            </div>
          ) : (
            <RoomMap devices={devices} pending={pending} occupancy={occupancy} onToggle={toggleFromMap} />
          )}

          {latestDecision ? (
            <div className="mt-auto flex flex-wrap items-center gap-3 border-t border-line bg-bg-soft px-5 py-3">
              <div className="min-w-0 flex-1">
                <p className="text-2xs text-subtle">Latest automation decision</p>
                <p className="mt-0.5 truncate text-xs text-fg">
                  {DEVICE_LABELS[latestDecision.device as DeviceName] ?? latestDecision.device} switched{" "}
                  {latestDecision.new_state.toLowerCase()} · {latestDecision.rule_name} ·{" "}
                  <RelativeTime iso={latestDecision.requested_at} />
                </p>
              </div>
              <Link href="/explainability" className="btn-ghost shrink-0 px-2 text-xs">
                Why
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={2} aria-hidden />
              </Link>
            </div>
          ) : null}
        </Panel>

        <Panel className="flex flex-col lg:col-span-5">
          <PanelHeader
            title="Recent activity"
            subtitle="Device actions and sensor events, newest first"
            action={
              <Link href="/analytics" className="text-2xs font-semibold text-[color:var(--lamp)] underline-offset-4 hover:underline">
                History
              </Link>
            }
          />
          <ActivityFeed items={activity} loading={activityLoading} />
        </Panel>
      </div>

      <section aria-labelledby="sensors-heading" className="mt-6">
        <div className="mb-3 flex items-end justify-between gap-3">
          <h2 id="sensors-heading" className="text-sm font-semibold tracking-[-0.01em] text-fg">
            Room sensors
          </h2>
          <span className="text-2xs text-subtle">showing the last 24 hours</span>
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <SensorCard
            sensor="temperature"
            loading={sensorsLoading}
            value={latest?.temperature === null || latest?.temperature === undefined ? null : formatNumber(latest.temperature)}
            unit="°C"
            values={temperature?.values}
            minMax={temperature ? { min: temperature.min, max: temperature.max } : null}
            delta={temperature?.delta ?? null}
            status={latest?.temperature == null ? undefined : latest.temperature > 28 ? "Warm" : latest.temperature < 22 ? "Cool" : "Comfortable"}
            footLeft="DHT22 · wall"
            footRight={temperature ? `${formatNumber(temperature.min, 0)}–${formatNumber(temperature.max, 0)} °C` : undefined}
          />
          <SensorCard
            sensor="humidity"
            loading={sensorsLoading}
            value={latest?.humidity === null || latest?.humidity === undefined ? null : formatNumber(latest.humidity, 0)}
            unit="%"
            values={humidity?.values}
            minMax={humidity ? { min: humidity.min, max: humidity.max } : null}
            delta={humidity?.delta ?? null}
            status={latest?.humidity == null ? undefined : latest.humidity > 65 ? "Humid" : latest.humidity < 40 ? "Dry" : "Comfortable"}
            footLeft="DHT22 · wall"
            footRight={humidity ? `${formatNumber(humidity.min, 0)}–${formatNumber(humidity.max, 0)} %` : undefined}
          />
          <SensorCard
            sensor="brightness"
            loading={sensorsLoading}
            value={latest?.brightness === null || latest?.brightness === undefined ? null : formatNumber(latest.brightness, 0)}
            unit="ADC"
            values={brightness?.values}
            minMax={brightness ? { min: brightness.min, max: brightness.max } : null}
            status={latest?.brightness == null ? undefined : latest.brightness < 200 ? "Lamp-lit" : latest.brightness < 450 ? "Daylit" : "Bright"}
            footLeft="LDR · window"
            footRight={brightness ? `${formatNumber(brightness.min, 0)}–${formatNumber(brightness.max, 0)} ADC` : undefined}
          />
          <SensorCard
            sensor="occupancy"
            loading={sensorsLoading}
            value={occupancy ? "Occupied" : "Empty"}
            presence={presence}
            status={occupancy ? "Motion" : "Quiet"}
            footLeft={lastMotion ? <>last motion <RelativeTime iso={lastMotion} /></> : "last motion unknown"}
            footRight="12 h presence"
          />
        </div>
      </section>

      <section aria-labelledby="devices-heading" className="mt-6">
        <div className="mb-3 flex items-end justify-between gap-3">
          <h2 id="devices-heading" className="text-sm font-semibold tracking-[-0.01em] text-fg">
            Devices
          </h2>
          <Link href="/devices" className="text-2xs font-semibold text-[color:var(--lamp)] underline-offset-4 hover:underline">
            Manage all
          </Link>
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {devicesLoading
            ? [0, 1, 2, 3].map((row) => <Skeleton key={row} className="h-[7.25rem] w-full rounded-panel" />)
            : devices.map((device) => (
                <DeviceTile
                  key={device.device}
                  device={device}
                  pending={pending.includes(device.device)}
                  lastAction={actions.find((action) => action.device === device.device)}
                  onToggle={(target) => void toggleDevice(target)}
                />
              ))}
        </div>
      </section>
    </div>
  );
}
