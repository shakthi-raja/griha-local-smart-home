import { config } from "../config";

/** Local-time helpers. The room clock is Asia/Kolkata, independent of the cloud. */

const TIME_ZONE = config.TZ || "Asia/Kolkata";

const timeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const secondsFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

const dateFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIME_ZONE,
  day: "2-digit",
  month: "short",
});

export function localTime(date: Date): string {
  return timeFormatter.format(date);
}

export function localTimeSeconds(date: Date): string {
  return secondsFormatter.format(date);
}

export function localDate(date: Date): string {
  return dateFormatter.format(date);
}

export function localDateTime(date: Date): string {
  return `${localDate(date)} ${localTimeSeconds(date)}`;
}

export interface TimeRange {
  from: Date;
  to: Date;
  label: string;
}

function startOfLocalDay(date: Date): Date {
  // Build the local midnight explicitly in the configured timezone.
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
  return new Date(`${parts}T00:00:00+05:30`);
}

export function parsePeriodToRange(period: string, now = new Date()): TimeRange {
  const todayStart = startOfLocalDay(now);
  switch (period) {
    case "today":
      return { from: todayStart, to: now, label: "today" };
    case "yesterday": {
      const start = new Date(todayStart.getTime() - 24 * 60 * 60 * 1000);
      return { from: start, to: todayStart, label: "yesterday" };
    }
    case "last_24_hours":
      return { from: new Date(now.getTime() - 24 * 3600_000), to: now, label: "last 24 hours" };
    case "last_7_days":
      return { from: new Date(now.getTime() - 7 * 24 * 3600_000), to: now, label: "last 7 days" };
    case "now":
      return { from: new Date(now.getTime() - 30 * 60_000), to: now, label: "last 30 minutes" };
    case "last_hour":
    default:
      return { from: new Date(now.getTime() - 3600_000), to: now, label: "last hour" };
  }
}

/**
 * Understand "at 8 pm", "at 20:30", "around 9 this evening" and return a
 * one-hour window (assumes yesterday when the time has not happened yet today).
 */
export function parseExplicitTimeRange(text: string, now = new Date()): TimeRange | null {
  const match = /\b(?:at|around)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text);
  if (!match) return null;
  let hour = Number.parseInt(match[1] ?? "", 10);
  if (!Number.isFinite(hour) || hour > 23) return null;
  const minute = Number.parseInt(match[2] ?? "0", 10);
  const meridiem = (match[3] ?? "").toLowerCase();
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;

  const todayStart = startOfLocalDay(now);
  const start = new Date(todayStart.getTime() + hour * 3600_000 + minute * 60_000);
  const to = new Date(start.getTime() + 3600_000);
  const isFuture = start.getTime() > now.getTime();
  if (isFuture) {
    const yesterdayStart = new Date(start.getTime() - 24 * 3600_000);
    return {
      from: yesterdayStart,
      to: new Date(yesterdayStart.getTime() + 3600_000),
      label: yesterdayStart.toDateString() === todayStart.toDateString() ? "that hour" : "yesterday around that time",
    };
  }
  return { from: start, to, label: `the ${localTime(start)} hour` };
}

/** "in 2 minutes", "for 5 minutes", "for a while" -> seconds. */
export function parseDurationSeconds(text: string, fallback = 0): number {
  const match = /(\d+)\s*(second|sec|minute|min)/i.exec(text);
  if (!match) {
    if (/\b(?:a while|later|shortly)\b/i.test(text)) return 60;
    return fallback;
  }
  const amount = Number.parseInt(match[1] ?? "0", 10);
  const unit = (match[2] ?? "second").toLowerCase();
  return unit.startsWith("min") ? amount * 60 : amount;
}
