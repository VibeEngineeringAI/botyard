import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DEFAULT_TIME_FORMAT as CORE_DEFAULT_TIME_FORMAT } from "@botyard/core";
import {
  DEFAULT_TIME_FORMAT,
  differsFromLocal,
  formatDate,
  formatDateTime,
  formatShortWhen,
  formatStamp,
  formatTime,
  formatTimeSeconds,
  getTimeFormat,
  hourOptions,
  INVALID_TIME,
  isSameDay,
  localTimeZone,
  setTimeFormat,
  timeZoneName,
  useTime,
} from "./time.ts";

// Fixed locale and zones so the results do not depend on the machine running the tests.
const en = { locale: "en-US", timeZone: "UTC" } as const;
/** Tue Dec 1 2026, 15:45:07 UTC. */
const AT = Date.UTC(2026, 11, 1, 15, 45, 7);
const MORNING = Date.UTC(2026, 11, 1, 9, 5);
const MIDNIGHT = Date.UTC(2026, 11, 1, 0, 5);

describe("time format preference", () => {
  it("defaults to 12-hour, and `undefined` (never chosen) means 12-hour", () => {
    expect(getTimeFormat()).toBe("12h");
    setTimeFormat("24h");
    expect(getTimeFormat()).toBe("24h");
    setTimeFormat(undefined);
    expect(getTimeFormat()).toBe("12h");
  });

  it("is what the formatters use when no format is passed", () => {
    expect(formatTime(AT, en)).toBe("3:45 PM");
    setTimeFormat("24h");
    expect(formatTime(AT, en)).toBe("15:45");
  });

  it("re-renders components that use it when it changes", () => {
    const { result } = renderHook(() => useTime());
    expect(result.current.format).toBe("12h");
    expect(result.current.time(AT, en)).toBe("3:45 PM");
    act(() => setTimeFormat("24h"));
    expect(result.current.format).toBe("24h");
    expect(result.current.time(AT, en)).toBe("15:45");
  });
});

describe("formatTime", () => {
  it("is 12-hour with AM/PM by default", () => {
    expect(formatTime(AT, en)).toBe("3:45 PM");
    expect(formatTime(MORNING, en)).toBe("9:05 AM");
    expect(formatTime(MIDNIGHT, en)).toBe("12:05 AM");
  });

  it("is 24-hour when asked", () => {
    expect(formatTime(AT, { ...en, format: "24h" })).toBe("15:45");
    expect(formatTime(MORNING, { ...en, format: "24h" })).toBe("09:05");
    expect(formatTime(MIDNIGHT, { ...en, format: "24h" })).toBe("00:05");
  });

  it("follows the locale with auto", () => {
    expect(formatTime(AT, { ...en, format: "auto" })).toBe("3:45 PM");
    expect(formatTime(AT, { locale: "de-DE", timeZone: "UTC", format: "auto" })).toBe("15:45");
    // 12-hour stays 12-hour in a 24-hour locale.
    expect(formatTime(AT, { locale: "de-DE", timeZone: "UTC", format: "12h" })).toMatch(/^3:45\sPM$/);
  });

  it("shows the time in the given zone, and in the browser's zone by default", () => {
    expect(formatTime(AT, { locale: "en-US", timeZone: "America/New_York" })).toBe("10:45 AM");
    expect(formatTime(AT, { locale: "en-US", timeZone: "Asia/Tokyo", format: "24h" })).toBe("00:45");
    const local = new Date(AT);
    const h = local.getHours();
    expect(formatTime(AT, { locale: "en-US" })).toBe(`${h % 12 || 12}:${String(local.getMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`);
  });

  it("accepts a Date or an ISO string", () => {
    expect(formatTime(new Date(AT), en)).toBe("3:45 PM");
    expect(formatTime("2026-12-01T15:45:07Z", en)).toBe("3:45 PM");
  });

  it("says nothing misleading about input it cannot read", () => {
    expect(formatTime(Number.NaN, en)).toBe(INVALID_TIME);
    expect(formatTime("not a date", en)).toBe(INVALID_TIME);
    expect(formatDateTime(Number.NaN, en)).toBe(INVALID_TIME);
    expect(formatDate(new Date("nope"), en)).toBe(INVALID_TIME);
    expect(formatShortWhen(Number.NaN, AT, en)).toBe(INVALID_TIME);
    expect(formatStamp(Number.NaN, AT, en)).toBe(INVALID_TIME);
    expect(timeZoneName(Number.NaN)).toBe("");
  });

  it("falls back to the browser's zone for a zone it does not know", () => {
    expect(formatTime(AT, { locale: "en-US", timeZone: "Mars/Olympus_Mons" })).toBe(formatTime(AT, { locale: "en-US" }));
  });
});

