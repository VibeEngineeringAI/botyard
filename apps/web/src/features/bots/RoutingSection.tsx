import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { PublicProvider } from "@botyard/core";
import { Button, Field, Icon, IconButton, Input, Select, Switch } from "../../ui/index.ts";
import { defaultModel, MAX_FALLBACKS, newKey, usesOpenRouter, type FallbackDraft, type ModelDraft, type OpenRouterDraft } from "./botForm.ts";
import { ModelCombobox } from "./ModelCombobox.tsx";
import { ChipsInput, Pair, ProviderSelect, ToggleRow, type SectionProps } from "./parts.tsx";

export function WorkspaceDefaultHint({ providers, pinnedModel }: { providers: PublicProvider[]; pinnedModel?: string }) {
  const realProvider = providers.some((provider) => provider.kind !== "mock");
  let hint = "No provider yet. Add a provider to connect a model.";
  if (pinnedModel) hint = `No default policy yet. This bot falls back to its pinned model, ${pinnedModel}.`;
  else if (realProvider) hint = "Without a default policy this bot has no model to call. Set a default policy or pin a model.";
  else if (providers.length) hint = "No default policy yet. This bot uses the built-in demo model.";
  return (
    <p className="mx-1 mt-2 text-[13px] text-subtle">
      {hint} <Link to="/models/policies">Manage policies</Link>
    </p>
  );
}

