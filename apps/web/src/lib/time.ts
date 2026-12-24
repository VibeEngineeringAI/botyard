/**
 * Every date and time the app shows goes through here.
 *
 * Times are shown in the viewer's own time zone (the browser's), and by default
 * in 12-hour form with AM/PM ("3:45 PM", "Dec 1, 3:45 PM"). A person can switch
 * to 24-hour time, or to whatever their browser's locale uses, under Account →
 * Preferences; that choice is stored with their account (`preferences.timeFormat`)
 * and applied here by `ViewerProvider`. Nothing here changes how times are stored
 * or sent: those stay UTC milliseconds / ISO strings.
 *
 * Components call `useTime()` so they re-render when the preference changes.
 * Plain functions (string builders outside components) read the current
 * preference, or take `{ format }` explicitly.
 */
import type { TimeFormat } from "@botyard/core";
import { useSyncExternalStore } from "react";

export type { TimeFormat };

// From the zod-free entry: `@botyard/core` itself would build every schema into the router chunk.
export { DEFAULT_TIME_FORMAT } from "@botyard/core/rules";
import { DEFAULT_TIME_FORMAT } from "@botyard/core/rules";

export interface TimeOptions {
  /** Defaults to the signed-in person's preference. */
  format?: TimeFormat;
  /** IANA zone. Defaults to the browser's. */
  timeZone?: string;
  /** BCP 47 locale. Defaults to the browser's. Tests pass one to be deterministic. */
  locale?: string;
}

/** Shown in place of a date that cannot be read. */
export const INVALID_TIME = "—";

// --- The preference ----------------------------------------------------------

let current: TimeFormat = DEFAULT_TIME_FORMAT;
const listeners = new Set<() => void>();

export function getTimeFormat(): TimeFormat {
  return current;
}