describe("dates and date-times", () => {
  it("formats seconds", () => {
    expect(formatTimeSeconds(AT, en)).toBe("3:45:07 PM");
    expect(formatTimeSeconds(AT, { ...en, format: "24h" })).toBe("15:45:07");
  });

  it("formats dates in three lengths", () => {
    expect(formatDate(AT, { ...en, style: "short" })).toBe("Dec 1");
    expect(formatDate(AT, en)).toBe("Dec 1, 2026");
    expect(formatDate(AT, { ...en, style: "long" })).toBe("December 1, 2026");
  });

  it("formats a date and time, with optional weekday, year, seconds and zone", () => {
    expect(formatDateTime(AT, en)).toBe("Dec 1, 3:45 PM");
    expect(formatDateTime(AT, { ...en, format: "24h" })).toBe("Dec 1, 15:45");
    expect(formatDateTime(AT, { ...en, weekday: true })).toBe("Tue, Dec 1, 3:45 PM");
    expect(formatDateTime(AT, { ...en, year: true })).toBe("Dec 1, 2026, 3:45 PM");
    expect(formatDateTime(AT, { ...en, seconds: true })).toBe("Dec 1, 3:45:07 PM");
    expect(formatDateTime(AT, { ...en, zone: true })).toBe("Dec 1, 3:45 PM UTC");
    expect(formatDateTime(AT, { locale: "en-US", timeZone: "America/New_York", zone: true })).toBe("Dec 1, 10:45 AM EST");
  });

  it("picks the day in the zone shown, not in UTC", () => {
    // 03:00 UTC on Dec 2 is still Dec 1 in New York.
    const lateNY = Date.UTC(2026, 11, 2, 3, 0);
    expect(formatDate(lateNY, { locale: "en-US", timeZone: "America/New_York", style: "short" })).toBe("Dec 1");
    expect(isSameDay(lateNY, AT, "America/New_York")).toBe(true);
    expect(isSameDay(lateNY, AT, "UTC")).toBe(false);
  });
});

describe("list and log stamps", () => {
  const now = Date.UTC(2026, 11, 1, 18, 0);

  it("shortWhen: the time today, the weekday this week, the date before that", () => {
    expect(formatShortWhen(AT, now, en)).toBe("3:45 PM");
    expect(formatShortWhen(AT, now, { ...en, format: "24h" })).toBe("15:45");
    expect(formatShortWhen(AT - 2 * 86_400_000, now, en)).toBe("Sun");
    expect(formatShortWhen(AT - 10 * 86_400_000, now, en)).toBe("Nov 21");
  });

  it("stamp: time with seconds today, with the date on other days", () => {
    expect(formatStamp(AT, now, en)).toBe("3:45:07 PM");
    expect(formatStamp(AT - 86_400_000, now, en)).toBe("Nov 30, 3:45:07 PM");
    expect(formatStamp(AT - 86_400_000, now, { ...en, format: "24h" })).toBe("Nov 30, 15:45:07");
  });
});

describe("time zones", () => {
  it("knows the browser's zone", () => {
    expect(localTimeZone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it("names a zone", () => {
    expect(timeZoneName(AT, "UTC", "en-US")).toBe("UTC");
    expect(timeZoneName(AT, "America/New_York", "en-US")).toBe("EST");
  });

  it("tells whether a schedule's zone shows different clock times from the viewer's", () => {
    expect(differsFromLocal(undefined)).toBe(false);
    expect(differsFromLocal(localTimeZone())).toBe(false);
    // Two zones that are never the same as each other cannot both match the viewer's.
    expect(differsFromLocal("Asia/Tokyo", AT) || differsFromLocal("America/New_York", AT)).toBe(true);
  });
});

describe("hourOptions", () => {
  it("never forces 24-hour by default", () => {
    expect(hourOptions("12h").hourCycle).toBe("h12");
    expect(hourOptions("24h").hourCycle).toBe("h23");
    expect(hourOptions("auto").hourCycle).toBeUndefined();
  });
});

describe("DEFAULT_TIME_FORMAT", () => {
  it("is core's default (kept locally so the router chunk loads no zod)", () => {
    expect(DEFAULT_TIME_FORMAT).toBe(CORE_DEFAULT_TIME_FORMAT);
  });
});
