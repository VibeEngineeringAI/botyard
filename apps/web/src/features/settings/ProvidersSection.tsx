import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import type { PublicProvider } from "@botyard/core";
import { api, ApiError, errorMessage, type ProviderTestResult } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { clockTime } from "../../lib/format.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { Button, Card, Dialog, EmptyState, Icon, ListSkeleton, Mono, PageHeader, Pill, QueryState, Spinner, useToast } from "../../ui/index.ts";
import { ProviderDialog } from "./ProviderDialog.tsx";
import {
  clearPendingFinish,
  formatKeyStatus,
  getPendingFinish,
  runQuickSetup,
  startOpenRouterFinish,
  takeConnectIntent,
} from "./openrouterConnect.ts";
import { DEFAULT_URL, kindLabel, presetSummary } from "./providerForm.ts";
import { BackToModels } from "../models/ModelsLayout.tsx";

type ConnectBanner =
  | { kind: "cancelled" }
  | { kind: "error"; message: string; providerId?: string };

function withoutConnectParams(pathname: string, searchStr: string): string {
  const params = new URLSearchParams(searchStr);
  params.delete("state");
  params.delete("code");
  const rest = params.toString();
  return rest ? `${pathname}?${rest}` : pathname;
}

export function ProvidersSection() {
  const client = useQueryClient();
  const toast = useToast();
  const router = useRouter();
  const { pathname, searchStr } = useRouterState({ select: (s) => ({ pathname: s.location.pathname, searchStr: s.location.searchStr }) });
  const providers = useQuery({ queryKey: qk.providers.all, queryFn: api.providers.list });
  const [editing, setEditing] = useState<PublicProvider | "new" | null>(null);
  const [deleting, setDeleting] = useState<PublicProvider | null>(null);
  const [settingUp, setSettingUp] = useState<PublicProvider | null>(null);
  // The provider whose connection is tested once its card shows: just added, or given a new key. `n` makes each save count.
  const [autoTest, setAutoTest] = useState<{ id: string; n: number } | null>(null);
  const [pendingConnect, setPendingConnect] = useState<string | null>(null);
  const [connectBanner, setConnectBanner] = useState<ConnectBanner | null>(null);

  // Return from OpenRouter sign-in (?state=…&code=…): strip both from the URL first, then finish once per state.
  useEffect(() => {
    const params = new URLSearchParams(searchStr);
    const state = params.get("state");
    if (!state) return;
    const code = params.get("code");
    router.history.replace(withoutConnectParams(pathname, searchStr));
    if (code) {
      startOpenRouterFinish(state, code);
      setConnectBanner(null);
      setPendingConnect(state);
    } else if (!getPendingFinish(state)) {
      takeConnectIntent(state);
      setConnectBanner({ kind: "cancelled" });
    }
  }, [pathname, searchStr, router]);

  useEffect(() => {
    if (!pendingConnect) return;
    const entry = getPendingFinish(pendingConnect);
    if (!entry) return;
    let active = true;
    entry.promise.then(
      (saved) => {
        if (!active) return;
        clearPendingFinish(pendingConnect);
        setPendingConnect(null);
        setConnectBanner(null);
        void client.invalidateQueries({ queryKey: qk.providers.all });
        toast.success(entry.intent?.mode === "reconnect" ? `${saved.name} reconnected.` : `${saved.name} added.`);
        if (entry.intent?.mode === "new" && entry.intent.setUpModels) void runQuickSetup(client, toast, saved);
        setAutoTest((t) => ({ id: saved.id, n: (t?.n ?? 0) + 1 }));
      },
      (err: unknown) => {
        if (!active) return;
        clearPendingFinish(pendingConnect);
        setPendingConnect(null);
        setConnectBanner({ kind: "error", message: errorMessage(err), providerId: entry.intent?.providerId });
      },
    );
    return () => {
      active = false;
    };
  }, [pendingConnect, client, toast]);

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-ground">
      <PageHeader
        leading={<BackToModels />}
        title="Providers"
        subtitle="Model API connections"
        actions={
          <Button icon={<Icon.Plus size={14} />} onClick={() => setEditing("new")}>
            Add provider
          </Button>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto p-4 shell:p-6">
        {pendingConnect && (
          <Card role="status" className="mb-3 flex items-center gap-2.5 p-3.5 text-[13px]">
            <Spinner />
            <span>Finishing OpenRouter connection…</span>
          </Card>
        )}
        {connectBanner?.kind === "cancelled" && (
          <Card role="status" className="mb-3 flex flex-wrap items-center justify-between gap-2 p-3.5 text-[13px]">
            <span className="flex items-center gap-2">
              <Icon.Info size={16} className="shrink-0 text-subtle" />
              <span>OpenRouter sign-in was cancelled.</span>
            </span>
            <Button size="sm" onClick={() => setConnectBanner(null)}>
              Dismiss
            </Button>
          </Card>
        )}
        {connectBanner?.kind === "error" && (
          <Card role="alert" className="mb-3 flex flex-wrap items-center justify-between gap-2 border-danger p-3.5 text-[13px]">
            <span className="flex items-start gap-2">
              <Icon.Alert size={16} className="mt-0.5 shrink-0 text-danger" />
              <span>{connectBanner.message}</span>
            </span>
            <Button
              size="sm"
              onClick={() => {
                const target = connectBanner.providerId ? providers.data?.items.find((p) => p.id === connectBanner.providerId) : undefined;
                setConnectBanner(null);
                setEditing(target ?? "new");
              }}
            >
              Try again
            </Button>
          </Card>
        )}
        <QueryState
          query={providers}
          loading={<ListSkeleton rows={2} label="Loading providers" />}
          isEmpty={(d) => d.items.length === 0}
          empty={
            <Card>
              <EmptyState icon={<Icon.Plug />} title="No providers yet" action={<Button variant="primary" onClick={() => setEditing("new")}>Add provider</Button>}>
                Connect OpenRouter, OpenAI, Anthropic, Google Gemini, xAI Grok or your own OpenAI-compatible server so your bots have a model to talk to.
              </EmptyState>
            </Card>
          }
        >
          {(data) => (
            <ul className="m-0 flex list-none flex-col gap-3 p-0">
              {data.items.map((p) => (
                <li key={p.id}>
                  <ProviderCard
                    provider={p}
                    autoTest={autoTest?.id === p.id ? autoTest.n : undefined}
                    onEdit={() => setEditing(p)}
                    onDelete={() => setDeleting(p)}
                    onQuickSetup={() => setSettingUp(p)}
                  />
                </li>
              ))}
            </ul>
          )}
        </QueryState>
      </div>
      {editing && (
        <ProviderDialog
          provider={editing === "new" ? undefined : editing}
          onClose={() => setEditing(null)}
          onSaved={(saved) => setAutoTest((t) => ({ id: saved.id, n: (t?.n ?? 0) + 1 }))}
        />
      )}
      {deleting && <DeleteProviderDialog provider={deleting} onClose={() => setDeleting(null)} />}
      {settingUp && <QuickSetupDialog provider={settingUp} onClose={() => setSettingUp(null)} />}
    </main>
  );
}

