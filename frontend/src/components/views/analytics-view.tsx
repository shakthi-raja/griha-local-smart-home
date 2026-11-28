"use client";

import { useMemo, useState } from "react";
import type { DeviceName } from "@smarthome/shared";
import {
  Activity,
  ArrowUpRight,
  Database,
  ExternalLink,
  Fan,
  Lightbulb,
  Server,
  Workflow,
  Zap,
} from "lucide-react";
import { api, GRAFANA_URL } from "@/lib/api";
import { useApiData } from "@/lib/use-api";
import { AreaChart, ChartLegend, DailyActivityChart } from "@/components/charts";
import {
  Badge,
  EmptyState,
  PageHeader,
  Panel,
  PanelHeader,
  Segmented,
  Skeleton,
  SourceBadge,
  StatusDot,
} from "@/components/ui";
import type { Tone } from "@/components/ui";
import { DEVICE_LABELS } from "@/lib/mock-data";
import { SENSOR_META } from "@/lib/sensors";
import type { HistoryRange } from "@/lib/sensors";
import { average, cn, formatNumber, formatOnTime, formatUptime } from "@/lib/format";

type ChartSensor = "temperature" | "humidity" | "brightness";

const SENSOR_TABS: Array<{ value: ChartSensor; label: string }> = [
  { value: "temperature", label: "Temperature" },
  { value: "humidity", label: "Humidity" },
  { value: "brightness", label: "Raw Brightness" },
];

const RANGE_TABS: Array<{ value: HistoryRange; label: string }> = [
  { value: "24h", label: "24 h" },
  { value: "48h", label: "48 h" },
  { value: "7d", label: "7 days" },
];

function StatCard({
  label,
  value,
  unit,
  hint,
  icon: Icon,
}: {
  label: string;
  value: string;
  unit?: string;
  hint: string;
  icon: typeof Activity;
}) {
  return (
    <div className="panel px-4 py-3.5">
      <div className="flex items-center justify-between gap-2">
        <p className="text-2xs font-medium text-subtle">{label}</p>
        <Icon className="h-3.5 w-3.5 text-[color:var(--subtle)]" strokeWidth={1.8} aria-hidden />
      </div>
      <p className="mt-2 flex items-baseline gap-1">
        <span className="num text-2xl font-medium leading-7 tracking-[-0.03em] text-fg">{value}</span>
        {unit ? <span className="num text-xs text-muted">{unit}</span> : null}
      </p>
      <p className="mt-1 text-2xs leading-4 text-subtle">{hint}</p>
    </div>
  );
}

