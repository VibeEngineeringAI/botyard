/** Small layout pieces shared by the bot editor's sections. */
import { useId, useState, type ReactNode } from "react";
import type { PublicProvider } from "@botyard/core";
import { cn } from "../../lib/cn.ts";
import { Icon, IconButton, Input, Select } from "../../ui/index.ts";
import type { BotDraft } from "./botForm.ts";

export type Update = (change: (d: BotDraft) => BotDraft) => void;

export interface SectionProps {
  draft: BotDraft;
  update: Update;
  errors: Partial<Record<string, string>>;
}

/** A card with an uppercase heading, as in the design canvas. */
export function FormCard({ title, aside, children, className }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={cn("@container flex min-w-0 flex-col gap-4 rounded-panel border border-line bg-surface p-4 shell:p-5", className)}>
      <div className="flex items-center justify-between gap-3">
        <h2 id={id} className="m-0 label-caps">
          {title}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** Two columns that collapse to one on narrow widths. `model` gives the second (a model slug) more room. */
export function Pair({ children, model }: { children: ReactNode; model?: boolean }) {
  return (
    <div className={cn("grid items-start gap-3", model ? "grid-cols-1 @sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]" : "grid-cols-[repeat(auto-fit,minmax(min(180px,100%),1fr))]")}>
      {children}
    </div>
  );
}

/** A switch row: label + one-line explanation on the left, the control on the right. */
export function ToggleRow({ label, hint, control }: { label: ReactNode; hint: ReactNode; control: ReactNode }) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-3">
      <div className="flex min-w-0 flex-col">
        <span className="text-[14px]">{label}</span>
        <span className="text-[12px] text-subtle">{hint}</span>
      </div>
      {control}
    </div>
  );
}

export function providerLabel(p: PublicProvider): string {
  return p.name;
}

export function ProviderSelect({
  providers,
  value,
  onChange,
  id,
  describedBy,
  invalid,
  "aria-label": ariaLabel,
  className,
}: {
  providers: PublicProvider[];
  value: string;
  onChange: (id: string) => void;
  id?: string;
  describedBy?: string;
  invalid?: boolean;
  "aria-label"?: string;
  className?: string;
}) {
  const missing = value && !providers.some((p) => p.id === value);
  return (
    <Select
      id={id}
      aria-label={ariaLabel}
      aria-describedby={describedBy}
      aria-invalid={invalid || undefined}
      className={className}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      {!value && <option value="">Choose a provider</option>}
      {missing && <option value={value}>Missing provider ({value})</option>}
      {providers.map((p) => (
        <option key={p.id} value={p.id}>
          {providerLabel(p)}
        </option>
      ))}
    </Select>
  );
}

/**
 * A list of short strings (provider slugs, tool names) shown as removable
 * chips with an input that adds on Enter or comma.
 */
export function ChipsInput({
  values,
  onChange,
  id,
  describedBy,
  placeholder,
  mono = true,
  "aria-label": ariaLabel,
}: {
  values: string[];
  onChange: (v: string[]) => void;
  id?: string;
  describedBy?: string;
  placeholder?: string;
  mono?: boolean;
  "aria-label"?: string;
}) {
  const [text, setText] = useState("");
  const add = (raw: string) => {
    const items = raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s && !values.includes(s));
    if (items.length) onChange([...values, ...new Set(items)]);
    setText("");
  };
  return (
    <div className="flex flex-col gap-2">
      {values.length > 0 && (
        <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
          {values.map((v) => (
            <li key={v} className={cn("inline-flex h-7 items-center gap-1 rounded-full border border-line bg-sunken pl-2.5 pr-0.5 text-[12px]", mono && "font-mono")}>
              {v}
              <IconButton label={`Remove ${v}`} size="sm" className="size-6" onClick={() => onChange(values.filter((x) => x !== v))}>
                <Icon.Close size={12} />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
      <Input
        id={id}
        aria-label={ariaLabel}
        aria-describedby={describedBy}
        className={mono ? "font-mono text-[13px]" : undefined}
        placeholder={placeholder}
        value={text}
        onChange={(e) => {
          if (e.target.value.includes(",")) add(e.target.value);
          else setText(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            add(text);
          }
        }}
        onBlur={() => text.trim() && add(text)}
      />
    </div>
  );
}
