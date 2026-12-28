import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import type { ProviderKind, PublicProvider } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { nativeShell, openInSystemBrowser } from "../../lib/native.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { Button, Checkbox, Dialog, Field, Icon, IconButton, Input, Pill, useToast } from "../../ui/index.ts";
import { openRouterConnectOrigin, rememberConnectIntent, runQuickSetup } from "./openrouterConnect.ts";
import { useUnsavedChanges } from "./useUnsavedChanges.tsx";
import {
  emptyProviderDraft,
  headerKey,
  kindLabel,
  DEFAULT_URL,
  needsApiKey,
  presetSummary,
  providerToDraft,
  toProviderInput,
  toProviderPatch,
  validateProvider,
  type ProviderDraft,
} from "./providerForm.ts";

const kinds: { value: ProviderKind; label: string; hint: string }[] = [
  { value: "openrouter", label: "OpenRouter", hint: "One key, hundreds of models from many vendors." },
  { value: "openai", label: "OpenAI", hint: "OpenAI models and Realtime voice, with an OpenAI key." },
  { value: "anthropic", label: "Anthropic", hint: "Claude models, with an Anthropic key." },
  { value: "google", label: "Google Gemini", hint: "Gemini models and Gemini Live voice, with a Google AI key." },
  { value: "xai", label: "xAI Grok", hint: "Grok models and Grok Voice, with an xAI key." },
  { value: "openai-compatible", label: "OpenAI-compatible", hint: "vLLM, Ollama, LiteLLM or another gateway." },
];

interface CodeFlow {
  state: string;
  url: string;
  blocked: boolean;
  isReconnect: boolean;
  setUpModels: boolean;
}

/**
 * Add a provider (`provider` undefined) or edit one. Render it only while open so each opening starts fresh, and a
 * save already sent from an earlier opening never closes a later one. A save made offline is taken back by Cancel,
 * closing or leaving (see lib/takeBack.ts), after the unsaved-changes question. What is sent is the draft as
 * confirmed; the fields are disabled until it answers. `onSaved` hears of each save that added a provider or sent a
 * new key, so the connection can be tested.
 */
