"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import type { ActionDto, DeviceDto, EventDto } from "@smarthome/shared";
import type { DeviceName } from "@smarthome/shared";
import {
  ArrowDownRight,
  ArrowUpRight,
  Check,
  Fan,
  Footprints,
  Hand,
  Lightbulb,
  Minus,
  Radio,
  Thermometer,
  Droplets,
  Sun,
  Waves,
  Workflow,
  Zap,
} from "lucide-react";
import type { Thermometer as ThermometerIcon } from "lucide-react";
import { Sparkline, PresenceStrip } from "@/components/charts";
import { RelativeTime, Skeleton, StatusDot, Switch } from "@/components/ui";
import type { Tone } from "@/components/ui";
import { SENSOR_META } from "@/lib/sensors";
import type { PresenceSlot } from "@/lib/mock-data";
import { cn, formatNumber } from "@/lib/format";

type IconComponent = typeof ThermometerIcon;

/* -------------------------------------------------------------- sensors */

const SENSOR_ICONS: Record<string, IconComponent> = {
  temperature: Thermometer,
  humidity: Droplets,
  brightness: Sun,
  occupancy: Footprints,
};

export function SensorCard({
  sensor,
  value,
  unit,
  values,
  minMax,
  status,
  delta,
  footLeft,
  footRight,
  presence,
  loading = false,
}: {
  sensor: "temperature" | "humidity" | "brightness" | "occupancy";
  value: string | null;
  unit?: string;
  values?: number[];
  minMax?: { min: number; max: number } | null;
  status?: string;
  delta?: number | null;
  footLeft?: ReactNode;
  footRight?: ReactNode;
  presence?: PresenceSlot[] | null;
  loading?: boolean;
}) {
  const meta = SENSOR_META[sensor];
  const Icon = SENSOR_ICONS[sensor] ?? Radio;
  const deltaTone = delta === null || delta === undefined || Math.abs(delta) < 0.15 ? "text-subtle" : delta > 0 ? "text-[color:var(--lamp)]" : "text-[color:var(--sage)]";
  const DeltaIcon = delta === null || delta === undefined || Math.abs(delta) < 0.15 ? Minus : delta > 0 ? ArrowUpRight : ArrowDownRight;

  return (
    <article className="panel flex flex-col gap-3 px-4 pb-3.5 pt-4">
      <header className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          <Icon className="h-3.5 w-3.5" style={{ color: meta.tone }} strokeWidth={2} aria-hidden />
          <h2 className="text-xs font-semibold text-muted">{meta.label}</h2>
        </div>
        {status ? (
          <span className="flex items-center gap-1.5 text-2xs text-subtle">
            <StatusDot tone={sensor === "occupancy" ? "iris" : "sage"} />
            {status}
          </span>
        ) : null}
      </header>

      {loading ? (
        <>
          <Skeleton className="h-8 w-24" />
          <Skeleton className="h-11 w-full" />
        </>
      ) : (
        <>
          <div className="flex items-baseline gap-1.5">
            <span className="num text-[1.75rem] font-medium leading-none tracking-[-0.03em] text-fg">
              {value ?? "—"}
            </span>
            {unit ? <span className="num text-xs text-muted">{unit}</span> : null}
            {delta !== null && delta !== undefined ? (
              <span className={cn("ml-auto flex items-center gap-0.5 text-2xs font-medium", deltaTone)}>
                <DeltaIcon className="h-3 w-3" strokeWidth={2.2} aria-hidden />
                {Math.abs(delta).toFixed(1)}
              </span>
            ) : null}
          </div>

          {sensor === "occupancy" && presence ? (
            <PresenceStrip
              slots={presence}
              ariaLabel={`Presence over the last 12 hours: ${presence.filter((slot) => slot.occupied).length * 15} minutes occupied.`}
            />
          ) : values && values.length > 1 ? (
            <Sparkline
              values={values}
              tone={meta.tone}
              ariaLabel={`${meta.label} over the last 24 hours, from ${minMax ? Math.round(minMax.min) : ""} to ${minMax ? Math.round(minMax.max) : ""} ${meta.unit}`}
            />
          ) : (
            <div className="h-11" />
          )}

          <footer className="flex items-center justify-between gap-2 border-t border-line pt-2 text-2xs text-subtle">
            <span>{footLeft ?? meta.description}</span>
            <span>{footRight ?? (minMax ? `${formatNumber(minMax.min, 0)}–${formatNumber(minMax.max, 0)} ${meta.unit}` : null)}</span>
          </footer>
        </>
      )}
    </article>
  );
}

