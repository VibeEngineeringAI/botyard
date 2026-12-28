import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import type { ModelProfile, ModelProfileInput, ModelProfilePatch, ModelTier, PublicProvider, ReasoningEffort, TokenPrice } from "@botyard/core";
import { LIST_PRICES_AS_OF, listPrice } from "@botyard/core/rules";
import { api, errorMessage, type List, type ProviderModel } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { Button, Checkbox, Dialog, Field, Icon, Input, Select, Switch, Textarea, useToast } from "../../ui/index.ts";
import { ModelCombobox } from "../bots/ModelCombobox.tsx";
import { ProviderSelect } from "../bots/parts.tsx";
import { formatUtcDate } from "../settings/openrouterConnect.ts";
import { MODEL_TIER_LABEL, perMTok, priceText } from "./logic.ts";

export interface ProfileDraft {
  label: string;
  provider: string;
  model: string;
  tier: ModelTier;
  contextTokens: string;
  workingTokens: string;
  maxOutputTokens: string;
  tools: boolean;
  images: boolean;
  reasoning: boolean;
  effort: "" | ReasoningEffort;
  priceIn: string;
  /** Input the provider reads from its prompt cache. Optional: without it cached input costs what input costs. */
  priceCached: string;
  priceOut: string;
  /** Not editable here: kept so that saving does not drop a cache-write price set through the API. */
  priceCacheWrite?: number;
  enabled: boolean;
  notes: string;
}

export type AutoFillField = "label" | "contextTokens" | "workingTokens" | "tools" | "images" | "reasoning";

export function profileDraft(p: ModelProfile | undefined, providers: PublicProvider[]): ProfileDraft {
  if (!p) {
    const provider = providers.find((x) => x.kind === "openrouter") ?? providers[0];
    return {
      label: "",
      provider: provider?.id ?? "",
      model: provider?.kind === "mock" ? "demo" : "",
      tier: "medium",
      contextTokens: "128000",
      workingTokens: "",
      maxOutputTokens: "",
      tools: true,
      images: false,
      reasoning: false,
      effort: "",
      priceIn: "",
      priceCached: "",
      priceOut: "",
      enabled: true,
      notes: "",
    };
  }
  return {
    label: p.label,
    provider: p.provider,
    model: p.model,
    tier: p.tier,
    contextTokens: String(p.contextTokens),
    workingTokens: p.workingTokens === undefined ? "" : String(p.workingTokens),
    maxOutputTokens: p.maxOutputTokens === undefined ? "" : String(p.maxOutputTokens),
    tools: p.supports.tools,
    images: p.supports.images,
    reasoning: p.supports.reasoning,
    effort: p.effort ?? "",
    priceIn: p.price ? String(p.price.inputPerMTok) : "",
    priceCached: p.price?.cacheReadPerMTok !== undefined ? String(p.price.cacheReadPerMTok) : "",
    priceOut: p.price ? String(p.price.outputPerMTok) : "",
    ...(p.price?.cacheWritePerMTok !== undefined ? { priceCacheWrite: p.price.cacheWritePerMTok } : {}),
    enabled: p.enabled,
    notes: p.notes,
  };
}

/**
 * Fills whatever a listed model states into `draft`, without overwriting any
 * field the person has edited by hand (except an empty name). The model's
 * output limit is only shown, not filled in: every call would ask for all of it.
 */
export function applyListedModel(draft: ProfileDraft, listed: ProviderModel, touched: ReadonlySet<AutoFillField>): ProfileDraft {
  const next: ProfileDraft = { ...draft };
  const name = listed.name?.trim();
  if (name && (!touched.has("label") || !draft.label.trim())) next.label = name.slice(0, 80);
  if (listed.contextLength !== undefined && listed.contextLength >= 1000 && !touched.has("contextTokens")) {
    next.contextTokens = String(Math.floor(listed.contextLength));
  }
  if (listed.workingTokens !== undefined && listed.workingTokens >= 1000 && !touched.has("workingTokens")) {
    next.workingTokens = String(Math.floor(listed.workingTokens));
  }
  if (listed.supports?.tools !== undefined && !touched.has("tools")) next.tools = listed.supports.tools;
  if (listed.supports?.images !== undefined && !touched.has("images")) next.images = listed.supports.images;
  if (listed.supports?.reasoning !== undefined && !touched.has("reasoning")) next.reasoning = listed.supports.reasoning;
  return next;
}