export function ProviderDialog({
  provider,
  onClose,
  onSaved,
}: {
  provider?: PublicProvider;
  onClose: () => void;
  onSaved?: (saved: PublicProvider) => void;
}) {
  const client = useQueryClient();
  const toast = useToast();
  const formId = useId();
  const codeFormId = useId();
  const [base] = useState<ProviderDraft>(() => (provider ? providerToDraft(provider) : emptyProviderDraft()));
  const [draft, setDraft] = useState(base);
  const [submitted, setSubmitted] = useState(false);
  const [manualKey, setManualKey] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<unknown>(null);
  const [codeFlow, setCodeFlow] = useState<CodeFlow | null>(null);
  // Kept only in local component state so the one-time code never enters React Query caches, storage or URLs.
  const [code, setCode] = useState("");
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState<unknown>(null);
  const errors = validateProvider(draft, provider);
  const shown = submitted ? errors : {};
  const set = (patch: Partial<ProviderDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const readOnly = provider?.kind === "mock";
  const defaultUrl = DEFAULT_URL[draft.kind];
  // Only offered when adding: an existing provider has the Quick setup button on its card.
  const [setUpModels, setSetUpModels] = useState(true);
  const recommended = provider ? undefined : presetSummary(draft.kind);
  const openRouterConnectPrimary = !provider && draft.kind === "openrouter" && !manualKey;
  const canReconnectOpenRouter = Boolean(provider && provider.kind === "openrouter" && draft.kind === "openrouter");

  const save = useDiscardableMutation({
    mutationFn: ({ draft: d }: { draft: ProviderDraft; setUpModels: boolean }) =>
      provider ? api.providers.update(provider.id, toProviderPatch(provider, d)) : api.providers.create(toProviderInput(d)),
    onSuccess: (saved: PublicProvider, sent) => {
      void client.invalidateQueries({ queryKey: qk.providers.all });
      toast.success(provider ? `${saved.name} saved.` : `${saved.name} added.`);
      if (sent.setUpModels) void runQuickSetup(client, toast, saved);
      if (!provider || (sent.draft.keyAction === "replace" && sent.draft.apiKey.trim())) onSaved?.(saved);
      if (guard.shown.current) onClose();
    },
    onError: (err) => {
      if (!guard.shown.current) toast.error(`${provider ? `${provider.name} was not saved.` : "The provider was not added."} ${errorMessage(err)}`);
    },
  });
  const guard = useTakeBack(true, [save], onClose);
  const busy = guard.sending || connecting || finishing;
  // Once a save is on its way the draft is not being lost, so route changes are not blocked and report the outcome as a toast.
  const { dialog, requestClose, cancelClose, resetBlocker } = useUnsavedChanges(
    !codeFlow && !openRouterConnectPrimary && JSON.stringify(draft) !== JSON.stringify(base) && !guard.sending,
    "Your unsaved provider changes will be lost.",
  );
  // A save already on its way can't be called back, so closing the dialog waits for it.
  const dismiss = () => {
    if (busy) return;
    setCode("");
    requestClose(guard.close);
  };
  // A save confirmed offline goes out when the connection returns. If "Leave without saving?" is open then
  // (from closing or a route change), its Discard could no longer take the save back, so the question goes
  // and the dialog waits for the answer.
  useEffect(() => {
    if (guard.sending) {
      cancelClose();
      resetBlocker();
    }
  }, [guard.sending, cancelClose, resetBlocker]);

  const submit = () => {
    setSubmitted(true);
    if (Object.keys(errors).length === 0) guard.once(() => save.mutate({ draft, setUpModels: Boolean(recommended) && setUpModels }));
  };

  const startConnect = async () => {
    if (busy) return;
    setConnectError(null);
    setConnecting(true);
    try {
      const origin = openRouterConnectOrigin();
      const isReconnect = canReconnectOpenRouter;
      const shouldQuickSetup = !isReconnect && Boolean(recommended) && setUpModels;
      const res = await api.providers.connectOpenRouter({
        ...(origin ? { origin } : {}),
        ...(isReconnect && provider ? { providerId: provider.id } : {}),
      });
      if (res.mode === "redirect") {
        rememberConnectIntent(res.state, {
          mode: isReconnect ? "reconnect" : "new",
          setUpModels: shouldQuickSetup,
          ...(isReconnect && provider ? { providerId: provider.id } : {}),
        });
        window.location.assign(res.url);
        return;
      }
      let blocked = false;
      if (nativeShell()) {
        openInSystemBrowser(res.url);
      } else {
        // Not the "noopener" feature: with it `open` answers null even when the tab opened.
        const opened = window.open(res.url, "_blank");
        if (opened) opened.opener = null;
        else blocked = true;
      }
      setCode("");
      setFinishError(null);
      setCodeFlow({
        state: res.state,
        url: res.url,
        blocked,
        isReconnect,
        setUpModels: shouldQuickSetup,
      });
    } catch (err) {
      setConnectError(err);
    } finally {
      setConnecting(false);
    }
  };

  const finishCode = async () => {
    if (!codeFlow || finishing) return;
    const trimmed = code.trim();
    if (!trimmed) return;
    setFinishError(null);
    setFinishing(true);
    try {
      const saved = await api.providers.finishOpenRouter({ state: codeFlow.state, code: trimmed });
      setCode("");
      setCodeFlow(null);
      void client.invalidateQueries({ queryKey: qk.providers.all });
      toast.success(codeFlow.isReconnect ? `${saved.name} reconnected.` : `${saved.name} added.`);
      if (!codeFlow.isReconnect && codeFlow.setUpModels) void runQuickSetup(client, toast, saved);
      onSaved?.(saved);
      onClose();
    } catch (err) {
      setFinishError(err);
    } finally {
      setFinishing(false);
    }
  };

  return (
    <>
      <Dialog
        open
        onClose={dismiss}
        title={provider ? `Edit ${provider.name}` : "Add a model provider"}
        description={provider ? kindLabel[provider.kind] : "Where bots send their model calls."}
        footer={
          codeFlow ? (
            <>
              <Button disabled={finishing} onClick={dismiss}>
                Cancel
              </Button>
              <Button type="submit" form={codeFormId} variant="primary" loading={finishing} disabled={!code.trim()}>
                Finish
              </Button>
            </>
          ) : openRouterConnectPrimary ? (
            <Button disabled={connecting} onClick={dismiss}>
              Cancel
            </Button>
          ) : (
            <>
              <Button disabled={busy} onClick={dismiss}>
                Cancel
              </Button>
              <Button type="submit" form={formId} variant="primary" loading={save.isPending}>
                {provider ? "Save provider" : "Add provider"}
              </Button>
            </>
          )
        }
      >
        {codeFlow ? (
          <form
            id={codeFormId}
            noValidate
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              void finishCode();
            }}
          >
            {codeFlow.blocked ? (
              <p role="status" className="m-0 rounded-control bg-sunken px-3 py-2.5 text-[13px]">
                Your browser blocked the new tab.{" "}
                <a href={codeFlow.url} target="_blank" rel="noopener noreferrer" className="font-medium underline">
                  Open OpenRouter
                </a>{" "}
                to sign in and approve a key, then paste the code below.
              </p>
            ) : (
              <p className="m-0 text-[13px] text-subtle">
                {nativeShell()
                  ? "OpenRouter opened in your browser. Sign in and approve a key, then paste the code below."
                  : "OpenRouter opened in a new tab. Sign in and approve a key, then paste the code below."}
              </p>
            )}
            <Field label="Paste the code OpenRouter shows you" hint="The code works for 10 minutes.">
              {({ id, describedBy }) => (
                <Input
                  id={id}
                  aria-describedby={describedBy}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={finishing}
                  className="font-mono text-[13px]"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                />
              )}
            </Field>
            {finishError !== null && (
              <p role="alert" className="m-0 flex items-start gap-2 rounded-control border border-danger px-3 py-2.5 text-[13px]">
                <Icon.Alert size={16} className="mt-0.5 shrink-0 text-danger" />
                <span>{errorMessage(finishError)}</span>
              </p>
            )}
          </form>
        ) : openRouterConnectPrimary ? (
          <div className="flex flex-col gap-4">
            <KindPicker kind={draft.kind} onChange={(kind) => { set({ kind }); setConnectError(null); }} />
            <div className="flex flex-col gap-3 rounded-panel border border-line bg-sunken p-4">
              <p className="m-0 text-[13px] text-subtle">You sign in at OpenRouter and approve a key, nothing to copy.</p>
              {recommended && (
                <Checkbox
                  checked={setUpModels}
                  onChange={(e) => setSetUpModels(e.target.checked)}
                  label="Set up recommended models automatically"
                  description={`${recommended}. The default policy's Fast, Everyday and Heavy tiers switch to them.`}
                />
              )}
              {connectError !== null && (
                <p role="alert" className="m-0 flex items-start gap-2 rounded-control border border-danger bg-surface px-3 py-2.5 text-[13px]">
                  <Icon.Alert size={16} className="mt-0.5 shrink-0 text-danger" />
                  <span>{errorMessage(connectError)}</span>
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="primary" loading={connecting} onClick={() => void startConnect()}>
                  Connect with OpenRouter
                </Button>
                <Button variant="ghost" disabled={connecting} onClick={() => { setConnectError(null); setManualKey(true); }}>
                  Use an API key instead
                </Button>
              </div>
            </div>
          </div>
        ) : (
        <form
          id={formId}
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          {save.isPaused && (
            <p role="status" className="m-0 text-[13px] text-subtle">
              {provider
                ? `You're offline. ${provider.name} will be saved when you're back online. Cancel to leave it as it was.`
                : "You're offline. The provider will be added when you're back online. Cancel to not add it."}
            </p>
          )}
          {save.error && (
            <p role="alert" className="m-0 flex items-start gap-2 rounded-control border border-danger px-3 py-2.5 text-[13px]">
              <Icon.Alert size={16} className="mt-0.5 shrink-0 text-danger" />
              <span>
                <strong className="font-semibold">Couldn't save. </strong>
                {errorMessage(save.error)}
              </span>
            </p>
          )}
          <fieldset disabled={save.isPending || connecting} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
          <Field label="Name" hint="Shown in each bot's provider list." error={shown.name}>
            {({ id, describedBy, invalid }) => (
              <Input id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} maxLength={80} placeholder={draft.kind === "openai-compatible" ? "vLLM · gpu-box-1" : kindLabel[draft.kind]} value={draft.name} onChange={(e) => set({ name: e.target.value })} />
            )}
          </Field>

          {readOnly ? (
            <p className="m-0 rounded-control bg-sunken px-3 py-2.5 text-[13px] text-subtle">
              The built-in demo model answers with canned replies, so you can try Botyard without an API key. Only its name can be changed.
            </p>
          ) : (
            <>
              <KindPicker kind={draft.kind} onChange={(kind) => { set({ kind }); setConnectError(null); }} />

              <Field
                label={defaultUrl ? "Base URL (optional)" : "Base URL"}
                hint={defaultUrl ? `Leave empty for ${defaultUrl}.` : "The address that ends in /v1, where /models and /chat/completions live."}
                error={shown.baseUrl}
              >
                {({ id, describedBy, invalid }) => (
                  <Input
                    id={id}
                    aria-describedby={describedBy}
                    aria-invalid={invalid || undefined}
                    inputMode="url"
                    autoComplete="off"
                    spellCheck={false}
                    className="font-mono text-[13px]"
                    placeholder={defaultUrl ?? "http://10.0.4.12:8000/v1"}
                    value={draft.baseUrl}
                    onChange={(e) => set({ baseUrl: e.target.value })}
                  />
                )}
              </Field>

              {canReconnectOpenRouter && (
                <div className="flex flex-col gap-2 rounded-control bg-sunken px-3 py-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[13px] text-subtle">You sign in at OpenRouter and approve a key, nothing to copy.</span>
                    <Button size="sm" loading={connecting} onClick={() => void startConnect()}>
                      Reconnect
                    </Button>
                  </div>
                  {connectError !== null && (
                    <p role="alert" className="m-0 flex items-start gap-2 text-[12.5px] text-danger">
                      <Icon.Alert size={15} className="mt-0.5 shrink-0" />
                      <span>{errorMessage(connectError)}</span>
                    </p>
                  )}
                </div>
              )}

              {!provider && draft.kind === "openrouter" && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12.5px] text-subtle">Or sign in at OpenRouter instead of copying a key.</span>
                  <Button size="sm" variant="ghost" onClick={() => setManualKey(false)}>
                    Connect with OpenRouter
                  </Button>
                </div>
              )}

              <ApiKeyField provider={provider} draft={draft} set={set} error={shown.apiKey} openRouterEdit={canReconnectOpenRouter} />

              {draft.kind === "openrouter" && (
                <fieldset className="m-0 flex flex-col gap-2.5 border-0 p-0">
                  <legend className="mb-1 p-0 text-[13px] font-medium">Privacy and routing</legend>
                  <Checkbox
                    label="Only providers that don't keep our data"
                    checked={draft.zdr}
                    onChange={(e) => set({ zdr: e.target.checked })}
                  />
                  <Checkbox
                    label="Don't let providers store or train on our prompts"
                    checked={draft.denyDataCollection}
                    onChange={(e) => set({ denyDataCollection: e.target.checked })}
                  />
                  <p className="m-0 text-[12px] text-subtle">
                    These apply to every bot. A bot can be stricter, not looser, and fewer models may be available.
                  </p>
                </fieldset>
              )}

              {recommended && (
                <Checkbox
                  checked={setUpModels}
                  onChange={(e) => setSetUpModels(e.target.checked)}
                  label="Set up recommended models automatically"
                  description={`${recommended}. The default policy's Fast, Everyday and Heavy tiers switch to them.`}
                />
              )}
              <HeadersEditor draft={draft} setDraft={setDraft} error={shown.headers} />
            </>
          )}
          </fieldset>
        </form>
        )}
      </Dialog>
      {dialog}
    </>
  );
}

