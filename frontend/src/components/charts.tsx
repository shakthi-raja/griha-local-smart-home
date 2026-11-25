"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { DailyActivityBucketDto, HistoryPointDto } from "@smarthome/shared";
import { formatClock, formatWeekdayShort, cn } from "@/lib/format";

/* --------------------------------------------------------------- helpers */

function useElementWidth<T extends HTMLElement>(fallback = 720) {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(fallback);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width;
      if (next && next > 0) setWidth(Math.round(next));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return { ref, width };
}

function niceDomain(values: number[], tickCount = 4): { min: number; max: number; step: number } {
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    min = 0;
    max = 1;
  }
  if (min === max) {
    const pad = Math.abs(max) * 0.1 || 1;
    min -= pad;
    max += pad;
  }
  const rawStep = (max - min) / tickCount;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const normalized = rawStep / magnitude;
  const multiplier = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10;
  const step = multiplier * magnitude;
  return { min: Math.floor(min / step) * step, max: Math.ceil(max / step) * step, step };
}

function ticksFor(domain: { min: number; max: number; step: number }): number[] {
  const ticks: number[] = [];
  for (let value = domain.min; value <= domain.max + domain.step / 2; value += domain.step) {
    ticks.push(Math.round(value * 100) / 100);
  }
  return ticks;
}

function tickLabel(value: number, step: number): string {
  if (step >= 1) return String(Math.round(value));
  if (step >= 0.1) return value.toFixed(1);
  return value.toFixed(2);
}

function spanLabel(points: HistoryPointDto[]): number {
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) return 0;
  return (new Date(last.time).getTime() - new Date(first.time).getTime()) / 3_600_000;
}

/* -------------------------------------------------------------- sparkline */

export function Sparkline({
  values,
  tone,
  className,
  ariaLabel,
  height = 44,
}: {
  values: number[];
  tone: string;
  className?: string;
  ariaLabel: string;
  height?: number;
}) {
  const gradientId = useId().replace(/:/g, "");
  const width = 160;
  const pad = 3;
  const geometry = useMemo(() => {
    if (values.length < 2) return null;
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min || 1;
    const stepX = (width - pad * 2) / (values.length - 1);
    const points = values.map((value, index) => {
      const x = pad + index * stepX;
      const y = pad + (1 - (value - min) / span) * (height - pad * 2);
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    });
    const line = `M${points.join("L")}`;
    const area = `${line}L${(width - pad).toFixed(2)},${height - pad}L${pad},${height - pad}Z`;
    return { line, area };
  }, [values, height]);

  return (
    <svg
      className={cn("block w-full", className)}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={ariaLabel}
    >
      <defs>
        <linearGradient id={`spark-${gradientId}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" style={{ stopColor: tone, stopOpacity: 0.28 }} />
          <stop offset="100%" style={{ stopColor: tone, stopOpacity: 0 }} />
        </linearGradient>
      </defs>
      {geometry ? (
        <>
          <path d={geometry.area} fill={`url(#spark-${gradientId})`} />
          <path
            d={geometry.line}
            fill="none"
            style={{ stroke: tone }}
            strokeWidth={1.75}
            strokeLinecap="round"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        </>
      ) : null}
    </svg>
  );
}

/* ------------------------------------------------------------- area chart */

export interface AreaChartProps {
  points: HistoryPointDto[];
  unit: string;
  tone: string;
  ariaLabel: string;
  digits?: number;
  height?: number;
  className?: string;
}