/** Move item `from` to index `to`, returning a new array. */
export function moveItem<T>(list: T[], from: number, to: number): T[] {
  if (to < 0 || to >= list.length || from === to) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

/** The pinned model, its fallback chain, the cheap-task model and spend limit (admin only; inside ModelSection). */
export function RoutingFields({ draft, update, errors, providers }: SectionProps & { providers: PublicProvider[] }) {
  const byId = new Map(providers.map((p) => [p.id, p]));
  const pickProvider = (current: ModelDraft, id: string): ModelDraft => {
    // A slug from one provider rarely means anything to another; the demo provider has exactly one.
    const p = byId.get(id);
    return { provider: id, model: p?.kind === "mock" ? "demo" : byId.get(current.provider)?.kind === "mock" ? "" : current.model };
  };

  return (
    <>
      {providers.length === 0 && (
        <p role="status" className="m-0 rounded-control bg-sunken px-3 py-2.5 text-[13px]">
          No model providers yet. <Link to="/models/providers">Add a provider</Link> first.
        </p>
      )}
      <Pair model>
        <Field label="Provider" hint="Where this bot's model calls go.">
          {({ id, describedBy }) => (
            <ProviderSelect
              id={id}
              describedBy={describedBy}
              providers={providers}
              value={draft.primary.provider}
              onChange={(pid) => update((d) => ({ ...d, primary: pickProvider(d.primary, pid) }))}
            />
          )}
        </Field>
        <Field label="Primary model" hint="Answers every message. Pick from the list or type any slug." error={errors.primary}>
          {({ id, describedBy, invalid }) => (
            <ModelCombobox
              id={id}
              describedBy={describedBy}
              invalid={invalid}
              providerId={draft.primary.provider}
              value={draft.primary.model}
              onChange={(model) => update((d) => ({ ...d, primary: { ...d.primary, model } }))}
            />
          )}
        </Field>
      </Pair>

      <FallbackList draft={draft} update={update} errors={errors} providers={providers} pickProvider={pickProvider} />

      <div className="flex flex-col gap-3">
        <ToggleRow
          label="Route cheap tasks to another model"
          hint="Titles, summaries and routing decisions use it; off means the primary does everything."
          control={
            <Switch
              aria-label="Route cheap tasks to another model"
              checked={draft.cheapEnabled}
              onChange={(on) =>
                update((d) => ({
                  ...d,
                  cheapEnabled: on,
                  cheap: d.cheap.provider ? d.cheap : { provider: d.primary.provider, model: defaultModel(byId.get(d.primary.provider)) },
                }))
              }
            />
          }
        />
        {draft.cheapEnabled && (
          <Pair model>
            <Field label="Cheap-task provider" hint="Can differ from the primary's provider.">
              {({ id, describedBy }) => (
                <ProviderSelect
                  id={id}
                  describedBy={describedBy}
                  providers={providers}
                  value={draft.cheap.provider}
                  onChange={(pid) => update((d) => ({ ...d, cheap: pickProvider(d.cheap, pid) }))}
                />
              )}
            </Field>
            <Field label="Cheap-task model" hint="A small, fast model is usually enough." error={errors.cheap}>
              {({ id, describedBy, invalid }) => (
                <ModelCombobox
                  id={id}
                  describedBy={describedBy}
                  invalid={invalid}
                  providerId={draft.cheap.provider}
                  value={draft.cheap.model}
                  onChange={(model) => update((d) => ({ ...d, cheap: { ...d.cheap, model } }))}
                />
              )}
            </Field>
          </Pair>
        )}
      </div>

      <Field
        label="Max spend per day (USD)"
        hint="The bot stops calling models for the day once it has spent this much. Leave empty for no limit."
        error={errors.maxDailyUsd}
        className="max-w-[260px]"
      >
        {({ id, describedBy, invalid }) => (
          <Input
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            inputMode="decimal"
            className="font-mono"
            placeholder="No limit"
            value={draft.maxDailyUsd}
            onChange={(e) => update((d) => ({ ...d, maxDailyUsd: e.target.value }))}
          />
        )}
      </Field>

      {usesOpenRouter(draft, providers) && (
        <OpenRouterAdvanced value={draft.openrouter} onChange={(openrouter) => update((d) => ({ ...d, openrouter }))} />
      )}
      <Link to="/models/providers" className="self-start text-[13px]">
        Manage providers
      </Link>
    </>
  );
}

function FallbackList({
  draft,
  update,
  errors,
  providers,
  pickProvider,
}: SectionProps & { providers: PublicProvider[]; pickProvider: (current: ModelDraft, id: string) => ModelDraft }) {
  const [announcement, setAnnouncement] = useState("");
  const listRef = useRef<HTMLOListElement>(null);
  // After a move, put focus back on the moved row's control (the row is re-rendered at its new index).
  const pendingFocus = useRef<{ key: string; control: "up" | "down" | "model" } | null>(null);
  useEffect(() => {
    const p = pendingFocus.current;
    if (!p) return;
    pendingFocus.current = null;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-fallback="${p.key}"]`);
    const model = row?.querySelector<HTMLElement>('[data-control="model"] input');
    // A row moved to an end has that arrow disabled; fall back to the other arrow so repeated presses keep working.
    const arrow = (c: string) => row?.querySelector<HTMLElement>(`button[data-control="${c}"]:not(:disabled)`);
    const target = p.control === "model" ? model : (arrow(p.control) ?? arrow(p.control === "up" ? "down" : "up") ?? model);
    target?.focus();
  });

  const fallbacks = draft.fallbacks;
  const move = (i: number, to: number, control: "up" | "down" | "model") => {
    if (to < 0 || to >= fallbacks.length) return;
    pendingFocus.current = { key: fallbacks[i]!.key, control };
    update((d) => ({ ...d, fallbacks: moveItem(d.fallbacks, i, to) }));
    setAnnouncement(`${fallbacks[i]!.model || "Fallback"} moved to position ${to + 1} of ${fallbacks.length}.`);
  };
  const setAt = (i: number, f: FallbackDraft) => update((d) => ({ ...d, fallbacks: d.fallbacks.map((x, j) => (j === i ? f : x)) }));
  const remove = (i: number) => {
    const removed = fallbacks[i]!;
    update((d) => ({ ...d, fallbacks: d.fallbacks.filter((_, j) => j !== i) }));
    setAnnouncement(`Removed ${removed.model || "fallback"}.`);
    const next = fallbacks[i + 1] ?? fallbacks[i - 1];
    if (next) pendingFocus.current = { key: next.key, control: "model" };
  };
  const add = () => {
    const key = newKey();
    const last = fallbacks.at(-1) ?? draft.primary;
    const provider = providers.some((p) => p.id === last.provider) ? last.provider : (providers[0]?.id ?? "");
    pendingFocus.current = { key, control: "model" };
    update((d) => ({ ...d, fallbacks: [...d.fallbacks, { key, provider, model: defaultModel(providers.find((p) => p.id === provider)) }] }));
  };

  const onRowKey = (i: number) => (e: KeyboardEvent<HTMLLIElement>) => {
    if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    const active = (document.activeElement as HTMLElement | null)?.dataset.control;
    move(i, e.key === "ArrowUp" ? i - 1 : i + 1, active === "up" || active === "down" ? active : "model");
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col">
        <span id="fallbacks-label" className="text-[13px] font-medium">
          Fallback chain
        </span>
        <span className="text-[12px] text-subtle">
          Tried in order when the primary errors, hits a rate limit or times out. Reorder with the arrows or Alt+↑/↓.
        </span>
      </div>
      {fallbacks.length > 0 && (
        <ol ref={listRef} aria-labelledby="fallbacks-label" className="@container m-0 flex list-none flex-col gap-1.5 p-0">
          {fallbacks.map((f, i) => {
            const err = errors[`fallbacks.${i}`];
            return (
              <li key={f.key} data-fallback={f.key} onKeyDown={onRowKey(i)} className="flex flex-col gap-1">
                <div className="flex items-start gap-2 rounded-control border border-line bg-surface p-1.5 aria-invalid:border-danger" aria-invalid={!!err || undefined}>
                  <span className="mt-2 shrink-0 text-center font-mono text-[12px] text-subtle" aria-hidden="true">
                    {i + 1}/{fallbacks.length}
                  </span>
                  <div className="grid min-w-0 flex-1 grid-cols-1 gap-1.5 @xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
                    <ProviderSelect
                      aria-label={`Fallback ${i + 1} provider`}
                      providers={providers}
                      value={f.provider}
                      onChange={(pid) => setAt(i, { ...f, ...pickProvider(f, pid) })}
                    />
                    <div data-control="model" className="contents">
                      <ModelCombobox aria-label={`Fallback ${i + 1} model`} invalid={!!err} providerId={f.provider} value={f.model} onChange={(model) => setAt(i, { ...f, model })} />
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center">
                    <IconButton data-control="up" label={`Move fallback ${i + 1} up`} size="sm" disabled={i === 0} onClick={() => move(i, i - 1, "up")}>
                      <Icon.ChevronDown size={14} className="rotate-180" />
                    </IconButton>
                    <IconButton
                      data-control="down"
                      label={`Move fallback ${i + 1} down`}
                      size="sm"
                      disabled={i === fallbacks.length - 1}
                      onClick={() => move(i, i + 1, "down")}
                    >
                      <Icon.ChevronDown size={14} />
                    </IconButton>
                    <IconButton data-control="remove" label={`Remove fallback ${i + 1}`} size="sm" onClick={() => remove(i)}>
                      <Icon.Close size={14} />
                    </IconButton>
                  </div>
                </div>
                {err && <p className="m-0 pl-8 text-[12px] text-danger">{err}</p>}
              </li>
            );
          })}
        </ol>
      )}
      <Button size="sm" className="self-start" icon={<Icon.Plus size={14} />} disabled={fallbacks.length >= MAX_FALLBACKS || providers.length === 0} onClick={add}>
        Add fallback
      </Button>
      {providers.length === 0 && <span className="text-[12px] text-subtle">Add a provider to choose a fallback.</span>}
      {fallbacks.length >= MAX_FALLBACKS && <p className="m-0 text-[12px] text-subtle">That's the most a bot can have ({MAX_FALLBACKS}).</p>}
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </div>
  );
}

function OpenRouterAdvanced({ value, onChange }: { value: OpenRouterDraft; onChange: (v: OpenRouterDraft) => void }) {
  const set = <K extends keyof OpenRouterDraft>(k: K, v: OpenRouterDraft[K]) => onChange({ ...value, [k]: v });
  const count = (["sort", "allowFallbacks", "dataCollection"] as const).filter((k) => value[k]).length + (["order", "only", "ignore"] as const).filter((k) => value[k].length).length;
  return (
    <details className="group rounded-control border border-line" open={count > 0 || undefined}>
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 px-3 text-[13px] font-medium [&::-webkit-details-marker]:hidden">
        <Icon.ChevronRight size={14} className="transition-transform group-open:rotate-90" />
        Advanced: OpenRouter provider routing
        {count > 0 && <span className="text-[12px] font-normal text-subtle">· {count} set</span>}
      </summary>
      <div className="flex flex-col gap-4 border-t border-line p-3">
        <p className="m-0 text-[12px] text-subtle">
          OpenRouter can serve one model from several hosts. These choose which hosts it may use. They apply only to models routed through OpenRouter.
        </p>
        <Pair>
          <Field label="Prefer hosts by" hint="How OpenRouter ranks the hosts it can use.">
            {({ id, describedBy }) => (
              <Select id={id} aria-describedby={describedBy} value={value.sort} onChange={(e) => set("sort", e.target.value as OpenRouterDraft["sort"])}>
                <option value="">OpenRouter's default (balanced)</option>
                <option value="price">Lowest price</option>
                <option value="throughput">Highest throughput</option>
                <option value="latency">Lowest latency</option>
              </Select>
            )}
          </Field>
          <Field label="Data collection" hint="Whether hosts that may store or train on prompts are allowed.">
            {({ id, describedBy }) => (
              <Select id={id} aria-describedby={describedBy} value={value.dataCollection} onChange={(e) => set("dataCollection", e.target.value as OpenRouterDraft["dataCollection"])}>
                <option value="">OpenRouter account default</option>
                <option value="allow">Allow</option>
                <option value="deny">Deny (no prompt storage)</option>
              </Select>
            )}
          </Field>
        </Pair>
        <Field label="Try these hosts first" hint="Host slugs in order, e.g. anthropic, together. Enter or comma adds one.">
          {({ id, describedBy }) => <ChipsInput id={id} describedBy={describedBy} values={value.order} onChange={(v) => set("order", v)} placeholder="host slug" />}
        </Field>
        <Pair>
          <Field label="Only use these hosts" hint="Empty allows every host.">
            {({ id, describedBy }) => <ChipsInput id={id} describedBy={describedBy} values={value.only} onChange={(v) => set("only", v)} placeholder="host slug" />}
          </Field>
          <Field label="Never use these hosts" hint="Skipped even if listed above.">
            {({ id, describedBy }) => <ChipsInput id={id} describedBy={describedBy} values={value.ignore} onChange={(v) => set("ignore", v)} placeholder="host slug" />}
          </Field>
        </Pair>
        <Field label="Other hosts when these fail" hint="Whether OpenRouter may go past your list when the listed hosts are down.">
          {({ id, describedBy }) => (
            <Select id={id} aria-describedby={describedBy} className="max-w-[320px]" value={value.allowFallbacks} onChange={(e) => set("allowFallbacks", e.target.value as OpenRouterDraft["allowFallbacks"])}>
              <option value="">OpenRouter's default (allowed)</option>
              <option value="yes">Allowed</option>
              <option value="no">Not allowed</option>
            </Select>
          )}
        </Field>
      </div>
    </details>
  );
}