function KindPicker({ kind, onChange }: { kind: ProviderKind; onChange: (kind: ProviderKind) => void }) {
  return (
    <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
      <legend className="mb-1.5 p-0 text-[13px] font-medium">Type</legend>
      <div role="radiogroup" aria-label="Type" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {kinds.map((k) => (
          <button
            key={k.value}
            type="button"
            role="radio"
            aria-checked={kind === k.value}
            onClick={() => onChange(k.value)}
            className={cn(
              "flex cursor-pointer flex-col items-start gap-0.5 rounded-control border bg-surface px-3 py-2.5 text-left touch-target",
              kind === k.value ? "border-accent outline outline-1 outline-accent" : "border-line hover:bg-sunken",
            )}
          >
            <span className="text-[14px] font-semibold">{k.label}</span>
            <span className="text-[12px] text-subtle">{k.hint}</span>
          </button>
        ))}
      </div>
    </fieldset>
  );
}

const keySource: Partial<Record<ProviderKind, string>> = {
  openrouter: "From openrouter.ai/keys.",
  openai: "From platform.openai.com/api-keys.",
  anthropic: "From platform.claude.com/settings/keys.",
  google: "From aistudio.google.com/apikey.",
  xai: "From console.x.ai.",
};
const keyPlaceholder: Partial<Record<ProviderKind, string>> = {
  openrouter: "sk-or-v1-…",
  anthropic: "sk-ant-…",
  google: "AIza…",
  xai: "xai-…",
};