const kindHint: Record<PublicProvider["kind"], string> = {
  openrouter: "Hosted router · many vendors",
  openai: "OpenAI's own API",
  anthropic: "Anthropic's own API",
  google: "Google Gemini API",
  xai: "xAI Grok API",
  "openai-compatible": "Self-hosted server or gateway",
  mock: "Canned replies · no key needed",
};

function ProviderCard({
  provider: p,
  autoTest,
  onEdit,
  onDelete,
  onQuickSetup,
}: {
  provider: PublicProvider;
  /** Changes to a new number when the connection should be tested without a click. */
  autoTest?: number;
  onEdit: () => void;
  onDelete: () => void;
  onQuickSetup: () => void;
}) {
  const test = useMutation({ mutationFn: () => api.providers.test(p.id) });
  const tested = useRef<number | undefined>(undefined);
  const { mutate } = test;
  useEffect(() => {
    if (autoTest === undefined || tested.current === autoTest) return;
    tested.current = autoTest;
    mutate();
  }, [autoTest, mutate]);
  const headerCount = Object.keys(p.headers).length;
  const hint = kindHint[p.kind];
  return (
    <Card className="flex flex-col gap-3 p-4 shell:p-5">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <strong className="font-semibold">{p.name}</strong>
        {p.name !== kindLabel[p.kind] && <Pill>{kindLabel[p.kind]}</Pill>}
        {p.kind !== "mock" &&
          (p.hasApiKey ? (
            <Pill tone="ready" dot>
              Key saved
            </Pill>
          ) : (
            <Pill tone="idle" dot="hollow">
              No key
            </Pill>
          ))}
        {p.openrouter?.zdr && <Pill>Zero data retention</Pill>}
        {p.openrouter?.dataCollection === "deny" && <Pill>No data collection</Pill>}
        <span className="ml-auto text-[12px] text-subtle max-sm:w-full max-sm:ml-0">{hint}</span>
      </div>
      {p.kind !== "mock" && (
        <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-[13px]">
          <dt className="text-subtle">Base URL</dt>
          <dd className="m-0 min-w-0 truncate">
            <Mono>{p.baseUrl ?? DEFAULT_URL[p.kind]}</Mono>
          </dd>
          <dt className="text-subtle">Headers</dt>
          <dd className="m-0 min-w-0 truncate">{headerCount ? <Mono>{Object.keys(p.headers).join(", ")}</Mono> : "None"}</dd>
        </dl>
      )}
      <div className="flex flex-wrap items-start gap-2">
        <Button size="sm" loading={test.isPending} onClick={() => test.mutate()}>
          Test connection
        </Button>
        <Button size="sm" onClick={onEdit}>
          Edit
        </Button>
        {presetSummary(p.kind) && (
          <Button size="sm" icon={<Icon.Brain size={14} />} onClick={onQuickSetup}>
            Quick setup models
          </Button>
        )}
        <Button size="sm" variant="danger" onClick={onDelete}>
          Delete
        </Button>
      </div>
      {test.isPending && !test.data && !test.error && (
        <p role="status" className="m-0 text-[13px] text-subtle">
          Testing the connection…
        </p>
      )}
      {(test.data || test.error) && (
        <TestResult result={test.error ? { ok: false, message: errorMessage(test.error) } : test.data!} at={test.submittedAt} onEdit={onEdit} />
      )}
    </Card>
  );
}