/* -------------------------------------------------------------- devices */

const DEVICE_ICONS: Record<DeviceName, IconComponent> = {
  light1: Lightbulb,
  light2: Lightbulb,
  light3: Lightbulb,
  fan: Fan,
};

export function DeviceTile({
  device,
  pending,
  lastAction,
  onToggle,
  className,
}: {
  device: DeviceDto;
  pending: boolean;
  lastAction?: ActionDto;
  onToggle: (device: DeviceDto) => void;
  className?: string;
}) {
  const on = device.state === "ON";
  const Icon = DEVICE_ICONS[device.device];
  const accent = device.type === "light" ? "var(--lamp)" : "var(--sage)";

  return (
    <article className={cn("panel flex flex-col gap-3 px-4 pb-3 pt-4", className)}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-colors duration-200"
            style={{
              borderColor: on ? `color-mix(in srgb, ${accent} 45%, transparent)` : "var(--line)",
              backgroundColor: on ? `color-mix(in srgb, ${accent} 14%, transparent)` : "transparent",
              color: on ? accent : "var(--subtle)",
            }}
          >
            <Icon
              className={cn("h-[18px] w-[18px]", on && device.type === "fan" && "animate-spin-slow")}
              strokeWidth={1.8}
              aria-hidden
            />
          </span>
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-fg">{device.name}</h2>
            <p className="mt-0.5 flex items-center gap-1.5 text-2xs text-subtle">
              <StatusDot tone={device.online ? "sage" : "clay"} />
              {device.online ? "online" : "offline"} · {device.controller}
            </p>
          </div>
        </div>
        <Switch
          checked={on}
          onChange={() => onToggle(device)}
          pending={pending}
          label={`Switch ${device.name} ${on ? "off" : "on"}`}
        />
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-line pt-2 text-2xs text-subtle">
        <span className="flex items-center gap-1.5 font-medium" style={{ color: on ? accent : undefined }}>
          <span aria-hidden className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: on ? accent : "var(--line-strong)" }} />
          {on ? "On" : "Off"}
          {lastAction?.rule_name ? <span className="font-normal text-subtle">· {lastAction.rule_name}</span> : null}
        </span>
        <span className="flex items-center gap-1">
          {lastAction ? <RelativeTime iso={lastAction.executed_at ?? lastAction.requested_at} /> : "no actions yet"}
        </span>
      </div>
      <span className="sr-only" aria-live="polite">
        {device.name} is {on ? "on" : "off"}
      </span>
    </article>
  );
}

/* ------------------------------------------------------------- activity */

export type ActivityKind =
  | "action"
  | "motion"
  | "touch"
  | "gesture"
  | "system"
  | "command"
  | "automation"
  | "sensor"
  | "ack"
  | "override";

export interface ActivityItem {
  id: string;
  time: string;
  title: string;
  detail: string;
  kind: ActivityKind;
  tone: Tone;
  status?: string;
  /** Machine-readable failure code, e.g. "DEVICE_OFFLINE" for an offline board. */
  errorCode?: string | null;
}

const ACTIVITY_ICONS: Record<ActivityKind, IconComponent> = {
  action: Zap,
  automation: Workflow,
  motion: Footprints,
  touch: Hand,
  gesture: Waves,
  system: Radio,
  command: Zap,
  sensor: Radio,
  ack: Check,
  override: Hand,
};

function eventKind(type: EventDto["event_type"]): ActivityKind {
  if (type === "device_status" || type === "system") return "system";
  if (type === "command") return "command";
  if (type === "motion" || type === "touch" || type === "gesture" || type === "automation") return type;
  return "system";
}

