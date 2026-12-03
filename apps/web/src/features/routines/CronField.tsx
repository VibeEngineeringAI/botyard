import { useEffect, useState } from "react";
import { errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { Field, Input, Select, Spinner } from "../../ui/index.ts";
import { CRON_PRESETS, formatRunTime, timeZones, useCronPreview } from "./model.ts";
import { differsFromLocal, localTimeZone, useTimeFormat } from "../../lib/time.ts";

/** "valid" once the server has accepted the expression, "invalid" when it rejected it, "pending" while asking. */
export type CronValidity = "valid" | "invalid" | "pending";

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/**
 * Cron expression + time zone, validated live through POST /api/routines/describe-cron:
 * the plain-English description and the next five run times come from the server,
 * so what you see is exactly what the scheduler will do. The run times are kept current by `useCronPreview`;
 * refreshing them never makes the expression "pending" again.
 */
export function CronField({
  cron,
  timezone,
  onChange,
  onValidity,
  showErrors,
}: {
  cron: string;
  timezone: string;
  onChange: (next: { cron: string; timezone: string }) => void;
  onValidity?: (v: CronValidity) => void;
  showErrors?: boolean;
}) {
  useTimeFormat(); // run times follow the time-format preference
  // Expression and zone settle together, so flicking through zones asks once and the times shown are never
  // formatted in a zone they were not computed for.
  const current = `${timezone}\n${cron.trim()}`;
  const debounced = useDebounced(current, 300);
  const settled = debounced === current;
  const cut = debounced.indexOf("\n");
  const { query: described, upcoming, refreshFailed } = useCronPreview(debounced.slice(cut + 1), debounced.slice(0, cut));
  const d = settled ? described.data : undefined;
  const validity: CronValidity = !cron.trim() ? "invalid" : !settled || (!described.data && described.isFetching) ? "pending" : d?.valid ? "valid" : "invalid";
  useEffect(() => onValidity?.(validity), [validity, onValidity]);

  const custom = !!cron.trim() && !CRON_PRESETS.some((p) => p.cron === cron.trim());
  const error = !cron.trim()
    ? showErrors
      ? "Enter a cron expression, or pick a preset."
      : undefined
    : described.error && !described.data
      ? errorMessage(described.error)
      : d && !d.valid
        ? d.description
        : undefined;

  return (
    <div className="flex flex-col gap-3">
      <div role="group" aria-label="Presets" className="grid grid-cols-2 gap-2 min-[560px]:grid-cols-3">
        {CRON_PRESETS.map((p) => {
          const on = cron.trim() === p.cron;
          return (
            <button
              key={p.cron}
              type="button"
              aria-pressed={on}
              aria-label={p.label}
              onClick={() => onChange({ cron: p.cron, timezone })}
              className={cn(
                "flex min-h-11 flex-col items-start justify-center rounded-control border px-3 py-2 text-left touch-target",
                on ? "border-accent bg-sunken text-ink" : "border-line bg-surface text-ink hover:bg-sunken",
              )}
            >
              <span className="text-[13px] font-medium">{p.label}</span>
              <span className="text-[11.5px] text-subtle">{p.hint}</span>
            </button>
          );
        })}
        <span
          className={cn(
            "flex min-h-11 flex-col items-start justify-center rounded-control border border-dashed px-3 py-2",
            !custom ? "border-line text-subtle" : "border-accent bg-sunken text-ink",
          )}
        >
          <span className="text-[13px] font-medium">Custom</span>
          <span className="text-[11.5px] text-subtle">{custom ? "Your cron below" : "Edit the cron below"}</span>
        </span>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Cron" error={error} hint={!error ? "minute hour day month weekday" : undefined}>
          {({ id, describedBy, invalid }) => (
            <Input
              id={id}
              className="font-mono"
              spellCheck={false}
              autoComplete="off"
              placeholder="0 9 * * 1-5"
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              value={cron}
              onChange={(e) => onChange({ cron: e.target.value, timezone })}
            />
          )}
        </Field>
        <Field label="Time zone">
          {({ id }) => (
            <Select id={id} value={timezone} onChange={(e) => onChange({ cron, timezone: e.target.value })}>
              {timeZones(timezone).map((z) => (
                <option key={z} value={z}>
                  {z}
                </option>
              ))}
            </Select>
          )}
        </Field>
      </div>
      <div aria-live="polite" className="flex flex-col gap-1.5 rounded-control bg-sunken p-3 text-[13px]">
        {validity === "pending" && cron.trim() ? (
          <span className="flex items-center gap-2 text-subtle">
            <Spinner size={12} /> Checking…
          </span>
        ) : d?.valid ? (
          <>
            <span className="font-medium">{d.description}</span>
            <span className="label-caps mt-1">Next runs</span>
            {differsFromLocal(timezone) && (
              <span className="text-[12px] text-subtle">
                In the schedule's time zone, {timezone}. Yours is {localTimeZone()}.
              </span>
            )}
            <ol className="m-0 flex list-none flex-col gap-0.5 p-0">
              {upcoming.slice(0, 5).map((t, i) => (
                <li key={t} className="flex justify-between gap-3">
                  <span className="text-subtle">{i === 0 ? "Next" : "Then"}</span>
                  <time className="font-mono" dateTime={new Date(t).toISOString()}>
                    {formatRunTime(t, timezone, { zone: false })}
                  </time>
                </li>
              ))}
            </ol>
            {refreshFailed ? (
              <span className="text-[12px] text-subtle">Couldn't refresh the run times. Trying again shortly.</span>
            ) : (
              upcoming.length === 0 && (
                <span className="flex items-center gap-2 text-subtle">
                  <Spinner size={12} /> Updating the run times…
                </span>
              )
            )}
          </>
        ) : (
          <span className="text-subtle">The schedule and its next run times appear here once the expression is valid.</span>
        )}
      </div>
    </div>
  );
}
