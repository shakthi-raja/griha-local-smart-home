"use client";

import { useMemo, useState } from "react";
import type { DeviceDto } from "@smarthome/shared";
import type { DeviceName } from "@smarthome/shared";
import { cn } from "@/lib/format";

interface RoomMapProps {
  devices: DeviceDto[];
  pending: DeviceName[];
  occupancy: boolean;
  onToggle: (device: DeviceName) => void;
  onOpenDevicesHref?: string;
}

interface Point {
  x: number;
  y: number;
}

const LAMPS: Record<"light1" | "light2" | "light3", Point & { pool: number; label: string; labelY: number }> = {
  light1: { x: 340, y: 200, pool: 158, label: "ceiling", labelY: 232 },
  light2: { x: 520, y: 96, pool: 104, label: "desk lamp", labelY: 126 },
  light3: { x: 236, y: 304, pool: 96, label: "ambient", labelY: 334 },
};

const FAN = { x: 350, y: 300 };
const PERSON = { x: 432, y: 368 };

function LampGlyph({ active, pending, focused }: { active: boolean; pending: boolean; focused: boolean }) {
  const tone = active ? "var(--lamp)" : "var(--line-strong)";
  return (
    <>
      {focused ? <circle r={26} fill="none" style={{ stroke: "var(--lamp)" }} strokeWidth={1.5} strokeDasharray="3 3" /> : null}
      {pending ? (
        <circle r={22} fill="none" style={{ stroke: "var(--lamp)" }} strokeWidth={1.5} className="animate-pulse-dot" />
      ) : null}
      <circle r={14} style={{ fill: active ? "color-mix(in srgb, var(--lamp) 20%, transparent)" : "transparent", stroke: tone }} strokeWidth={1.5} />
      <circle r={6.5} style={{ fill: active ? "var(--lamp)" : "var(--bg-soft)", stroke: tone }} strokeWidth={1.5} />
      {active ? (
        <g style={{ stroke: "var(--lamp)" }} strokeWidth={1.5} strokeLinecap="round" opacity={0.8}>
          <line x1="0" y1="-20" x2="0" y2="-25" />
          <line x1="14.1" y1="-14.1" x2="17.7" y2="-17.7" />
          <line x1="20" y1="0" x2="25" y2="0" />
          <line x1="-14.1" y1="-14.1" x2="-17.7" y2="-17.7" />
          <line x1="-20" y1="0" x2="-25" y2="0" />
          <line x1="-14.1" y1="14.1" x2="-17.7" y2="17.7" />
        </g>
      ) : null}
    </>
  );
}

function FanGlyph({ active }: { active: boolean }) {
  const tone = active ? "var(--sage)" : "var(--line-strong)";
  return (
    <>
      <g
        className={cn(active && "animate-spin-slow")}
        style={{ transformBox: "fill-box", transformOrigin: "center" }}
      >
        {[0, 120, 240].map((rotation) => (
          <path
            key={rotation}
            d="M0 0 C 10 -6, 20 -24, 4 -30 C -2 -21, -5 -10, 0 0 Z"
            transform={`rotate(${rotation}) translate(0 0)`}
            style={{ fill: active ? "color-mix(in srgb, var(--sage) 22%, transparent)" : "transparent", stroke: tone }}
            strokeWidth={1.4}
            strokeLinejoin="round"
          />
        ))}
      </g>
      <circle r={15} fill="none" style={{ stroke: tone }} strokeWidth={1.4} />
      <circle r={4.5} style={{ fill: active ? "var(--sage)" : "var(--bg-soft)", stroke: tone }} strokeWidth={1.3} />
    </>
  );
}

