import { useEffect, useState } from "react";
import { cn } from "../lib/cn.ts";
import { Input, Select } from "./controls.tsx";

const UNITS = { seconds: 1, minutes: 60, hours: 3600, days: 86_400 } as const;
export type DurationUnit = keyof typeof UNITS;

/** The largest unit that shows `seconds` as a whole number. */
export function bestUnit(seconds: number, allowed: readonly DurationUnit[] = ["seconds", "minutes", "hours", "days"]): DurationUnit {
  let best: DurationUnit = allowed[0] ?? "seconds";
  for (const u of allowed) if (seconds !== 0 && seconds % UNITS[u] === 0) best = u;
  return best;
}

/**
 * A number plus a unit picker, holding a value in seconds. While the text is not
 * a whole number of seconds, `onChange` receives NaN so the form can show an error.
 */
export function DurationInput({
  id,
  value,
  onChange,
  units = ["seconds", "minutes", "hours", "days"],
  invalid,
  describedBy,
  className,
}: {
  id?: string;
  value: number;
  onChange: (seconds: number) => void;
  units?: readonly DurationUnit[];
  invalid?: boolean;
  describedBy?: string;
  className?: string;
}) {
  const [unit, setUnit] = useState<DurationUnit>(() => bestUnit(value, units));
  const [text, setText] = useState(() => (Number.isFinite(value) ? String(value / UNITS[unit]) : ""));
  // Follow outside changes (a reset or a refetch) without fighting the user's typing.
  useEffect(() => {
    if (Number.isFinite(value) && toSeconds(text, unit) !== value) {
      const u = bestUnit(value, units);
      setUnit(u);
      setText(String(value / UNITS[u]));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  return (
    <span className={cn("flex gap-2", className)}>
      <span className="min-w-0 flex-1">
        <Input
        id={id}
        inputMode="decimal"
        className="font-mono"
        value={text}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        onChange={(e) => {
          setText(e.target.value);
          onChange(toSeconds(e.target.value, unit));
        }}
        />
      </span>
      <Select
        aria-label="Unit"
        className="!w-[120px] shrink-0"
        value={unit}
        onChange={(e) => {
          const u = e.target.value as DurationUnit;
          setUnit(u);
          onChange(toSeconds(text, u));
        }}
      >
        {units.map((u) => (
          <option key={u} value={u}>
            {u}
          </option>
        ))}
      </Select>
    </span>
  );
}

function toSeconds(text: string, unit: DurationUnit): number {
  if (!/^\s*\d+(\.\d+)?\s*$/.test(text)) return NaN;
  const s = Number(text) * UNITS[unit];
  return Number.isInteger(Math.round(s * 1000) / 1000) ? Math.round(s) : NaN;
}

/** "10 minutes", "1 hour", "90 seconds". */
export function describeSeconds(seconds: number): string {
  const u = bestUnit(seconds);
  const n = seconds / UNITS[u];
  return `${n} ${n === 1 ? u.slice(0, -1) : u}`;
}