export function AreaChart({
  points,
  unit,
  tone,
  ariaLabel,
  digits = 1,
  height = 248,
  className,
}: AreaChartProps) {
  const { ref, width } = useElementWidth<HTMLDivElement>(760);
  const gradientId = useId().replace(/:/g, "");

  const chart = useMemo(() => {
    if (points.length < 2 && width < 80) return null;
    const values = points.map((point) => point.value);
    if (values.length < 2) return null;
    const domain = niceDomain(values);
    const ticks = ticksFor(domain);
    const margin = { top: 14, right: 12, bottom: 26, left: 42 };
    const plotWidth = Math.max(10, width - margin.left - margin.right);
    const plotHeight = Math.max(10, height - margin.top - margin.bottom);
    const xFor = (index: number) => margin.left + (index / (points.length - 1)) * plotWidth;
    const yFor = (value: number) => margin.top + (1 - (value - domain.min) / (domain.max - domain.min)) * plotHeight;
    const coordinates = points.map((point, index) => ({ x: xFor(index), y: yFor(point.value) }));
    const line = coordinates.map((coordinate, index) => `${index === 0 ? "M" : "L"}${coordinate.x.toFixed(2)},${coordinate.y.toFixed(2)}`).join("");
    const area = `${line}L${margin.left + plotWidth},${margin.top + plotHeight}L${margin.left},${margin.top + plotHeight}Z`;
    const span = spanLabel(points);
    const labelIndices = [0, Math.round((points.length - 1) / 3), Math.round(((points.length - 1) * 2) / 3), points.length - 1];
    const xLabels = labelIndices
      .map((index) => points[index])
      .filter((point): point is HistoryPointDto => Boolean(point))
      .map((point) => ({
        x: xFor(points.indexOf(point)),
        label: span > 72 ? formatWeekdayShort(point.time) : span > 26 ? `${formatWeekdayShort(point.time)} ${formatClock(point.time)}` : formatClock(point.time),
      }));
    const last = points[points.length - 1];
    return { domain, ticks, margin, plotWidth, plotHeight, line, area, coordinates, xLabels, last, span };
  }, [points, width, height]);

  return (
    <div ref={ref} className={cn("relative w-full", className)} style={{ height }}>
      {chart ? (
        <svg width={width} height={height} role="img" aria-label={ariaLabel} className="block overflow-visible">
          <defs>
            <linearGradient id={`area-${gradientId}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" style={{ stopColor: tone, stopOpacity: 0.22 }} />
              <stop offset="100%" style={{ stopColor: tone, stopOpacity: 0 }} />
            </linearGradient>
          </defs>
          {chart.ticks.map((tick) => {
            const y = chart.margin.top + (1 - (tick - chart.domain.min) / (chart.domain.max - chart.domain.min)) * chart.plotHeight;
            return (
              <g key={tick}>
                <line
                  x1={chart.margin.left}
                  x2={chart.margin.left + chart.plotWidth}
                  y1={y}
                  y2={y}
                  style={{ stroke: "var(--grid)" }}
                  strokeWidth={1}
                />
                <text
                  x={chart.margin.left - 10}
                  y={y + 3.5}
                  textAnchor="end"
                  className="num"
                  style={{ fill: "var(--subtle)", fontSize: 10 }}
                >
                  {tickLabel(tick, chart.domain.step)}
                </text>
              </g>
            );
          })}
          <path d={chart.area} fill={`url(#area-${gradientId})`} />
          <path d={chart.line} fill="none" style={{ stroke: tone }} strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" />
          {chart.last ? (
            <g>
              <circle
                cx={chart.coordinates[chart.coordinates.length - 1]?.x ?? chart.margin.left}
                cy={chart.coordinates[chart.coordinates.length - 1]?.y ?? chart.margin.top}
                r={3.2}
                style={{ fill: tone, stroke: "var(--panel)" }}
                strokeWidth={2}
              />
            </g>
          ) : null}
          {chart.xLabels.map((label, index) => (
            <text
              key={`${label.x}-${index}`}
              x={label.x}
              y={height - 7}
              textAnchor={index === 0 ? "start" : index === chart.xLabels.length - 1 ? "end" : "middle"}
              className="num"
              style={{ fill: "var(--subtle)", fontSize: 10 }}
            >
              {label.label}
            </text>
          ))}
          <text x={chart.margin.left} y={11} className="num" style={{ fill: "var(--subtle)", fontSize: 10 }}>
            {unit}
          </text>
          {chart.last ? (
            <text
              x={width - chart.margin.right}
              y={chart.margin.top + 10}
              textAnchor="end"
              className="num"
              style={{ fill: tone, fontSize: 13, fontWeight: 500 }}
            >
              {chart.last.value.toFixed(digits)}
              {unit ? ` ${unit}` : ""}
            </text>
          ) : null}
        </svg>
      ) : (
        <div className="flex h-full items-center justify-center text-xs text-subtle">No readings in this range</div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------- bar chart */

export function DailyActivityChart({
  buckets,
  ariaLabel,
  height = 220,
}: {
  buckets: DailyActivityBucketDto[];
  ariaLabel: string;
  height?: number;
}) {
  const { ref, width } = useElementWidth<HTMLDivElement>(760);
  const maxValue = Math.max(1, ...buckets.map((bucket) => Math.max(bucket.actions, bucket.triggers)));
  const domain = niceDomain([0, maxValue], 4);
  const ticks = ticksFor(domain);
  const margin = { top: 12, right: 8, bottom: 26, left: 34 };
  const plotWidth = Math.max(10, width - margin.left - margin.right);
  const plotHeight = Math.max(10, height - margin.top - margin.bottom);
  const slot = plotWidth / Math.max(1, buckets.length);
  const barWidth = Math.min(14, slot * 0.26);
  const yFor = (value: number) => margin.top + (1 - value / domain.max) * plotHeight;

  return (
    <div ref={ref} className="w-full" style={{ height }}>
      <svg width={width} height={height} role="img" aria-label={ariaLabel} className="block">
        {ticks.map((tick) => {
          const y = yFor(tick);
          return (
            <g key={tick}>
              <line x1={margin.left} x2={margin.left + plotWidth} y1={y} y2={y} style={{ stroke: "var(--grid)" }} strokeWidth={1} />
              <text x={margin.left - 8} y={y + 3.5} textAnchor="end" className="num" style={{ fill: "var(--subtle)", fontSize: 10 }}>
                {Math.round(tick)}
              </text>
            </g>
          );
        })}
        {buckets.map((bucket, index) => {
          const center = margin.left + slot * index + slot / 2;
          const actionsHeight = Math.max(2, (bucket.actions / domain.max) * plotHeight);
          const triggersHeight = Math.max(2, (bucket.triggers / domain.max) * plotHeight);
          const gap = 3;
          return (
            <g key={bucket.day}>
              <rect
                x={center - barWidth - gap / 2}
                y={margin.top + plotHeight - actionsHeight}
                width={barWidth}
                height={actionsHeight}
                rx={3}
                style={{ fill: "var(--lamp)" }}
              >
                <title>{`${formatWeekdayShort(bucket.day)}: ${bucket.actions} actions`}</title>
              </rect>
              <rect
                x={center + gap / 2}
                y={margin.top + plotHeight - triggersHeight}
                width={barWidth}
                height={triggersHeight}
                rx={3}
                style={{ fill: "var(--sage)" }}
              >
                <title>{`${formatWeekdayShort(bucket.day)}: ${bucket.triggers} rule triggers`}</title>
              </rect>
              <text
                x={center}
                y={height - 7}
                textAnchor="middle"
                className="num"
                style={{ fill: "var(--subtle)", fontSize: 10 }}
              >
                {formatWeekdayShort(bucket.day)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/* ----------------------------------------------------------------- legend */

export function ChartLegend({ items }: { items: Array<{ label: string; tone: string }> }) {
  return (
    <ul className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
      {items.map((item) => (
        <li key={item.label} className="flex items-center gap-1.5 text-2xs text-muted">
          <span aria-hidden className="h-2 w-2 rounded-sm" style={{ backgroundColor: item.tone }} />
          {item.label}
        </li>
      ))}
    </ul>
  );
}

/* ------------------------------------------------------------ presence */

export function PresenceStrip({ slots, ariaLabel }: { slots: Array<{ time: string; occupied: boolean }>; ariaLabel: string }) {
  return (
    <div role="img" aria-label={ariaLabel} className="flex h-2.5 w-full items-stretch gap-[2px]">
      {slots.map((slot) => (
        <span
          key={slot.time}
          className="flex-1 rounded-[2px]"
          style={{ backgroundColor: slot.occupied ? "var(--iris)" : "var(--line)" }}
          title={`${formatClock(slot.time)} · ${slot.occupied ? "occupied" : "empty"}`}
        />
      ))}
    </div>
  );
}
