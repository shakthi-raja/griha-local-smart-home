"use client";

import { useCallback, useMemo, useState } from "react";
import type { ActionDto, DeviceDto, DeviceName, DeviceState } from "@smarthome/shared";
import {
  Cpu,
  Fan,
  Lightbulb,
  Moon,
  Power,
  PowerOff,
  RadioTower,
  Wifi,
} from "lucide-react";
import { api } from "@/lib/api";
import { useApiData } from "@/lib/use-api";
import { useLiveStream } from "@/lib/use-live-stream";
import type { LiveStreamStatus } from "@/lib/use-live-stream";
import { useToast } from "@/components/ui/toast";
import {
  Badge,
  PageHeader,
  Panel,
  PanelHeader,
  RelativeTime,
  Skeleton,
  Spinner,
  StatusDot,
  Switch,
} from "@/components/ui";
import { cn } from "@/lib/format";

interface Scene {
  id: string;
  label: string;
  description: string;
  icon: typeof Lightbulb;
  targets: Array<{ device: DeviceName; state: DeviceState }>;
  toast: string;
}

const SCENES: Scene[] = [
  {
    id: "lights-on",
    label: "All lights on",
    description: "Ceiling, desk and ambient",
    icon: Lightbulb,
    targets: [
      { device: "light1", state: "ON" },
      { device: "light2", state: "ON" },
      { device: "light3", state: "ON" },
    ],
    toast: "All three lights switched on",
  },
  {
    id: "lights-off",
    label: "All lights off",
    description: "Keep the fan as it is",
    icon: PowerOff,
    targets: [
      { device: "light1", state: "OFF" },
      { device: "light2", state: "OFF" },
      { device: "light3", state: "OFF" },
    ],
    toast: "All three lights switched off",
  },
  {
    id: "bedtime",
    label: "Bedtime",
    description: "Everything off, room quiet",
    icon: Moon,
    targets: [
      { device: "light1", state: "OFF" },
      { device: "light2", state: "OFF" },
      { device: "light3", state: "OFF" },
      { device: "fan", state: "OFF" },
    ],
    toast: "Room switched off for the night",
  },
];

/**
 * Polling is now a slow reconciliation fallback for when `/api/stream` is
 * unavailable (backend predates the route) or a live event was missed.
 */
const RECONCILE_MS = 60_000;
const ACTION_LIMIT = 12;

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
  const next =
    index === -1 ? [action, ...list] : list.map((item, position) => (position === index ? action : item));
  return next.slice(0, ACTION_LIMIT);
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