export function AnalyticsView() {
  const [sensor, setSensor] = useState<ChartSensor>("temperature");
  const [range, setRange] = useState<HistoryRange>("24h");

  const history = useApiData(
    `analytics-${sensor}-${range}`,
    () => api.sensorHistory(sensor, range, range === "7d" ? "1h" : range === "48h" ? "10m" : "5m"),
  );
  const activity = useApiData("analytics-activity", () => api.activity(7));
  const usage = useApiData("analytics-usage", () => api.deviceUsage(7));
  const health = useApiData("analytics-health", () => api.health());
  const latest = useApiData("analytics-latest", () => api.latestSensors());

  const meta = SENSOR_META[sensor];
  const points = history.data?.points ?? [];
  const values = useMemo(() => points.map((point) => point.value), [points]);
  const chartStats = useMemo(() => {
    if (points.length === 0) return null;
    const current = values[values.length - 1] ?? 0;
    return {
      current,
      average: average(values),
      min: Math.min(...values),
      max: Math.max(...values),
    };
  }, [points, values]);

  const buckets = activity.data ?? [];
  const usageRows = usage.data ?? [];
  const totalActions = buckets.reduce((sum, bucket) => sum + bucket.actions, 0);
  const totalTriggers = buckets.reduce((sum, bucket) => sum + bucket.triggers, 0);
  const fan = usageRows.find((row) => row.device === "fan");
  const maxOnSeconds = Math.max(1, ...usageRows.map((row) => row.total_on_seconds));
  const busiestDay = buckets.reduce((best, bucket) => (bucket.actions > best.actions ? bucket : best), buckets[0] ?? { day: "", actions: 0, triggers: 0 } as (typeof buckets)[number]);
  const dayLabel = (day: string): string => {
    if (!day) return "—";
    const date = new Date(`${day}T12:00:00`);
    return date.toLocaleDateString("en-GB", { weekday: "long" });
  };

  const sensorsLoading = history.loading && !history.data;
  const activityLoading = activity.loading && !activity.data;
  const usageLoading = usage.loading && !usage.data;

  return (
    <div className="animate-fade-up">
      <PageHeader
        title="Analytics"
        lead="History from the local InfluxDB bucket and the action log in MySQL. Everything here is computed from data that never leaves this machine."
      >
        <SourceBadge source={history.source ?? activity.source} />
      </PageHeader>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatCard
          label="Actions this week"
          value={activityLoading ? "—" : String(totalActions)}
          hint={`${totalTriggers} fired by automations`}
          icon={Zap}
        />
        <StatCard
          label="Automation triggers"
          value={activityLoading ? "—" : String(totalTriggers)}
          hint="Rules matching live sensor data"
          icon={Workflow}
        />
        <StatCard
          label="Fan run time"
          value={usageLoading || !fan ? "—" : formatOnTime(fan.total_on_seconds)}
          hint="Last 7 days · action log"
          icon={Fan}
        />
        <StatCard
          label="Local server uptime"
          value={health.data ? formatUptime(health.data.uptime_s) : "—"}
          hint={health.data ? `${health.data.version} · no cloud` : "checking the stack"}
          icon={Server}
        />
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-12">
        <Panel className="lg:col-span-8">
          <PanelHeader
            title="Sensor history"
            subtitle={history.data ? `InfluxDB · ${SENSOR_META[sensor].label.toLowerCase()} · ${range} at ${range === "7d" ? "1 hour" : range === "48h" ? "10 minute" : "5 minute"} resolution` : "InfluxDB history"}
            action={<Segmented options={RANGE_TABS} value={range} onChange={(value) => setRange(value)} label="History range" />}
          />
          <div className="flex flex-wrap items-center justify-between gap-3 px-5 pt-2">
            <Segmented
              options={SENSOR_TABS.map((tab) => ({ value: tab.value, label: SENSOR_META[tab.value].label }))}
              value={sensor}
              onChange={(value) => setSensor(value)}
              label="Sensor"
            />
            <div className="flex items-center gap-4 text-2xs text-subtle">
              {chartStats ? (
                <>
                  <span>
                    min <span className="num text-fg">{formatNumber(chartStats.min, meta.digits)}</span>
                  </span>
                  <span>
                    avg <span className="num text-fg">{formatNumber(chartStats.average, meta.digits)}</span>
                  </span>
                  <span>
                    max <span className="num text-fg">{formatNumber(chartStats.max, meta.digits)}</span>
                  </span>
                  <span>
                    now{" "}
                    <span className="num font-medium" style={{ color: meta.tone }}>
                      {formatNumber(chartStats.current, meta.digits)} {meta.unit}
                    </span>
                  </span>
                </>
              ) : null}
            </div>
          </div>
          <div className="px-4 pb-3 pt-2">
            {sensorsLoading ? (
              <Skeleton className="h-[248px] w-full" />
            ) : points.length > 1 ? (
              <AreaChart
                points={points}
                unit={meta.unit}
                tone={meta.tone}
                digits={meta.digits}
                ariaLabel={`${meta.label} history over ${range}, from ${formatNumber(chartStats?.min ?? null, meta.digits)} to ${formatNumber(chartStats?.max ?? null, meta.digits)} ${meta.unit}`}
              />
            ) : (
              <EmptyState
                icon={<Database className="h-5 w-5" />}
                title="No readings in this range"
                description="The simulator or hardware has not published data for this window yet. Switching the range usually helps."
              />
            )}
          </div>
          <p className="border-t border-line px-5 py-2.5 text-2xs text-subtle">
            Aggregate window chosen for the range so charts stay readable; raw samples remain in InfluxDB.
          </p>
        </Panel>

        <Panel className="lg:col-span-4">
          <PanelHeader title="Device usage" subtitle="7 days · on/off counts from the action log" />
          {usageLoading ? (
            <div className="space-y-4 px-5 pb-5 pt-2">
              {[0, 1, 2, 3].map((row) => (
                <Skeleton key={row} className="h-10 w-full" />
              ))}
            </div>
          ) : usageRows.length === 0 ? (
            <EmptyState icon={<Lightbulb className="h-5 w-5" />} title="No usage recorded" description="Actions appear here once devices are controlled." />
          ) : (
            <ul className="space-y-4 px-5 pb-5 pt-3">
              {usageRows.map((row) => {
                const device = row.device as DeviceName;
                const on = device === "fan" ? "var(--sage)" : "var(--lamp)";
                const width = Math.max(4, Math.round((row.total_on_seconds / maxOnSeconds) * 100));
                return (
                  <li key={row.device}>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-xs font-medium text-fg">
                        {device === "fan" ? (
                          <Fan className="h-3.5 w-3.5 text-[color:var(--sage)]" strokeWidth={1.8} aria-hidden />
                        ) : (
                          <Lightbulb className="h-3.5 w-3.5 text-[color:var(--lamp)]" strokeWidth={1.8} aria-hidden />
                        )}
                        {DEVICE_LABELS[device] ?? row.device}
                      </span>
                      <span className="num text-2xs text-muted">{formatOnTime(row.total_on_seconds)}</span>
                    </div>
                    <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full" style={{ backgroundColor: "var(--line)" }}>
                      <div className="h-full rounded-full" style={{ width: `${width}%`, backgroundColor: on }} />
                    </div>
                    <p className="mt-1 flex justify-between text-2xs text-subtle">
                      <span>
                        <span className="num text-muted">{row.on_count}</span> on commands
                      </span>
                      <span>
                        <span className="num text-muted">{row.off_count}</span> off
                      </span>
                    </p>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-12">
        <Panel className="lg:col-span-7">
          <PanelHeader
            title="Room activity"
            subtitle="Device actions and rule triggers per day, this week"
            action={
              <ChartLegend
                items={[
                  { label: "Actions", tone: "var(--lamp)" },
                  { label: "Triggers", tone: "var(--sage)" },
                ]}
              />
            }
          />
          <div className="px-4 pb-3 pt-2">
            {activityLoading ? <Skeleton className="h-[220px] w-full" /> : <DailyActivityChart buckets={buckets} ariaLabel="Daily device actions and automation triggers over the last seven days" />}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-5 py-2.5 text-2xs text-subtle">
            <span>
              busiest day <span className="text-fg">{busiestDay ? `${dayLabel(busiestDay.day)} · ${busiestDay.actions} actions` : "—"}</span>
            </span>
            <span>
              average <span className="num text-fg">{(totalActions / Math.max(1, buckets.length)).toFixed(1)}</span> actions/day
            </span>
          </div>
        </Panel>

        <Panel className="lg:col-span-5">
          <PanelHeader
            title="Grafana · deep history"
            subtitle="Long-range dashboards read the same InfluxDB bucket"
            action={
              <Badge tone={GRAFANA_URL ? "sage" : "neutral"}>
                <StatusDot tone={GRAFANA_URL ? "sage" : "neutral"} />
                {GRAFANA_URL ? "embedded" : "placeholder"}
              </Badge>
            }
          />
          {GRAFANA_URL ? (
            <div className="px-5 pb-4 pt-2">
              <div className="overflow-hidden rounded-lg border border-line bg-bg-soft">
                <iframe
                  src={`${GRAFANA_URL}/dashboards`}
                  title="Grafana dashboards from the local stack"
                  className="h-[268px] w-full border-0"
                  loading="lazy"
                />
              </div>
              <p className="mt-2 text-2xs leading-4 text-subtle">
                If the panel stays blank, Grafana is not running on this machine. The rest of this page keeps working.
              </p>
              <a
                href={GRAFANA_URL}
                target="_blank"
                rel="noreferrer"
                className="mt-2 inline-flex items-center gap-1 text-2xs font-semibold text-[color:var(--lamp)] underline-offset-4 hover:underline"
              >
                Open Grafana in a new tab
                <ExternalLink className="h-3 w-3" strokeWidth={2} aria-hidden />
              </a>
            </div>
          ) : (
            <div className="px-5 pb-2 pt-2">
              <div className="rounded-xl border border-dashed border-line-strong bg-bg-soft px-4 py-5">
                <Database className="h-5 w-5 text-[color:var(--subtle)]" strokeWidth={1.7} aria-hidden />
                <p className="mt-2.5 text-xs font-semibold text-fg">Grafana is not embedded in this run</p>
                <p className="mt-1 max-w-[44ch] text-2xs leading-5 text-subtle">
                  The deep time-series dashboards live in Grafana on this machine. Start the Docker stack, then point
                  the UI at it — no code change needed.
                </p>
                <ol className="mt-3 space-y-1.5 text-2xs leading-5 text-muted">
                  <li className="flex gap-2">
                    <span className="num text-subtle">1</span>
                    <span>
                      Start the stack: <code className="num rounded bg-raised px-1 py-0.5 text-fg">docker compose up -d</code>
                    </span>
                  </li>
                  <li className="flex gap-2">
                    <span className="num text-subtle">2</span>
                    <span>
                      Open <a className="text-[color:var(--lamp)] underline-offset-4 hover:underline" href="http://localhost:3001" target="_blank" rel="noreferrer">localhost:3001</a> and sign in with the
                      credentials from <code className="num rounded bg-raised px-1 py-0.5 text-fg">.env</code>.
                    </span>
                  </li>
                  <li className="flex gap-2">
                    <span className="num text-subtle">3</span>
                    <span>
                      Restart the UI with{" "}
                      <code className="num rounded bg-raised px-1 py-0.5 text-fg">NEXT_PUBLIC_GRAFANA_URL=http://localhost:3001</code>{" "}
                      to embed it here.
                    </span>
                  </li>
                </ol>
              </div>
              <p className="mt-2 flex items-center gap-1.5 text-2xs text-subtle">
                <ArrowUpRight className="h-3 w-3" strokeWidth={2} aria-hidden />
                Graceful fallback: charts above still work without Grafana.
              </p>
            </div>
          )}
          <p className="border-t border-line px-5 py-2.5 text-2xs text-subtle">
            InfluxDB stays on <span className="num">localhost:8086</span> · MySQL on <span className="num">localhost:3307</span>
          </p>
        </Panel>
      </div>

      <p className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs text-subtle">
        <span className="flex items-center gap-1.5">
          <StatusDot tone="sage" />
          {latest.data ? `Sensor snapshot ${latest.source === "mock" ? "from demo fixtures" : "live"}` : "No sensor snapshot yet"}
        </span>
        <span className={cn("flex items-center gap-1.5", latest.data?.stale && "text-[color:var(--clay)]")}>
          {latest.data ? (latest.data.stale ? "stale — older than five minutes" : "fresh reading") : "waiting for the sensor board"}
        </span>
        <span className="flex items-center gap-1.5">
          <Activity className="h-3 w-3" strokeWidth={2} aria-hidden />
          {totalActions} actions and {totalTriggers} rule triggers recorded in the last 7 days
        </span>
      </p>
    </div>
  );
}
