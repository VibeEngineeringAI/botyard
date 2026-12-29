import { Link } from "@tanstack/react-router";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { ModelPolicy, ModelProfile, PublicProvider, TaskKind, TaskRoute } from "@botyard/core";
import { providerPresetFor, TASK_KINDS, TIERED_TASKS } from "@botyard/core/rules";
import { api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { BotBuddy } from "../../ui/BotBuddy.tsx";
import { Button, Icon, Select } from "../../ui/index.ts";

export function useConfiguredProvider(enabled: boolean) {
  const providers = useQuery({ queryKey: qk.providers.all, queryFn: api.providers.list, enabled });
  return enabled && providers.data ? providers.data.items.some((provider) => provider.kind !== "mock") : undefined;
}

const realProviders = (items: readonly PublicProvider[] | undefined) => (items ?? []).filter((provider) => provider.kind !== "mock");

/**
 * Whether every task a new bot runs (a first chat already uses chat, tool-use and light tasks) resolves
 * to an enabled profile on a real provider, the way the server's model directory resolves it: a task's
 * own route, else the chat route; light tasks read only the standard tier. Once a real provider exists
 * the server stops falling back to the demo model, so an empty route (the seeded "Standard" policy when
 * the provider is not OpenRouter, or was added after seeding) leaves chats "not configured".
 */
export function chatIsAssigned(policy: ModelPolicy | undefined, profiles: readonly ModelProfile[], providers: readonly PublicProvider[]) {
  if (!policy) return false;
  const usable = usableProfiles(profiles, providers);
  return TASK_KINDS.every((task) => routeWorks(policy.tasks[task] ?? policy.tasks.chat, task, usable));
}

function usableProfiles(profiles: readonly ModelProfile[], providers: readonly PublicProvider[]) {
  const real = new Set(realProviders(providers).map((provider) => provider.id));
  return new Set(profiles.filter((profile) => profile.enabled && real.has(profile.provider)).map((profile) => profile.id));
}

function routeWorks(route: TaskRoute | undefined, task: TaskKind, usable: ReadonlySet<string>) {
  if (!route) return false;
  const tiers = TIERED_TASKS.includes(task) ? [route.simple, route.standard, route.complex] : [route.standard];
  return tiers.some((ids) => ids.some((id) => usable.has(id)));
}

/** Puts `profileId` first in every tier of the chat route, and of any other route that would not work. */
function withChatModel(policy: ModelPolicy | undefined, profileId: string, usable: ReadonlySet<string>): ModelPolicy["tasks"] {
  const ready = new Set([...usable, profileId]);
  const tier = (ids: readonly string[] = []) => [profileId, ...ids.filter((id) => id !== profileId)].slice(0, 8);
  const fill = (old?: TaskRoute): TaskRoute => ({ simple: tier(old?.simple), standard: tier(old?.standard), complex: tier(old?.complex) });
  const tasks: ModelPolicy["tasks"] = { ...policy?.tasks, chat: fill(policy?.tasks.chat) };
  for (const task of TASK_KINDS) {
    const route = tasks[task];
    if (route && !routeWorks(route, task, ready)) tasks[task] = fill(route);
  }
  return tasks;
}

export function FirstChat({ onCreate }: { onCreate: () => void }) {
  const { isAdmin } = useViewer();
  // Members can start chatting without access to the workspace model settings.
  return (
    <section className="m-auto flex w-full min-w-0 max-w-md flex-col items-center gap-4 px-5 py-8 text-center">
      <BotBuddy name="Botyard" size={100} mood="hello" />
      <h2 className="font-display text-2xl font-semibold tracking-tight">Start your first chat</h2>
      {isAdmin ? <AdminChecklist onCreate={onCreate} /> : (
        <Button variant="primary" onClick={onCreate}>Create your first bot</Button>
      )}
    </section>
  );
}

function AdminChecklist({ onCreate }: { onCreate: () => void }) {
  const providers = useQuery({ queryKey: qk.providers.all, queryFn: api.providers.list });
  const policies = useQuery({ queryKey: qk.models.policies, queryFn: api.models.policies });
  const profiles = useQuery({ queryKey: qk.models.profiles, queryFn: api.models.profiles });
  const real = realProviders(providers.data?.items);
  const provider = providers.data ? real.length > 0 : undefined;
  const defaultPolicy = policies.data?.items.find((policy) => policy.isDefault);
  const loaded = providers.data && policies.data && profiles.data;
  const assigned = loaded ? chatIsAssigned(defaultPolicy, profiles.data.items, providers.data.items) : undefined;
  // With only the demo provider the demo model answers; with a real one, chat needs a real model.
  // The checklist is advice: if it cannot load, creating a bot stays possible.
  const failed = providers.isError || policies.isError || profiles.isError;
  const ready = failed || provider === false || assigned === true;
  const needsModel = provider && loaded && !assigned;
  return (
    <>
      <p role="status" className="m-0 max-w-sm text-pretty text-sm text-subtle">
        {needsModel ? "Choose a chat model first so your bot can reply."
          : failed ? "We couldn’t check your model settings. You can still create a bot."
          : provider === false ? "Try Botyard with preset demo replies. You can connect an AI model whenever you’re ready."
          : assigned ? "Give your bot a name, then tell it what you’d like help with."
          : "Checking your chat settings…"}
      </p>
      {needsModel && (
        <div className="w-full rounded-panel border border-line bg-surface p-4 text-left text-sm">
          <ChooseChatModel providers={real} profiles={profiles.data.items} policy={defaultPolicy} />
        </div>
      )}
      <Button variant={needsModel ? "secondary" : "primary"} onClick={onCreate} disabled={!ready}>Create your first bot</Button>
      {failed ? (
        <div className="flex flex-wrap items-center justify-center gap-3 text-sm">
          <Button onClick={() => {
            if (providers.isError) void providers.refetch();
            if (policies.isError) void policies.refetch();
            if (profiles.isError) void profiles.refetch();
          }}>Try again</Button>
          <Link to="/models/providers">Model providers</Link>
        </div>
      ) : provider === false ? (
        <div className="flex flex-wrap items-center justify-center gap-2 text-sm text-subtle">
          <Link to="/models/providers">Add a model provider</Link>
          <span>then choose a chat model</span>
        </div>
      ) : provider ? (
        <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-sm text-subtle [overflow-wrap:anywhere]">
          <Link to="/models/providers">Model provider connected</Link>
          {assigned && defaultPolicy && (
            <span className="inline-flex min-w-0 flex-wrap items-center justify-center gap-1">
              <Icon.Check size={14} className="text-ready" />
              <span>Chat model chosen</span>
              <Link to="/models/policies/$policyId" params={{ policyId: defaultPolicy.id }}>{defaultPolicy.name}</Link>
            </span>
          )}
        </div>
      ) : null}
    </>
  );
}

function ChooseChatModel({ providers, profiles, policy }: { providers: PublicProvider[]; profiles: readonly ModelProfile[]; policy: ModelPolicy | undefined }) {
  const client = useQueryClient();
  const chatModel = (provider: PublicProvider, model: string) => provider.kind !== "subq" || !model.startsWith("subq-snap-");
  const existing = profiles.filter(profile => profile.enabled && providers.some(p => p.id === profile.provider && chatModel(p, profile.model)));
  const lists = useQueries({
    queries: providers.map((provider) => ({ queryKey: qk.providers.models(provider.id), queryFn: () => api.providers.models(provider.id) })),
  });
  const options = [
    ...existing.map((profile) => ({ value: `profile:${profile.id}`, label: `${profile.label} (${profile.model})` })),
    ...providers.flatMap((provider, i) => (lists[i]?.data?.items ?? [])
      .filter((model) => chatModel(provider, model.id) && !existing.some((profile) => profile.provider === provider.id && profile.model === model.id))
      .map((model) => ({ value: `model:${provider.id}:${model.id}`, label: `${model.name?.trim() || model.id} (${provider.name})` }))),
  ];
  const loadingModels = lists.some((list) => list.isPending);
  const failed = providers.filter((_, i) => lists[i]?.isError).map((provider) => provider.name);
  const [choice, setChoice] = useState("");
  const selected = options.some((option) => option.value === choice) ? choice : options[0]?.value ?? "";

  const assign = useMutation({
    mutationFn: async (value: string) => {
      let profileId: string;
      if (value.startsWith("profile:")) profileId = value.slice("profile:".length);
      else {
        const rest = value.slice("model:".length);
        const providerId = rest.slice(0, rest.indexOf(":"));
        const modelId = rest.slice(providerId.length + 1);
        const provider = providers.find((p) => p.id === providerId)!;
        const info = lists[providers.indexOf(provider)]?.data?.items.find((model) => model.id === modelId);
        const preset = providerPresetFor(provider.kind)?.standard;
        const savant = provider.kind === "subq" && preset && modelId.startsWith("subq-savant-") ? preset : undefined;
        const created = await api.models.createProfile({
          label: (info?.name?.trim() || modelId).slice(0, 80),
          provider: providerId,
          model: modelId,
          tier: "medium",
          ...(savant && { supports: savant.supports, contextTokens: savant.contextTokens }),
          ...(info?.contextLength && info.contextLength >= 1000 && { contextTokens: Math.floor(info.contextLength) }),
        });
        profileId = created.id;
      }
      const tasks = withChatModel(policy, profileId, usableProfiles(profiles, providers));
      // With no policy at all (seeding turned off), the first one saved becomes the workspace default.
      return policy ? api.models.updatePolicy(policy.id, { tasks }) : api.models.createPolicy({ name: "Standard", tasks });
    },
    onSettled: () => client.invalidateQueries({ queryKey: qk.models.all }),
  });
  // The first provider with recommended models gets the one-click path; the picker below stays for any other choice.
  const recommended = providers.find((provider) => providerPresetFor(provider.kind));
  const preset = recommended && providerPresetFor(recommended.kind);
  const quickSetup = useMutation({
    mutationFn: (providerId: string) => api.models.quickSetup({ providerId, ...(policy && { policyId: policy.id }) }),
    onSettled: () => client.invalidateQueries({ queryKey: qk.models.all }),
  });
  const error = assign.error ? errorMessage(assign.error) : quickSetup.error ? errorMessage(quickSetup.error) : undefined;

  return (
    <>
      <span className="font-medium">Choose a chat model</span>
      <p className="mt-1 text-sm text-subtle">
        {policy ? <>The <Link to="/models/policies/$policyId" params={{ policyId: policy.id }}>{policy.name}</Link> policy</> : "Your workspace"} has no model for chat yet.
      </p>
      {recommended && preset && (
        <div className="mt-2 flex flex-col gap-1">
          <Button variant="primary" className="self-start" loading={quickSetup.isPending} disabled={assign.isPending} onClick={() => quickSetup.mutate(recommended.id)}>
            Use recommended models
          </Button>
          <p className="m-0 text-sm font-normal text-subtle">
            {preset.kind === "subq"
              ? "Savant 1.5 adjusts reasoning effort to the task, from quick answers to complex work."
              : <>From {recommended.name}: {preset.fast.label} for quick work, {preset.standard.label} for everyday chat, {preset.complex.label} for hard problems.</>}
          </p>
          <p className="m-0 mt-1 text-sm font-normal text-subtle">Or pick one model for everything:</p>
        </div>
      )}
      <form
        className="mt-3 flex flex-col gap-2 sm:flex-row"
        onSubmit={(e) => {
          e.preventDefault();
          if (selected && !assign.isPending && !quickSetup.isPending) assign.mutate(selected);
        }}
      >
        <Select className="min-w-0" aria-label="Chat model" value={selected} onChange={(e) => setChoice(e.target.value)} disabled={!options.length || assign.isPending || quickSetup.isPending}>
          {!options.length && <option value="">{loadingModels ? "Loading models…" : "No models found"}</option>}
          {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </Select>
        <Button type="submit" variant={preset ? "secondary" : "primary"} loading={assign.isPending} disabled={!selected || quickSetup.isPending}>Use for chat</Button>
      </form>
      {!loadingModels && !options.length && !failed.length && (
        <p className="mt-2 text-sm text-subtle">
          Your provider didn’t list any models. <Link to="/models/profiles">Add a model manually</Link>.
        </p>
      )}
      {failed.length > 0 && (
        <p className="mt-1 text-sm text-subtle">
          Couldn't list the models of {failed.join(", ")}. Add one by hand in <Link to="/models/profiles">Profiles</Link>.
        </p>
      )}
      {error && <p role="alert" className="mt-1 text-[13px] text-danger">{error}</p>}
    </>
  );
}
