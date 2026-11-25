import { useQuery } from "@tanstack/react-query";
import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { api, errorMessage, type ProviderModel } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Input, Spinner } from "../../ui/index.ts";

const SHOWN = 50;

export function filterModels(models: ProviderModel[], query: string): ProviderModel[] {
  const q = query.trim().toLowerCase();
  if (!q) return models;
  const words = q.split(/\s+/);
  return models.filter((m) => {
    const hay = `${m.id} ${m.name ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export interface ModelComboboxProps {
  providerId: string;
  value: string;
  onChange: (model: string) => void;
  id?: string;
  describedBy?: string;
  invalid?: boolean;
  placeholder?: string;
  "aria-label"?: string;
  className?: string;
}

/**
 * A model slug input with suggestions from GET /api/providers/:id/models.
 * Typing filters the list; any text is accepted, so a model the provider
 * does not list (or a provider whose list fails to load) still works.
 */
export function ModelCombobox({ providerId, value, onChange, id, describedBy, invalid, placeholder, className, ...aria }: ModelComboboxProps) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [filter, setFilter] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const models = useQuery({
    queryKey: qk.providers.models(providerId),
    queryFn: () => api.providers.models(providerId),
    enabled: open && !!providerId,
    staleTime: 5 * 60_000,
    retry: false,
  });
  // While the user types, filter by what they typed; on open, show everything.
  const matches = useMemo(() => filterModels(models.data?.items ?? [], filter ?? ""), [models.data, filter]);
  const shown = matches.slice(0, SHOWN);

  const choose = (m: ProviderModel) => {
    onChange(m.id);
    setOpen(false);
    setFilter(null);
    setActive(-1);
  };

  const move = (to: number) => {
    setActive(to);
    listRef.current?.querySelector(`[data-index="${to}"]`)?.scrollIntoView({ block: "nearest" });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.altKey) return; // Alt+Arrow belongs to the fallback list's reordering.
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) setOpen(true);
      else if (shown.length) move(Math.min(active + 1, shown.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (open && shown.length) move(Math.max(active - 1, 0));
    } else if (e.key === "Enter" && open && active >= 0 && shown[active]) {
      e.preventDefault();
      choose(shown[active]);
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    }
  };

  const activeId = open && active >= 0 && shown[active] ? `${listId}-${active}` : undefined;

  return (
    <div className={cn("relative w-full", className)}>
      <Input
        id={id}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={activeId}
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
        aria-label={aria["aria-label"]}
        autoComplete="off"
        spellCheck={false}
        className="font-mono text-[13px]"
        placeholder={placeholder ?? "vendor/model"}
        value={value}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onChange={(e) => {
          onChange(e.target.value);
          setFilter(e.target.value);
          setOpen(true);
          setActive(-1);
        }}
        onKeyDown={onKeyDown}
      />
      {open && providerId && (
        <div className="absolute left-0 right-0 top-full z-30 mt-1 overflow-hidden rounded-panel border border-line bg-surface">
          {models.isPending ? (
            <p role="status" className="m-0 flex items-center gap-2 px-3 py-2.5 text-[13px] text-subtle">
              <Spinner /> Loading models…
            </p>
          ) : models.error ? (
            <p role="status" className="m-0 px-3 py-2.5 text-[13px] text-subtle">
              Couldn't load the model list: {errorMessage(models.error)} You can still type a model slug.
            </p>
          ) : shown.length === 0 ? (
            <p role="status" className="m-0 px-3 py-2.5 text-[13px] text-subtle">
              No listed model matches. The slug you typed will be used as is.
            </p>
          ) : null}
          <ul
            ref={listRef}
            id={listId}
            role="listbox"
            aria-label="Models"
            className={cn("m-0 max-h-64 list-none overflow-y-auto p-1", shown.length === 0 && "hidden")}
          >
            {shown.map((m, i) => (
              <li
                key={m.id}
                id={`${listId}-${i}`}
                data-index={i}
                role="option"
                aria-selected={i === active}
                // Keep focus in the input so blur doesn't close the list before the click lands.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(m)}
                className={cn(
                  "flex cursor-pointer items-baseline justify-between gap-3 rounded-control px-2.5 py-1.5 text-[13px] touch-target",
                  i === active ? "bg-sunken" : "hover:bg-sunken",
                )}
              >
                <span className="min-w-0 truncate font-mono">{m.id}</span>
                <span className="shrink-0 truncate text-[12px] text-subtle">
                  {m.name && m.name !== m.id ? m.name : ""}
                  {m.contextLength ? ` · ${Math.round(m.contextLength / 1000)}k ctx` : ""}
                </span>
              </li>
            ))}
          </ul>
          {matches.length > SHOWN && (
            <p className="m-0 border-t border-line px-3 py-1.5 text-[12px] text-subtle">
              {matches.length - SHOWN} more — keep typing to narrow the list.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
