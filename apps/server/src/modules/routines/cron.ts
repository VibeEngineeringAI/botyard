import { Cron } from "croner";
import { HttpError } from "../../context.ts";

export function schedule(cron: string, timezone: string) {
  try {
    if (/^[+-]/.test(timezone)) throw new RangeError();
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    throw new HttpError(400, "invalid_timezone", "Enter a valid IANA timezone.");
  }

  try {
    // Croner also accepts one-off ISO dates. Routines require a recurring pattern.
    const pattern = cron.trim();
    if (!/^@\w+$/.test(pattern) && !/^\S+(?:\s+\S+){4,5}$/.test(pattern)) {
      throw new HttpError(400, "invalid_cron", "A cron expression needs five fields, or six with seconds.");
    }
    return new Cron(pattern, { timezone, mode: "5-or-6-parts" });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const field = error instanceof Error && /Invalid value for (\w+)/i.exec(error.message)?.[1];
    throw new HttpError(400, "invalid_cron", field ? `The cron expression has an invalid ${field} value.` : "Enter a valid cron expression.");
  }
}

/** Routines run at most once a minute. */
export const MIN_INTERVAL_MS = 60_000;

/** Five fields cannot fire more than once a minute; six fields can, unless the seconds field names one second. */
export function checkFrequency(cron: string) {
  const fields = cron.trim().split(/\s+/);
  if (fields.length === 6 && !/^\d{1,2}$/.test(fields[0]!)) {
    throw new HttpError(400, "invalid_cron", "A routine can run at most once a minute. Use five fields, or a single number in the seconds field.");
  }
}

export function nextTime(cron: Cron, now: number) {
  const next = cron.nextRun(new Date(now));
  if (!next) throw new HttpError(400, "invalid_cron", "The cron expression has no future occurrences.");
  return next.getTime();
}

const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

function describePattern(cron: string) {
  const fields = cron.trim().toUpperCase().split(/\s+/);
  if (fields.length === 6 && fields[0] === "0") fields.shift();
  if (fields.length === 5) {
    const [minute, hour, day, month, weekday] = fields as [string, string, string, string, string];
    if (month === "*" && day === "*" && weekday === "*" && hour === "*") {
      if (minute === "*") return "Every minute";
      if (/^\*\/\d+$/.test(minute)) return minute === "*/1" ? "Every minute" : `Every ${minute.slice(2)} minutes`;
      if (/^\d+$/.test(minute)) return Number(minute) === 0 ? "Every hour" : `Every hour at minute ${minute}`;
    }
    if (month === "*" && day === "*" && weekday === "*" && minute === "0" && /^\*\/\d+$/.test(hour)) {
      return hour === "*/1" ? "Every hour" : `Every ${hour.slice(2)} hours`;
    }
    if (month === "*" && /^\d+$/.test(minute) && /^\d+$/.test(hour)) {
      const time = `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
      if (day === "*") {
        if (weekday === "*") return `Every day at ${time}`;
        if (["1-5", "MON-FRI"].includes(weekday)) return `Every weekday at ${time}`;
        const name = days[Number(weekday)] ?? days.find((d) => d.toUpperCase().slice(0, 3) === weekday);
        if (name) return `Every ${name} at ${time}`;
      }
      if (/^\d+$/.test(day) && weekday === "*") return `Every month on day ${day} at ${time}`;
    }
  }
  return `Runs on the cron schedule ${cron}`;
}

export function describeCron(cron: string, timezone: string, now: number) {
  try {
    const parsed = schedule(cron, timezone);
    checkFrequency(cron);
    nextTime(parsed, now);
    return { valid: true, description: `${describePattern(parsed.getPattern() ?? cron)} (${timezone})`, next: parsed.nextRuns(5, new Date(now)).map(Number) };
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return { valid: false, description: error.message, next: [] };
  }
}