export function buildActivity(actions: ActionDto[], events: EventDto[], deviceNames: Record<string, string>): ActivityItem[] {
  const actionItems: ActivityItem[] = actions.slice(0, 8).map((action) => ({
    id: `action-${action.action_id}`,
    time: action.executed_at ?? action.requested_at,
    title: `${deviceNames[action.device] ?? action.device} switched ${action.new_state.toLowerCase()}`,
    detail: action.rule_name ? `Automation · ${action.rule_name}` : action.triggered_by === "llm" ? "Assistant · local" : "Manual control",
    kind: action.rule_name ? "automation" : "action",
    tone: action.execution_status === "TIMEOUT" || action.execution_status === "ERROR" ? "clay" : action.rule_name ? "sage" : "lamp",
    status: action.execution_status,
    errorCode: action.error_code,
  }));

  // Command/ack/automation events duplicate the action rows above; the feed
  // keeps the sensor and lifecycle events people care about.
  const visibleEvents = events.filter(
    (event) =>
      event.event_type !== "command" &&
      event.event_type !== "ack" &&
      event.event_type !== "automation" &&
      !(event.event_type === "device_status" && event.source === "backend"),
  );
  const eventItems: ActivityItem[] = visibleEvents.slice(0, 8).map((event) => ({
    id: `event-${event.event_id}`,
    time: event.occurred_at,
    title: event.description,
    detail:
      event.event_type === "motion"
        ? "Sensor · PIR"
        : event.event_type === "touch"
          ? "Control board · touch"
          : event.event_type === "gesture"
            ? "Control board · gesture"
            : event.event_type === "automation"
              ? "Automation engine"
              : event.event_type === "command"
                ? "MQTT command"
                : "System",
    kind: eventKind(event.event_type),
    tone:
      event.event_type === "motion"
        ? "iris"
        : event.event_type === "touch" || event.event_type === "gesture"
          ? "sky"
          : event.event_type === "command"
            ? "clay"
            : event.event_type === "ack"
              ? "sage"
              : event.event_type === "sensor"
                ? "iris"
                : "neutral",
  }));

  // The REST snapshot, the live `action` delta and the optimistic command
  // result can briefly describe the same row (and reconnects can replay an
  // older snapshot), so de-duplicate by feed id before capping the list.
  const feed = [...actionItems, ...eventItems].sort(
    (a, b) => new Date(b.time).getTime() - new Date(a.time).getTime(),
  );
  const byId = new Map<string, ActivityItem>();
  for (const item of feed) {
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  return [...byId.values()].slice(0, 8);
}

export function ActivityFeed({ items, loading }: { items: ActivityItem[]; loading: boolean }) {
  if (loading) {
    return (
      <ul className="divide-y divide-line px-5 pb-2">
        {[0, 1, 2, 3, 4, 5].map((row) => (
          <li key={row} className="flex items-center gap-3 py-3">
            <Skeleton className="h-7 w-7 rounded-full" />
            <div className="flex-1 space-y-1.5">
              <Skeleton className="h-3 w-2/3" />
              <Skeleton className="h-2.5 w-1/3" />
            </div>
            <Skeleton className="h-2.5 w-8" />
          </li>
        ))}
      </ul>
    );
  }

  if (items.length === 0) {
    return (
      <div className="px-5 py-10 text-center">
        <p className="text-sm font-medium text-fg">Nothing has happened yet</p>
        <p className="mt-1 text-xs text-subtle">Switch a light on, or let a rule fire — every decision is logged here.</p>
      </div>
    );
  }

  return (
    <ul className="divide-y divide-line px-5 pb-2">
      {items.map((item) => {
        const Icon = ACTIVITY_ICONS[item.kind] ?? Zap;
        return (
          <li key={item.id} className="flex items-start gap-3 py-3">
            <span
              className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border"
              style={{
                borderColor: `color-mix(in srgb, var(--${item.tone === "neutral" ? "line-strong" : item.tone}) 45%, transparent)`,
                color: item.tone === "neutral" ? "var(--muted)" : `var(--${item.tone})`,
              }}
            >
              <Icon className="h-3.5 w-3.5" strokeWidth={1.9} aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-xs leading-5 text-fg">{item.title}</p>
              <p className="text-2xs text-subtle">
                {item.detail}
                {item.status === "TIMEOUT" ? (item.errorCode === "DEVICE_OFFLINE" ? " · board offline" : " · not confirmed") : ""}
              </p>
            </div>
            <RelativeTime iso={item.time} className="num shrink-0 pt-0.5 text-2xs text-subtle" />
          </li>
        );
      })}
    </ul>
  );
}

/* ---------------------------------------------------------- small pieces */

export function EmptyRow({ children }: { children: ReactNode }) {
  return <p className="px-5 py-6 text-xs text-subtle">{children}</p>;
}

export function InlineLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className="text-2xs font-semibold text-[color:var(--lamp)] underline-offset-4 hover:underline">
      {children}
    </Link>
  );
}