function ApiKeyField({
  provider,
  draft,
  set,
  error,
  openRouterEdit,
}: {
  provider?: PublicProvider;
  draft: ProviderDraft;
  set: (p: Partial<ProviderDraft>) => void;
  error?: string;
  openRouterEdit?: boolean;
}) {
  const id = useId();
  const hint = `${keySource[draft.kind] ?? "Leave empty if the server needs no key."} Stored encrypted; it is never shown again.`;
  const required = needsApiKey(draft.kind) && !provider?.hasApiKey;
  if (provider?.hasApiKey && draft.keyAction !== "replace") {
    return (
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] font-medium">API key</span>
        <div className="flex flex-wrap items-center gap-2">
          {draft.keyAction === "remove" ? (
            <>
              <Pill tone="danger">Will be removed on save</Pill>
              <Button size="sm" onClick={() => set({ keyAction: "keep" })}>
                Undo
              </Button>
            </>
          ) : (
            <>
              <Pill tone="ready" dot>
                Key saved
              </Pill>
              <Button size="sm" onClick={() => set({ keyAction: "replace", apiKey: "" })}>
                {openRouterEdit ? "Use an API key instead" : "Replace"}
              </Button>
              <Button size="sm" variant="danger" onClick={() => set({ keyAction: "remove", apiKey: "" })}>
                Remove key
              </Button>
            </>
          )}
        </div>
        <span className="text-[12px] text-subtle">The saved key is never sent back to this screen.</span>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-[13px] font-medium">
        {provider?.hasApiKey ? "New API key" : "API key"}
      </label>
      <div className="flex gap-2">
        <Input
          id={id}
          aria-describedby={error ? `${id}-error ${id}-hint` : `${id}-hint`}
          aria-invalid={error ? true : undefined}
          aria-required={required || undefined}
          type="password"
          autoComplete="off"
          spellCheck={false}
          className="font-mono text-[13px]"
          placeholder={keyPlaceholder[draft.kind] ?? "sk-…"}
          value={draft.apiKey}
          onChange={(e) => set({ apiKey: e.target.value })}
        />
        {provider?.hasApiKey && (
          <Button onClick={() => set({ keyAction: "keep", apiKey: "" })}>Keep current</Button>
        )}
      </div>
      {error && (
        <span id={`${id}-error`} className="text-[12px] text-danger">
          {error}
        </span>
      )}
      <span id={`${id}-hint`} className="text-[12px] text-subtle">
        {hint}
      </span>
    </div>
  );
}