export function validateProfile(d: ProfileDraft): Partial<Record<keyof ProfileDraft, string>> {
  const e: Partial<Record<keyof ProfileDraft, string>> = {};
  if (!d.label.trim()) e.label = "Give the profile a name admins will recognise.";
  else if (d.label.trim().length > 80) e.label = "Keep the name to 80 characters or fewer.";
  if (!d.provider) e.provider = "Choose a provider.";
  if (!d.model.trim()) e.model = "Enter the model slug.";
  const ctx = Number(d.contextTokens);
  if (!Number.isInteger(ctx) || ctx < 1000) e.contextTokens = "Enter the context window in tokens, at least 1000.";
  if (d.workingTokens.trim() !== "") {
    const w = Number(d.workingTokens);
    if (!Number.isInteger(w) || w < 1000) e.workingTokens = "Enter a whole number of tokens, at least 1000, or leave it empty.";
    else if (!e.contextTokens && w > ctx) e.workingTokens = "Can't be larger than the context window.";
  }
  if (d.maxOutputTokens.trim() !== "") {
    const n = Number(d.maxOutputTokens);
    if (!Number.isInteger(n) || n < 1) e.maxOutputTokens = "Enter a whole number of tokens, or leave it empty.";
  }
  const priceIn = d.priceIn.trim();
  const priceOut = d.priceOut.trim();
  const badPrice = (s: string) => s !== "" && !(Number.isFinite(Number(s)) && Number(s) >= 0);
  const priceCached = d.priceCached.trim();
  if (badPrice(priceIn)) e.priceIn = "Enter a price in US dollars, like 3 or 0.25.";
  if (badPrice(priceOut)) e.priceOut = "Enter a price in US dollars, like 15 or 1.25.";
  if (badPrice(priceCached)) e.priceCached = "Enter a price in US dollars, like 0.3, or leave it empty.";
  if (!e.priceIn && !e.priceOut && (priceIn === "") !== (priceOut === "")) e[priceIn === "" ? "priceIn" : "priceOut"] = "Enter both prices, or neither.";
  else if (!e.priceCached && priceCached !== "" && priceIn === "" && priceOut === "") e.priceCached = "Enter the input and output prices too, or leave all three empty.";
  return e;
}

export function toProfileInput(d: ProfileDraft): ModelProfileInput {
  const hasPrice = d.priceIn.trim() !== "" && d.priceOut.trim() !== "";
  return {
    label: d.label.trim(),
    provider: d.provider,
    model: d.model.trim(),
    tier: d.tier,
    contextTokens: Number(d.contextTokens),
    ...(d.workingTokens.trim() !== "" && { workingTokens: Number(d.workingTokens) }),
    ...(d.maxOutputTokens.trim() !== "" && { maxOutputTokens: Number(d.maxOutputTokens) }),
    supports: { tools: d.tools, images: d.images, reasoning: d.reasoning },
    ...(d.reasoning && d.effort && { effort: d.effort }),
    ...(hasPrice && {
      price: {
        inputPerMTok: Number(d.priceIn),
        outputPerMTok: Number(d.priceOut),
        ...(d.priceCached.trim() !== "" && { cacheReadPerMTok: Number(d.priceCached) }),
        ...(d.priceCacheWrite !== undefined && { cacheWritePerMTok: d.priceCacheWrite }),
      },
    }),
    enabled: d.enabled,
    notes: d.notes.trim(),
  };
}