const testHeadline: Record<ProviderTestResult["code"], string> = {
  ok: "Connection works",
  key_not_checked: "Connected, key not checked",
  key_limited: "Key works, can't list models",
  no_key: "No API key",
  key_rejected: "API key rejected",
  no_credit: "Out of credit",
  rate_limited: "Rate limited",
  timeout: "Timed out",
  unreachable: "Can't reach the provider",
  bad_response: "Unexpected answer",
  provider_error: "Connection failed",
};

type TestOutcome = Omit<ProviderTestResult, "code"> & { code?: ProviderTestResult["code"] };

function TestResult({ result, at, onEdit }: { result: TestOutcome; at: number; onEdit: () => void }) {
  const headline = result.code ? testHeadline[result.code] : result.ok ? "Connection works" : "Connection failed";
  const unchecked = result.code === "key_not_checked";
  const limited = result.code === "key_limited";
  const keyProblem = result.code === "no_key" || result.code === "key_rejected";
  const keyStatus = formatKeyStatus(result.key);
  return (
    <div role="status" className="flex flex-col gap-1 rounded-control bg-sunken px-3 py-2.5 text-[13px]">
      <span className={cn("flex items-center gap-2 font-semibold", limited ? "text-ink" : !result.ok ? "text-danger" : unchecked ? "text-busy" : "text-ready")}>
        {limited ? <Icon.Info size={16} className="text-subtle" /> : !result.ok ? <Icon.Alert size={16} /> : unchecked ? <Icon.Info size={16} /> : <Icon.Check size={16} />}
        {headline}
      </span>
      <span>{result.message}</span>
      {keyStatus && <span className="text-[12.5px] text-subtle">{keyStatus}</span>}
      {keyProblem && (
        <Button size="sm" className="mt-1 self-start" onClick={onEdit}>
          {result.code === "no_key" ? "Add a key" : "Replace the key"}
        </Button>
      )}
      <Mono className="text-[12px] text-subtle">
        checked {clockTime(at)}
        {result.latencyMs !== undefined && ` · ${result.latencyMs} ms`}
      </Mono>
    </div>
  );
}