/** Crisp top-down plan of the room. Doubles as a control surface for the demo. */
export function RoomMap({ devices, pending, occupancy, onToggle }: RoomMapProps) {
  const [focused, setFocused] = useState<DeviceName | null>(null);
  const deviceMap = useMemo(() => {
    const map: Partial<Record<DeviceName, DeviceDto>> = {};
    for (const device of devices) map[device.device] = device;
    return map;
  }, [devices]);

  const lampOn = (device: DeviceName) => deviceMap[device]?.state === "ON";
  const isPending = (device: DeviceName) => pending.includes(device);
  const lightsOn = (["light1", "light2", "light3"] as const).filter((device) => lampOn(device)).length;

  const controlProps = (device: DeviceName) => ({
    role: "button" as const,
    tabIndex: 0,
    "aria-pressed": lampOn(device),
    "aria-label": `${deviceMap[device]?.name ?? device} is ${lampOn(device) ? "on" : "off"}. Activate to switch it.`,
    className: "room-control",
    onFocus: () => setFocused(device),
    onBlur: () => setFocused(null),
    onClick: () => onToggle(device),
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        onToggle(device);
      }
    },
  });

  return (
    <div className="relative">
      <svg
        viewBox="0 0 680 430"
        role="group"
        aria-label="Top-down plan of Room 1. Lamps and the fan can be switched from here."
        className="room-svg block w-full select-none"
      >
        <defs>
          <radialGradient id="pool-warm">
            <stop offset="0%" style={{ stopColor: "var(--lamp)", stopOpacity: 0.34 }} />
            <stop offset="55%" style={{ stopColor: "var(--lamp)", stopOpacity: 0.13 }} />
            <stop offset="100%" style={{ stopColor: "var(--lamp)", stopOpacity: 0 }} />
          </radialGradient>
          <clipPath id="room-clip">
            <rect x="13" y="13" width="654" height="404" rx="6" />
          </clipPath>
          <pattern id="rug-hatch" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="10" style={{ stroke: "var(--line)" }} strokeWidth="1.4" />
          </pattern>
        </defs>

        {/* floor */}
        <rect x="13" y="13" width="654" height="404" rx="6" style={{ fill: "var(--bg-soft)" }} />

        <g clipPath="url(#room-clip)">
          {/* light pools sit under everything else except the walls */}
          {(["light1", "light2", "light3"] as const).map((device) => {
            const lamp = LAMPS[device];
            return (
              <circle
                key={device}
                cx={lamp.x}
                cy={lamp.y}
                r={lamp.pool}
                fill="url(#pool-warm)"
                className="transition-opacity duration-500"
                style={{ opacity: lampOn(device) ? 1 : 0 }}
              />
            );
          })}

          {/* rug under the fan */}
          <g opacity={0.75}>
            <rect x="252" y="240" width="200" height="152" rx="16" style={{ fill: "var(--panel)" }} />
            <rect x="252" y="240" width="200" height="152" rx="16" style={{ fill: "url(#rug-hatch)", stroke: "var(--line-strong)" }} strokeWidth="1.2" />
            <rect x="266" y="254" width="172" height="124" rx="10" fill="none" style={{ stroke: "var(--line)" }} strokeWidth="1" />
          </g>

          {/* bed */}
          <g>
            <rect x="34" y="252" width="176" height="136" rx="10" style={{ fill: "var(--panel)", stroke: "var(--line-strong)" }} strokeWidth="1.4" />
            <rect x="44" y="262" width="30" height="116" rx="8" style={{ fill: "transparent", stroke: "var(--line)" }} strokeWidth="1.2" />
            <path d="M74 262 V378" style={{ stroke: "var(--line)" }} strokeWidth="1.2" />
            <path d="M96 262 H204 M96 300 H204 M96 338 H204 M96 378 H204" style={{ stroke: "var(--grid)" }} strokeWidth="1" />
          </g>
          <text x="122" y="410" textAnchor="middle" className="room-detail" style={{ fill: "var(--subtle)", fontSize: 10 }}>
            bed
          </text>

          {/* side table */}
          <rect x="218" y="276" width="44" height="66" rx="5" style={{ fill: "var(--panel)", stroke: "var(--line-strong)" }} strokeWidth="1.3" />

          {/* desk + chair */}
          <g>
            <rect x="488" y="40" width="164" height="66" rx="6" style={{ fill: "var(--panel)", stroke: "var(--line-strong)" }} strokeWidth="1.4" />
            <rect x="540" y="50" width="64" height="32" rx="3" style={{ fill: "transparent", stroke: "var(--line)" }} strokeWidth="1.2" />
            <circle cx="566" cy="136" r="21" style={{ fill: "transparent", stroke: "var(--line-strong)" }} strokeWidth="1.3" />
            <path d="M566 157 V170" style={{ stroke: "var(--line-strong)" }} strokeWidth="1.3" />
          </g>
          <text x="570" y="196" textAnchor="middle" className="room-detail" style={{ fill: "var(--subtle)", fontSize: 10 }}>
            desk
          </text>

          {/* sensor + control boards */}
          <g>
            <rect x="256" y="22" width="80" height="19" rx="4" style={{ fill: "var(--panel)", stroke: "var(--line-strong)" }} strokeWidth="1.2" />
            <text x="296" y="35" textAnchor="middle" className="room-detail" style={{ fill: "var(--muted)", fontSize: 9 }}>
              sensor board
            </text>
            <circle cx="62" cy="44" r="5.5" style={{ fill: "var(--raised)", stroke: "var(--iris)" }} strokeWidth="1.4" />
            <text x="62" y="66" textAnchor="middle" className="room-detail" style={{ fill: "var(--subtle)", fontSize: 9 }}>
              PIR
            </text>
            <circle cx="640" cy="236" r="5.5" style={{ fill: "var(--raised)", stroke: "var(--straw)" }} strokeWidth="1.4" />
            <text x="640" y="258" textAnchor="middle" className="room-detail" style={{ fill: "var(--subtle)", fontSize: 9 }}>
              light
            </text>
            <rect x="548" y="384" width="96" height="19" rx="4" style={{ fill: "var(--panel)", stroke: "var(--line-strong)" }} strokeWidth="1.2" />
            <text x="596" y="397" textAnchor="middle" className="room-detail" style={{ fill: "var(--muted)", fontSize: 9 }}>
              control board
            </text>
          </g>

          {/* occupancy marker */}
          <g>
            <circle
              cx={PERSON.x}
              cy={PERSON.y}
              r={30}
              fill="none"
              style={{ stroke: occupancy ? "var(--iris)" : "var(--line-strong)" }}
              strokeWidth={1.2}
              strokeDasharray="4 4"
              opacity={occupancy ? 0.8 : 0.5}
            />
            <circle cx={PERSON.x} cy={PERSON.y} r={7} style={{ fill: occupancy ? "var(--iris)" : "var(--bg-soft)", stroke: occupancy ? "var(--iris)" : "var(--line-strong)" }} strokeWidth={1.4} />
            <text x={PERSON.x} y={PERSON.y + 48} textAnchor="middle" className="room-detail" style={{ fill: "var(--subtle)", fontSize: 9 }}>
              {occupancy ? "occupied" : "empty"}
            </text>
          </g>

          {/* fan */}
          <g {...controlProps("fan")} transform={`translate(${FAN.x} ${FAN.y})`} aria-pressed={lampOn("fan")} className="room-control">
            {focused === "fan" ? <circle r={42} fill="none" style={{ stroke: "var(--sage)" }} strokeWidth={1.5} strokeDasharray="3 3" /> : null}
            {isPending("fan") ? <circle r={38} fill="none" style={{ stroke: "var(--sage)" }} strokeWidth={1.5} className="animate-pulse-dot" /> : null}
            <circle r={38} fill="transparent" />
            <FanGlyph active={lampOn("fan")} />
            <text y={60} textAnchor="middle" className="room-detail room-key" style={{ fill: lampOn("fan") ? "var(--sage)" : "var(--subtle)", fontSize: 11 }}>
              fan
            </text>
          </g>

          {/* lamps */}
          {(["light1", "light2", "light3"] as const).map((device) => {
            const lamp = LAMPS[device];
            return (
              <g key={device} {...controlProps(device)} transform={`translate(${lamp.x} ${lamp.y})`} aria-pressed={lampOn(device)} className="room-control">
                <circle r={34} fill="transparent" />
                <LampGlyph active={lampOn(device)} pending={isPending(device)} focused={focused === device} />
                <text y={lamp.labelY - lamp.y} textAnchor="middle" className="room-detail room-key" style={{ fill: lampOn(device) ? "var(--lamp)" : "var(--subtle)", fontSize: 11 }}>
                  {lamp.label}
                </text>
              </g>
            );
          })}
        </g>

        {/* walls drawn last so they sit above the light wash */}
        <g fill="none" strokeLinecap="round">
          <path
            className="room-wall"
            d="M13 418 V13 H667 V418 H372 M308 418 H13"
            style={{ stroke: "var(--line-strong)" }}
            strokeWidth={2.6}
          />
          <path d="M308 418 A64 64 0 0 1 372 418" style={{ stroke: "var(--line-strong)" }} strokeWidth={1} strokeDasharray="3 4" opacity={0.7} />
          <path d="M308 418 L308 354" style={{ stroke: "var(--line-strong)" }} strokeWidth={1.2} opacity={0.5} />
          <path d="M667 128 H661 M667 214 H661" style={{ stroke: "var(--sage)" }} strokeWidth={2} opacity={0.7} />
          <path d="M664 128 V214" style={{ stroke: "var(--sage)" }} strokeWidth={2} opacity={0.5} />
        </g>
      </svg>

      <div className="flex flex-wrap items-center justify-between gap-2 px-5 pb-4 pt-1">
        <p className="text-2xs text-subtle">
          Tap a lamp or the fan to switch it. {lightsOn} of 3 lights on · fan {lampOn("fan") ? "running" : "off"}.
        </p>
        <div className="flex items-center gap-3 text-2xs text-subtle">
          <span className="flex items-center gap-1.5">
            <span aria-hidden className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: "var(--lamp)" }} />
            light
          </span>
          <span className="flex items-center gap-1.5">
            <span aria-hidden className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: "var(--sage)" }} />
            airflow
          </span>
        </div>
      </div>
    </div>
  );
}