/**
 * What an empty "Cached input price" stands for. With a price of your own,
 * cached input is charged at your input price; the published cached price only
 * applies while the profile has no price of its own.
 */
export function cachedPlaceholder(d: Pick<ProfileDraft, "priceIn" | "priceOut">, published: TokenPrice | undefined): string {
  const own = d.priceIn.trim() !== "" || d.priceOut.trim() !== "";
  return !own && published ? perMTok(published.cacheReadPerMTok ?? published.inputPerMTok).slice(1) : "Same as input";
}

/** The same for an existing profile: emptied optional fields send null so the server clears them. */
export function toProfilePatch(d: ProfileDraft): ModelProfilePatch {
  const input = toProfileInput(d);
  return {
    ...input,
    price: input.price ?? null,
    maxOutputTokens: input.maxOutputTokens ?? null,
    workingTokens: input.workingTokens ?? null,
    effort: input.effort ?? null,
  };
}

/**
 * Create (no `profile`) or edit a model profile. Render it only while open, so a save already sent from an earlier
 * opening never closes a later one. A save made offline is taken back by Cancel, closing or leaving (see
 * lib/takeBack.ts). What is sent is the draft as confirmed; the fields are disabled until it answers.
 */
export function ProfileDialog({ open, onClose, profile, providers }: { open: boolean; onClose: () => void; profile?: ModelProfile; providers: PublicProvider[] }) {
  const client = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState(() => profileDraft(profile, providers));
  const [submitted, setSubmitted] = useState(false);
  // Fields the person has edited by hand are never overwritten when picking a listed model.
  const touched = useRef<Set<AutoFillField>>(new Set(profile ? ["label"] : []));
  const errors = submitted ? validateProfile(draft) : {};
  const set = <K extends keyof ProfileDraft>(k: K, v: ProfileDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const edit = <K extends AutoFillField>(k: K, v: ProfileDraft[K]) => {
    touched.current.add(k);
    set(k, v);
  };
  // The provider's model list (already loaded by the combobox) supplies context, working size, capabilities, price hints and retirement dates.
  const provider = providers.find((p) => p.id === draft.provider);
  // What a call is charged at when the fields below are left empty.
  const published = listPrice(provider?.kind, draft.model);
  const ownPrice = draft.priceIn.trim() !== "" || draft.priceOut.trim() !== "" || draft.priceCached.trim() !== "";
  const listed = useQuery<List<ProviderModel>>({ queryKey: qk.providers.models(draft.provider), queryFn: () => api.providers.models(draft.provider), enabled: false });
  const selectedModel = listed.data?.items.find((m) => m.id === draft.model);
  const listedPrice = provider?.kind === "openrouter" ? selectedModel?.price : undefined;
  const hintPrice = published ?? listedPrice;

  const save = useDiscardableMutation({
    mutationFn: (d: ProfileDraft) => (profile ? api.models.updateProfile(profile.id, toProfilePatch(d)) : api.models.createProfile(toProfileInput(d))),
    onSuccess: (saved: ModelProfile) => {
      void client.invalidateQueries({ queryKey: qk.models.all });
      if (guard.shown.current) onClose();
      else toast.success(profile ? `${saved.label} saved.` : `${saved.label} added.`);
    },
    onError: (err) => {
      if (!guard.shown.current) toast.error(`${profile ? `${profile.label} was not saved.` : "The profile was not added."} ${errorMessage(err)}`);
    },
  });
  const guard = useTakeBack(open, [save], onClose);

  return (
    <Dialog
      open={open}
      onClose={guard.close}
      title={profile ? `Edit ${profile.label}` : "New model profile"}
      description="A model the workspace may use. Policies decide which tasks get it."
      className="w-[min(640px,calc(100vw-32px))]"
      onSubmit={() => {
        setSubmitted(true);
        if (Object.keys(validateProfile(draft)).length === 0) guard.once(() => save.mutate(draft));
      }}
      footer={
        <>
          <Button disabled={guard.sending} onClick={guard.close}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={save.isPending}>
            {profile ? "Save" : "Add profile"}
          </Button>
        </>
      }
    >
      <fieldset disabled={save.isPending} className="@container m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
        <Field label="Name" hint='What admins see, e.g. "Sonnet (OpenRouter)".' error={errors.label}>
          {({ id, describedBy, invalid }) => (
            <Input id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} value={draft.label} onChange={(e) => edit("label", e.target.value)} />
          )}
        </Field>
        <div className="grid grid-cols-1 gap-3 @md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <Field label="Provider" error={errors.provider}>
            {({ id, describedBy, invalid }) => (
              <ProviderSelect
                id={id}
                describedBy={describedBy}
                invalid={invalid}
                providers={providers}
                value={draft.provider}
                onChange={(pid) => setDraft((d) => ({ ...d, provider: pid, model: providers.find((p) => p.id === pid)?.kind === "mock" ? "demo" : d.model }))}
              />
            )}
          </Field>
          <Field label="Model" hint="Pick from the provider's list or type any slug." error={errors.model}>
            {({ id, describedBy, invalid }) => (
              <ModelCombobox
                id={id}
                describedBy={describedBy}
                invalid={invalid}
                providerId={draft.provider}
                value={draft.model}
                onChange={(model) => {
                  const found = listed.data?.items.find((m) => m.id === model);
                  setDraft((d) => {
                    const next = { ...d, model };
                    return found ? applyListedModel(next, found, touched.current) : next;
                  });
                }}
              />
            )}
          </Field>
        </div>
        {selectedModel?.retiresAt !== undefined && (
          <p role="status" className="m-0 flex items-center gap-2 rounded-control bg-sunken px-3 py-2 text-[13px]">
            <Icon.Info size={16} className="shrink-0 text-subtle" />
            <span>The provider stops serving this model on {formatUtcDate(selectedModel.retiresAt)}.</span>
          </p>
        )}
        <div className="grid grid-cols-1 gap-3 @md:grid-cols-3">
          <Field label="Tier" hint="How capable and costly it is.">
            {({ id, describedBy }) => (
              <Select id={id} aria-describedby={describedBy} value={draft.tier} onChange={(e) => set("tier", e.target.value as ModelTier)}>
                {(Object.keys(MODEL_TIER_LABEL) as ModelTier[]).map((t) => (
                  <option key={t} value={t}>
                    {MODEL_TIER_LABEL[t]}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="Context window" hint="In tokens." error={errors.contextTokens}>
            {({ id, describedBy, invalid }) => (
              <Input id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} inputMode="numeric" className="font-mono" value={draft.contextTokens} onChange={(e) => edit("contextTokens", e.target.value)} />
            )}
          </Field>
          <Field label="Max output" hint={selectedModel?.maxOutputTokens ? `Tokens. Optional, up to ${selectedModel.maxOutputTokens.toLocaleString("en-US")}.` : "Tokens. Optional."} error={errors.maxOutputTokens}>
            {({ id, describedBy, invalid }) => (
              <Input id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} inputMode="numeric" className="font-mono" placeholder="Automatic" value={draft.maxOutputTokens} onChange={(e) => set("maxOutputTokens", e.target.value)} />
            )}
          </Field>
        </div>
        <Field
          label="Summarize above"
          hint="Tokens. Optional. Older messages are summarized before a conversation grows past about this size, which keeps long chats affordable."
          error={errors.workingTokens}
        >
          {({ id, describedBy, invalid }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              inputMode="numeric"
              className="max-w-[260px] font-mono"
              placeholder="Whole window"
              value={draft.workingTokens}
              onChange={(e) => edit("workingTokens", e.target.value)}
            />
          )}
        </Field>
        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
          <legend className="mb-1.5 p-0 text-[13px] font-medium">Supports</legend>
          <div className="flex flex-wrap gap-x-6 gap-y-2">
            <Checkbox label="Tools" checked={draft.tools} onChange={(e) => edit("tools", e.target.checked)} />
            <Checkbox label="Images" checked={draft.images} onChange={(e) => edit("images", e.target.checked)} />
            <Checkbox label="Reasoning" checked={draft.reasoning} onChange={(e) => edit("reasoning", e.target.checked)} />
          </div>
        </fieldset>
        {draft.reasoning && (
          <Field label="Reasoning effort" className="max-w-[260px]">
            {({ id, describedBy }) => (
              <Select id={id} aria-describedby={describedBy} value={draft.effort} onChange={(e) => set("effort", e.target.value as ProfileDraft["effort"])}>
                <option value="">Model default</option>
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
              </Select>
            )}
          </Field>
        )}
        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
          <legend className="mb-1.5 p-0 text-[13px] font-medium">Price, in US dollars per million tokens</legend>
          <div className="grid grid-cols-1 gap-3 @md:grid-cols-3">
            <Field label="Input price" error={errors.priceIn}>
              {({ id, describedBy, invalid }) => (
                <Input id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} inputMode="decimal" className="font-mono" placeholder={hintPrice ? perMTok(hintPrice.inputPerMTok).slice(1) : "Unknown"} value={draft.priceIn} onChange={(e) => set("priceIn", e.target.value)} />
              )}
            </Field>
            <Field label="Cached input price" error={errors.priceCached}>
              {({ id, describedBy, invalid }) => (
                <Input id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} inputMode="decimal" className="font-mono" placeholder={cachedPlaceholder(draft, hintPrice)} value={draft.priceCached} onChange={(e) => set("priceCached", e.target.value)} />
              )}
            </Field>
            <Field label="Output price" error={errors.priceOut}>
              {({ id, describedBy, invalid }) => (
                <Input id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} inputMode="decimal" className="font-mono" placeholder={hintPrice ? perMTok(hintPrice.outputPerMTok).slice(1) : "Unknown"} value={draft.priceOut} onChange={(e) => set("priceOut", e.target.value)} />
              )}
            </Field>
          </div>
          <p aria-label="How calls to this model are priced" className="m-0 text-[12.5px] text-subtle">
            {provider?.kind === "openrouter"
              ? listedPrice
                ? `OpenRouter reports what each call cost (listed at ${priceText(listedPrice)}). A price here is only used for a call it reports no cost for.`
                : "OpenRouter reports what each call cost. A price here is only used for a call it reports no cost for."
              : published
                ? ownPrice
                  ? `Your price is used instead of ${provider?.name ?? "the provider"}'s published one (${priceText(published)}). Empty all three fields to go back to it.`
                  : `Leave these empty to use ${provider?.name ?? "the provider"}'s published price: ${priceText(published)}, as checked on ${new Date(`${LIST_PRICES_AS_OF}T00:00:00Z`).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" })}. Enter your own if you pay something else.`
                : ownPrice
                  ? "Costs of this model are estimated from this price."
                  : "No published price is known for this model here. Until it has a price, its tokens are counted and its cost is not."}
          </p>
        </fieldset>
        <Field label="Notes" hint="Optional. Only admins see them.">
          {({ id, describedBy }) => <Textarea id={id} aria-describedby={describedBy} maxLength={500} value={draft.notes} onChange={(e) => set("notes", e.target.value)} />}
        </Field>
        <Switch label="Enabled: policies may use it" checked={draft.enabled} onChange={(v) => set("enabled", v)} className="self-start" />
        {save.isPaused && (
          <p role="status" className="m-0 text-[13px] text-subtle">
            {profile
              ? `You're offline. ${profile.label} will be saved when you're back online. Cancel to leave it as it was.`
              : "You're offline. The profile will be added when you're back online. Cancel to not add it."}
          </p>
        )}
        {save.error && (
          <p role="alert" className="m-0 text-[13px] text-danger">
            {errorMessage(save.error)}
          </p>
        )}
      </fieldset>
    </Dialog>
  );
}
