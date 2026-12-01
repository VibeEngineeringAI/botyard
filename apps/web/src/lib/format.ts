/** Time and size formatting. Machine facts are shown in mono by the caller. Dates and clock times live in `time.ts`. */
import { formatShortWhen, formatTime } from "./time.ts";

const pad = (n: number) => String(n).padStart(2, "0");

/** "3:45 PM" (or "15:45" with the 24-hour preference), in the viewer's time zone. See `lib/time.ts`. */
export function clockTime(ts: number): string {
  return formatTime(ts);
}

/** "3:45 PM" today, "Tue" this week, "Dec 1" otherwise. See `lib/time.ts`. */
export function shortWhen(ts: number, now = Date.now()): string {
  return formatShortWhen(ts, now);
}

/** 00:42:17 */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

/** 38.2s, 0.4s, 2m 05s */
export function shortDuration(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m ${pad(s % 60)}s`;
}

/** 9:41 left, 0:05 left */
export function countdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}