function HeadersEditor({ draft, setDraft, error }: { draft: ProviderDraft; setDraft: (f: (d: ProviderDraft) => ProviderDraft) => void; error?: string }) {
  const setRow = (key: string, patch: { name?: string; value?: string }) =>
    setDraft((d) => ({ ...d, headers: d.headers.map((h) => (h.key === key ? { ...h, ...patch } : h)) }));
  return (
    <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
      <legend className="mb-0.5 p-0 text-[13px] font-medium">Extra headers</legend>
      <span className="text-[12px] text-subtle">Sent with every request, e.g. HTTP-Referer for OpenRouter or a gateway's tenant header. Not encrypted, so no secrets.</span>
      {draft.headers.map((h, i) => (
        <div key={h.key} className="flex items-center gap-2">
          <Input aria-label={`Header ${i + 1} name`} className="font-mono text-[13px]" placeholder="X-Header" value={h.name} onChange={(e) => setRow(h.key, { name: e.target.value })} />
          <Input aria-label={`Header ${i + 1} value`} className="font-mono text-[13px]" placeholder="value" value={h.value} onChange={(e) => setRow(h.key, { value: e.target.value })} />
          <IconButton label={`Remove header ${i + 1}`} onClick={() => setDraft((d) => ({ ...d, headers: d.headers.filter((x) => x.key !== h.key) }))}>
            <Icon.Close size={14} />
          </IconButton>
        </div>
      ))}
      {error && (
        <p role="alert" className="m-0 text-[12px] text-danger">
          {error}
        </p>
      )}
      <Button size="sm" className="self-start" icon={<Icon.Plus size={14} />} onClick={() => setDraft((d) => ({ ...d, headers: [...d.headers, { key: headerKey(), name: "", value: "" }] }))}>
        Add header
      </Button>
    </fieldset>
  );
}