/** Applies a person's preference app-wide. `undefined` (never chosen) means the default, 12-hour. */
export function setTimeFormat(format: TimeFormat | undefined): void {
  const next = format ?? DEFAULT_TIME_FORMAT;
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The current preference; re-renders the caller when it changes. */
export function useTimeFormat(): TimeFormat {
  return useSyncExternalStore(subscribe, getTimeFormat, getTimeFormat);
}

// --- Formatting --------------------------------------------------------------

const cache = new Map<string, Intl.DateTimeFormat>();

function formatter(locale: string | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale ?? ""}|${JSON.stringify(options)}`;
  let f = cache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, options);
    cache.set(key, f);
  }
  return f;
}

/** The hour fields for a format: "3:45 PM" (12h), "15:45" (24h), or the locale's own (auto). */
export function hourOptions(format: TimeFormat = current): Intl.DateTimeFormatOptions {
  if (format === "12h") return { hour: "numeric", minute: "2-digit", hourCycle: "h12" };
  if (format === "24h") return { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  return { hour: "numeric", minute: "2-digit" };
}

function toDate(value: number | Date | string): Date | null {
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function format(value: number | Date | string, fields: Intl.DateTimeFormatOptions, opts: TimeOptions): string {
  const d = toDate(value);
  if (!d) return INVALID_TIME;
  try {
    return formatter(opts.locale, { ...fields, ...(opts.timeZone ? { timeZone: opts.timeZone } : {}) }).format(d);
  } catch {
    // An unknown time zone: say it in the viewer's own rather than nothing.
    return formatter(opts.locale, fields).format(d);
  }
}

/** "3:45 PM" / "15:45". */
export function formatTime(value: number | Date | string, opts: TimeOptions = {}): string {
  return format(value, hourOptions(opts.format), opts);
}

/** "3:45:07 PM" / "15:45:07". */
export function formatTimeSeconds(value: number | Date | string, opts: TimeOptions = {}): string {
  return format(value, { ...hourOptions(opts.format), second: "2-digit" }, opts);
}

export type DateStyle = "short" | "medium" | "long";
const DATE_FIELDS: Record<DateStyle, Intl.DateTimeFormatOptions> = {
  /** "Dec 1" */
  short: { month: "short", day: "numeric" },
  /** "Dec 1, 2026" */
  medium: { month: "short", day: "numeric", year: "numeric" },
  /** "December 1, 2026" */
  long: { month: "long", day: "numeric", year: "numeric" },
};

/** A date with no time: "Dec 1" (short), "Dec 1, 2026" (medium), "December 1, 2026" (long). */
export function formatDate(value: number | Date | string, opts: TimeOptions & { style?: DateStyle } = {}): string {
  return format(value, DATE_FIELDS[opts.style ?? "medium"], opts);
}

/**
 * A date and time: "Dec 1, 3:45 PM" by default. `year` adds the year, `weekday`
 * the day ("Tue, Dec 1, 3:45 PM"), `seconds` the seconds, `zone` the zone's
 * short name ("Dec 1, 3:45 PM EST").
 */
export function formatDateTime(
  value: number | Date | string,
  opts: TimeOptions & { year?: boolean; weekday?: boolean; seconds?: boolean; zone?: boolean } = {},
): string {
  return format(
    value,
    {
      ...(opts.weekday ? { weekday: "short" } : {}),
      month: "short",
      day: "numeric",
      ...(opts.year ? { year: "numeric" } : {}),
      ...hourOptions(opts.format),
      ...(opts.seconds ? { second: "2-digit" } : {}),
      ...(opts.zone ? { timeZoneName: "short" } : {}),
    },
    opts,
  );
}

/** "Tue". */
export function formatWeekday(value: number | Date | string, opts: TimeOptions = {}): string {
  return format(value, { weekday: "short" }, opts);
}

/** The calendar day of a time in a zone, for "is it today?" checks. */
function dayKey(d: Date, timeZone: string | undefined): string {
  return format(d, { year: "numeric", month: "2-digit", day: "2-digit" }, { locale: "en-US", timeZone });
}

export function isSameDay(a: number, b: number, timeZone?: string): boolean {
  const da = toDate(a);
  const db = toDate(b);
  return !!da && !!db && dayKey(da, timeZone) === dayKey(db, timeZone);
}

/** "3:45 PM" today, "Tue" within the last six days, "Dec 1" otherwise. For lists. */
export function formatShortWhen(value: number, now = Date.now(), opts: TimeOptions = {}): string {
  if (!toDate(value)) return INVALID_TIME;
  if (isSameDay(value, now, opts.timeZone)) return formatTime(value, opts);
  const days = (now - value) / 86_400_000;
  if (days >= 0 && days < 6) return formatWeekday(value, opts);
  return formatDate(value, { ...opts, style: "short" });
}

/** "3:45:07 PM" today, "Dec 1, 3:45:07 PM" on any other day. For logs. */
export function formatStamp(value: number, now = Date.now(), opts: TimeOptions = {}): string {
  if (!toDate(value)) return INVALID_TIME;
  if (isSameDay(value, now, opts.timeZone)) return formatTimeSeconds(value, opts);
  return formatDateTime(value, { ...opts, seconds: true });
}

/** The browser's IANA time zone, or UTC when it cannot say. */
export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** The zone's short name at that moment ("EST", "GMT+1", "UTC"). */
export function timeZoneName(value: number | Date, timeZone?: string, locale?: string): string {
  const d = toDate(value);
  if (!d) return "";
  try {
    return formatter(locale, { timeZoneName: "short", ...(timeZone ? { timeZone } : {}) }).formatToParts(d).find((p) => p.type === "timeZoneName")?.value ?? "";
  } catch {
    return "";
  }
}

/** True when a zone shows different clock times from the viewer's own right now, e.g. a routine's schedule zone. */
export function differsFromLocal(timeZone: string | undefined, at = Date.now()): boolean {
  if (!timeZone) return false;
  const local = localTimeZone();
  if (timeZone === local) return false;
  const opts = { format: "24h", locale: "en-US" } as const;
  return formatDateTime(at, { ...opts, timeZone }) !== formatDateTime(at, { ...opts, timeZone: local });
}

// --- In components -----------------------------------------------------------

/**
 * The formatters, bound to the signed-in person's time format. Calling this
 * subscribes the component to changes of that preference.
 *
 *   const time = useTime();
 *   <span>{time.time(message.at)}</span>
 */
export function useTime() {
  const fmt = useTimeFormat();
  return {
    format: fmt,
    time: (v: number | Date | string, o: TimeOptions = {}) => formatTime(v, { format: fmt, ...o }),
    timeSeconds: (v: number | Date | string, o: TimeOptions = {}) => formatTimeSeconds(v, { format: fmt, ...o }),
    date: (v: number | Date | string, o: TimeOptions & { style?: DateStyle } = {}) => formatDate(v, { format: fmt, ...o }),
    dateTime: (v: number | Date | string, o: Parameters<typeof formatDateTime>[1] = {}) => formatDateTime(v, { format: fmt, ...o }),
    shortWhen: (v: number, now?: number, o: TimeOptions = {}) => formatShortWhen(v, now, { format: fmt, ...o }),
    stamp: (v: number, now?: number, o: TimeOptions = {}) => formatStamp(v, now, { format: fmt, ...o }),
  };
}