/** A Delete confirmed offline is taken back by Cancel, closing or leaving (see lib/takeBack.ts). */
function DeleteProviderDialog({ provider, onClose }: { provider: PublicProvider; onClose: () => void }) {
  const client = useQueryClient();
  const toast = useToast();
  const remove = useDiscardableMutation({
    mutationFn: (_: void) => api.providers.remove(provider.id),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: qk.providers.all });
      toast.success(`${provider.name} deleted.`);
      if (guard.shown.current) onClose();
    },
    onError: (err) => {
      if (!guard.shown.current) toast.error(`${provider.name} was not deleted. ${errorMessage(err)}`);
    },
  });
  const guard = useTakeBack(true, [remove], onClose);
  const inUse = remove.error instanceof ApiError && remove.error.status === 409;
  return (
    <Dialog
      open
      onClose={guard.close}
      title={`Delete ${provider.name}?`}
      footer={
        <>
          <Button disabled={guard.sending} onClick={guard.close}>
            {inUse ? "Close" : "Cancel"}
          </Button>
          {!inUse && (
            <Button variant="danger" loading={remove.isPending} onClick={() => guard.once(() => remove.mutate())}>
              Delete provider
            </Button>
          )}
        </>
      }
    >
      {remove.error ? (
        <div role="alert" className="flex items-start gap-2 text-[14px]">
          <Icon.Alert size={16} className="mt-0.5 shrink-0 text-danger" />
          <div className="flex flex-col gap-1">
            <strong className="font-semibold">{inUse ? `${provider.name} is still in use.` : "Couldn't delete it."}</strong>
            <span>{errorMessage(remove.error)}</span>
            {inUse && <span className="text-[13px] text-subtle">Switch those bots to another provider (primary, fallbacks and cheap-task model), then try again.</span>}
          </div>
        </div>
      ) : (
        <p className="m-0 text-[14px]">
          Bots can no longer use {provider.name}. {provider.hasApiKey && "Its saved API key is deleted too. "}This can't be undone.
        </p>
      )}
      {remove.isPaused && (
        <p role="status" className="m-0 mt-3 text-[13px] text-subtle">
          You're offline. {provider.name} will be deleted when you're back online. Cancel to keep it.
        </p>
      )}
    </Dialog>
  );
}

/**
 * Applies a provider's recommended models to the workspace default policy. It replaces that policy's
 * per-task choices, so it asks first.
 */
function QuickSetupDialog({ provider, onClose }: { provider: PublicProvider; onClose: () => void }) {
  const client = useQueryClient();
  const toast = useToast();
  const setup = useMutation({
    mutationFn: () => api.models.quickSetup({ providerId: provider.id }),
    onSuccess: ({ policy }) => {
      void client.invalidateQueries({ queryKey: qk.models.all });
      toast.success(`${policy.name} now uses ${provider.name}'s recommended models.`);
      onClose();
    },
  });
  return (
    <Dialog
      open
      onClose={() => {
        if (!setup.isPending) onClose();
      }}
      title={`Set up ${provider.name}'s recommended models?`}
      footer={
        <>
          <Button disabled={setup.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={setup.isPending} onClick={() => setup.mutate()}>
            Set up models
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2 text-[14px]">
        <p className="m-0">{presetSummary(provider.kind)}.</p>
        <p className="m-0 text-subtle">
          Adds a model profile for each one that is missing, and points the workspace default policy's Fast, Everyday and Heavy tiers at them. Any per-task choices in
          that policy are replaced; its voice model, complexity and compaction settings stay.
        </p>
        {setup.error && (
          <p role="alert" className="m-0 flex items-start gap-2 text-[13px]">
            <Icon.Alert size={16} className="mt-0.5 shrink-0 text-danger" />
            <span>
              <strong className="font-semibold">Couldn't set up the models. </strong>
              {errorMessage(setup.error)}
            </span>
          </p>
        )}
      </div>
    </Dialog>
  );
}