export function DevicesView() {
  const { show: showToast } = useToast();
  const [pending, setPending] = useState<DeviceName[]>([]);
  const [activeScene, setActiveScene] = useState<string | null>(null);

  const devicesQuery = useApiData("devices-list", () => api.devices(), { refreshMs: RECONCILE_MS });
  const actionsQuery = useApiData("devices-actions", () => api.actions(ACTION_LIMIT), { refreshMs: RECONCILE_MS });
  const latestQuery = useApiData("devices-latest", () => api.latestSensors(), { refreshMs: RECONCILE_MS });

  const { setData: setDevices } = devicesQuery;
  const { setData: setActions } = actionsQuery;
  const { setData: setLatest } = latestQuery;

  // One live connection: the opening `snapshot` overwrites state after every
  // reconnect, then deltas patch it in place — no refetch, no loading flicker.
  const live = useLiveStream({
    onSnapshot: (snapshot) => {
      setDevices(snapshot.devices);
      setLatest(snapshot.sensors);
      setActions(snapshot.actions.slice(0, ACTION_LIMIT));
    },
    onDevice: (device) => setDevices((previous) => patchDevice(previous, device)),
    onSensors: (sensors) => setLatest(sensors),
    onAction: (action) => setActions((previous) => upsertAction(previous, action)),
  });

  const devices = devicesQuery.data ?? [];
  const actions = actionsQuery.data ?? [];
  const latest = latestQuery.data;
  const loading = devicesQuery.loading && !devicesQuery.data;

  const lastActionByDevice = useMemo(() => {
    const map: Partial<Record<DeviceName, ActionDto>> = {};
    for (const action of actions) {
      if (!map[action.device as DeviceName]) map[action.device as DeviceName] = action;
    }
    return map;
  }, [actions]);

  const applyState = useCallback(
    (updates: Array<{ device: DeviceName; state: DeviceState }>) => {
      setDevices((previous) =>
        previous?.map((device) => {
          const update = updates.find((item) => item.device === device.device);
          return update ? { ...device, state: update.state } : device;
        }),
      );
    },
    [setDevices],
  );

  const pushActions = useCallback(
    (results: ActionDto[]) => {
      // The live `action` delta carries the same ids, so upsert each result
      // instead of blindly prepending — duplicated action ids rendered as
      // duplicate rows (and duplicate keys in feeds built from them).
      setActions((previous) =>
        results.reduceRight<ActionDto[]>((list, action) => upsertAction(list, action), previous ?? []),
      );
    },
    [setActions],
  );

  const toggleDevice = useCallback(
    async (device: DeviceDto) => {
      const next: DeviceState = device.state === "ON" ? "OFF" : "ON";
      setPending((previous) => [...previous, device.device]);
      applyState([{ device: device.device, state: next }]);
      try {
        const result = await api.sendCommand(device.device, next, "manual");
        pushActions([result.data]);
        showToast(`${device.name} switched ${next === "ON" ? "on" : "off"}`, "success");
      } finally {
        setPending((previous) => previous.filter((item) => item !== device.device));
      }
    },
    [applyState, pushActions, showToast],
  );

  const runScene = useCallback(
    async (scene: Scene) => {
      setActiveScene(scene.id);
      setPending((previous) => [...new Set([...previous, ...scene.targets.map((target) => target.device)])]);
      applyState(scene.targets);
      try {
        const results = await Promise.all(
          scene.targets.map((target) => api.sendCommand(target.device, target.state, "manual")),
        );
        pushActions(results.map((result) => result.data));
        showToast(scene.toast, "success");
      } finally {
        setActiveScene(null);
        setPending([]);
      }
    },
    [applyState, pushActions, showToast],
  );

  const sensorBoardOnline = Boolean(latest && !latest.stale);
  const controlBoardOnline = devices.length > 0 && devices.every((device) => device.online);
  const lastCommand = actions[0];

  return (
    <div className="animate-fade-up">
      <PageHeader
        title="Devices"
        lead="Three lights and a ceiling fan on the local MQTT broker. Commands are published by the server and acknowledged by the ESP32 — each command is marked “sent” until the board confirms it."
      >
        <LiveIndicator status={live.status} />
      </PageHeader>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <Panel className="lg:col-span-7">
          <PanelHeader title="Quick scenes" subtitle="Several commands in one tap — every change is still logged individually" />
          <div className="grid grid-cols-3 gap-2 px-5 pb-5 pt-2 sm:gap-3">
            {SCENES.map((scene) => {
              const Icon = scene.icon;
              const busy = activeScene === scene.id;
              return (
                <button
                  key={scene.id}
                  type="button"
                  disabled={activeScene !== null || loading}
                  onClick={() => void runScene(scene)}
                  className={cn(
                    "group flex flex-col items-start gap-2 rounded-xl border border-line bg-bg-soft p-3 text-left transition-colors duration-150 sm:p-3.5",
                    "hover:border-[color:var(--line-strong)] hover:bg-raised disabled:cursor-not-allowed disabled:opacity-50",
                  )}
                >
                  <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-line text-[color:var(--lamp)]">
                    {busy ? <Spinner /> : <Icon className="h-4 w-4" strokeWidth={1.9} aria-hidden />}
                  </span>
                  <span className="text-xs font-semibold text-fg sm:text-sm">{scene.label}</span>
                  <span className="hidden text-2xs leading-4 text-subtle sm:block">{scene.description}</span>
                </button>
              );
            })}
          </div>
        </Panel>

        <Panel className="lg:col-span-5">
          <PanelHeader title="Hardware" subtitle="Two ESP32 boards on the local hotspot" />
          <ul className="divide-y divide-line px-5 pb-2">
            <li className="flex items-center gap-3 py-3.5">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line text-[color:var(--iris)]">
                <RadioTower className="h-[18px] w-[18px]" strokeWidth={1.8} aria-hidden />
              </span>
              <div className="min-w-0 flex-1">
                <p className="num text-xs font-medium text-fg">esp32_sensor_01</p>
                <p className="mt-0.5 text-2xs text-subtle">DHT22 · LDR · PIR · ultrasonic</p>
              </div>
              <div className="text-right">
                <span className="flex items-center justify-end gap-1.5 text-2xs font-medium" style={{ color: sensorBoardOnline ? "var(--sage)" : "var(--clay)" }}>
                  <StatusDot tone={sensorBoardOnline ? "sage" : "clay"} pulse={sensorBoardOnline} />
                  {sensorBoardOnline ? "online" : "no data"}
                </span>
                <p className="mt-1 text-2xs text-subtle">
                  {latest?.updated_at ? <RelativeTime iso={latest.updated_at} /> : "waiting"}
                </p>
              </div>
            </li>
            <li className="flex items-center gap-3 py-3.5">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line text-[color:var(--lamp)]">
                <Cpu className="h-[18px] w-[18px]" strokeWidth={1.8} aria-hidden />
              </span>
              <div className="min-w-0 flex-1">
                <p className="num text-xs font-medium text-fg">esp32_control_01</p>
                <p className="mt-0.5 text-2xs text-subtle">3 lights · fan · touch · gesture</p>
              </div>
              <div className="text-right">
                <span className="flex items-center justify-end gap-1.5 text-2xs font-medium" style={{ color: controlBoardOnline ? "var(--sage)" : "var(--clay)" }}>
                  <StatusDot tone={controlBoardOnline ? "sage" : "clay"} pulse={controlBoardOnline} />
                  {controlBoardOnline ? "online" : "offline"}
                </span>
                <p className="mt-1 text-2xs text-subtle">
                  {lastCommand ? <RelativeTime iso={lastCommand.executed_at ?? lastCommand.requested_at} /> : "no commands"}
                </p>
              </div>
            </li>
          </ul>
          <p className="flex items-center gap-2 border-t border-line px-5 py-3 text-2xs text-subtle">
            <Wifi className="h-3.5 w-3.5 text-[color:var(--sage)]" strokeWidth={1.8} aria-hidden />
            Broker: <span className="num">localhost:1883</span> · no cloud path
          </p>
        </Panel>
      </div>

      <section aria-labelledby="device-list-heading" className="mt-6">
        <div className="mb-3 flex items-end justify-between gap-3">
          <h2 id="device-list-heading" className="text-sm font-semibold tracking-[-0.01em] text-fg">
            All devices
          </h2>
          {pending.length > 0 ? (
            <span className="flex items-center gap-1.5 text-2xs text-muted">
              <Spinner className="h-3 w-3" />
              waiting for acknowledgement…
            </span>
          ) : (
            <span className="text-2xs text-subtle">commands are acknowledged in under a second</span>
          )}
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {loading
            ? [0, 1, 2, 3].map((row) => <Skeleton key={row} className="h-56 w-full rounded-panel" />)
            : devices.map((device) => {
                const on = device.state === "ON";
                const lastAction = lastActionByDevice[device.device];
                const Icon = device.type === "fan" ? Fan : Lightbulb;
                const accent = device.type === "fan" ? "var(--sage)" : "var(--lamp)";
                return (
                  <article key={device.device} className="panel flex flex-col">
                    <div className="flex items-start justify-between gap-3 px-5 pb-3 pt-4">
                      <div className="flex min-w-0 items-center gap-3">
                        <span
                          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border"
                          style={{
                            borderColor: on ? `color-mix(in srgb, ${accent} 45%, transparent)` : "var(--line)",
                            backgroundColor: on ? `color-mix(in srgb, ${accent} 13%, transparent)` : "var(--bg-soft)",
                            color: on ? accent : "var(--subtle)",
                          }}
                        >
                          <Icon
                            className={cn("h-5 w-5", on && device.type === "fan" && "animate-spin-slow")}
                            strokeWidth={1.8}
                            aria-hidden
                          />
                        </span>
                        <div className="min-w-0">
                          <h3 className="truncate text-[0.95rem] font-semibold text-fg">{device.name}</h3>
                          <p className="mt-0.5 text-2xs text-subtle">
                            {device.type === "light" ? "Light" : "Fan"} · <span className="num">{device.device}</span>
                          </p>
                        </div>
                      </div>
                      <div className="flex flex-col items-end gap-1.5">
                        <Switch
                          checked={on}
                          pending={pending.includes(device.device)}
                          onChange={() => void toggleDevice(device)}
                          label={`Switch ${device.name} ${on ? "off" : "on"}`}
                        />
                        <span className="text-2xs font-medium" style={{ color: on ? accent : "var(--subtle)" }}>
                          {on ? "On" : "Off"}
                        </span>
                      </div>
                    </div>

                    <dl className="mx-5 grid grid-cols-2 gap-x-4 gap-y-3 border-t border-line pb-4 pt-3 text-xs">
                      <div>
                        <dt className="text-2xs text-subtle">Controlled by</dt>
                        <dd className="mt-0.5 text-fg">
                          <span className="num">{device.controller}</span>
                        </dd>
                      </div>
                      <div>
                        <dt className="text-2xs text-subtle">Last seen</dt>
                        <dd className="mt-0.5 text-fg">
                          <RelativeTime iso={device.last_seen_at} />
                        </dd>
                      </div>
                      <div>
                        <dt className="text-2xs text-subtle">Last change</dt>
                        <dd className="mt-0.5 text-fg">
                          {lastAction ? <RelativeTime iso={lastAction.executed_at ?? lastAction.requested_at} /> : "—"}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-2xs text-subtle">Source</dt>
                        <dd className="mt-0.5 text-fg">
                          {lastAction?.rule_name ? (
                            <Badge tone="sage">{lastAction.rule_name}</Badge>
                          ) : lastAction ? (
                            <span className="capitalize">{lastAction.triggered_by}</span>
                          ) : (
                            "—"
                          )}
                        </dd>
                      </div>
                    </dl>

                    {lastAction?.reason ? (
                      <p className="mx-5 mb-4 border-t border-line pt-3 text-2xs leading-4 text-subtle">
                        <span className="font-semibold text-muted">Why: </span>
                        {lastAction.reason}
                      </p>
                    ) : (
                      <p className="mx-5 mb-4 border-t border-line pt-3 text-2xs leading-4 text-subtle">
                        No commands recorded for this device yet.
                      </p>
                    )}
                  </article>
                );
              })}
        </div>
      </section>

      <p className="mt-5 flex items-center gap-2 text-2xs text-subtle">
        <Power className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden />
        A switch click sends one command. If the board does not acknowledge within a few seconds, the command is
        marked “not confirmed” instead of pretending it worked.
      </p>
    </div>
  );
}
