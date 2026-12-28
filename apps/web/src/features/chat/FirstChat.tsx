import { Link } from "@tanstack/react-router";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { ModelPolicy, ModelProfile, PublicProvider, TaskKind, TaskRoute } from "@botyard/core";
import { providerPresetFor, TASK_KINDS, TIERED_TASKS } from "@botyard/core/rules";
import { api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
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
  if (!isAdmin) {
    // Providers and policies are admin-only on the server; a member just starts a chat.
    return (
      <section className="mx-auto w-full max-w-md px-4 py-6">
        <h2 className="mb-4 font-display text-2xl font-semibold">Start your first chat</h2>
        <Button variant="primary" onClick={onCreate}>Create your first bot</Button>
      </section>
    );
  }
  return <AdminChecklist onCreate={onCreate} />;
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
  return (
    <section className="mx-auto w-full max-w-md px-4 py-6">
      <h2 className="mb-4 font-display text-2xl font-semibold">Start your first chat</h2>
      <ol className="m-0 list-none divide-y divide-line rounded-panel border border-line bg-surface p-0">
        <Step number={1} done={provider}>
          <Link to="/models/providers">{provider ? "Model provider connected" : "Add a model provider"}</Link>
          <p className="mt-1 text-sm text-subtle">Connect the models your bots can use.</p>
        </Step>
        <Step number={2} done={provider ? assigned : undefined}>
          {provider && assigned ? (
            <>
              <span>Chat model chosen</span>
              <p className="mt-1 text-sm text-subtle">
                Bots use the{" "}
                {defaultPolicy ? <Link to="/models/policies/$policyId" params={{ policyId: defaultPolicy.id }}>{defaultPolicy.name}</Link> : "default"}{" "}
                policy to pick a model.
              </p>
            </>
          ) : provider && loaded ? (
            <ChooseChatModel providers={real} profiles={profiles.data.items} policy={defaultPolicy} />
          ) : (
            <>
              <span className="text-subtle">Choose a chat model</span>
              <p className="mt-1 text-sm text-subtle">After you add a provider, pick the model bots chat with.</p>
            </>
          )}
        </Step>
        <Step number={3}>
          <Button variant="primary" onClick={onCreate} disabled={!ready}>Create your first bot</Button>
          {provider && assigned === false && (
            <p className="mt-1 text-sm text-subtle">Choose a chat model first, or your bot will have no model to answer with.</p>
          )}
        </Step>
      </ol>
    </section>
  );
}

function ChooseChatModel({ providers, profiles, policy }: { providers: PublicProvider[]; profiles: readonly ModelProfile[]; policy: ModelPolicy | undefined }) {
  const client = useQueryClient();
  const ids = new Set(providers.map((provider) => provider.id));
  const existing = profiles.filter((profile) => profile.enabled && ids.has(profile.provider));
  const lists = useQueries({
    queries: providers.map((provider) => ({ queryKey: qk.providers.models(provider.id), queryFn: () => api.providers.models(provider.id) })),
  });
  const options = [
    ...existing.map((profile) => ({ value: `profile:${profile.id}`, label: `${profile.label} (${profile.model})` })),
    ...providers.flatMap((provider, i) => (lists[i]?.data?.items ?? [])
      .filter((model) => !existing.some((profile) => profile.provider === provider.id && profile.model === model.id))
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
        const created = await api.models.createProfile({
          label: (info?.name?.trim() || modelId).slice(0, 80),
          provider: providerId,
          model: modelId,
          tier: "medium",
          ...(info?.contextLength && info.contextLength >= 1000 && { contextTokens: Math.floor(info.contextLength) }),
          ...(info?.workingTokens && info.workingTokens >= 1000 && { workingTokens: Math.floor(info.workingTokens) }),
          ...(info?.supports && {
            supports: {
              tools: info.supports.tools ?? true,
              images: info.supports.images ?? false,
              reasoning: info.supports.reasoning ?? false,
            },
          }),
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
      <span>Choose a chat model</span>
      <p className="mt-1 text-sm text-subtle">
        {policy ? <>The <Link to="/models/policies/$policyId" params={{ policyId: policy.id }}>{policy.name}</Link> policy</> : "Your workspace"} has no model for chat yet.
      </p>
      {recommended && preset && (
        <div className="mt-2 flex flex-col gap-1">
          <Button variant="primary" className="self-start" loading={quickSetup.isPending} disabled={assign.isPending} onClick={() => quickSetup.mutate(recommended.id)}>
            Use recommended models
          </Button>
          <p className="m-0 text-sm font-normal text-subtle">
            From {recommended.name}: {preset.fast.label} for quick work, {preset.standard.label} for everyday chat, {preset.complex.label} for hard problems.
          </p>
          <p className="m-0 mt-1 text-sm font-normal text-subtle">Or pick one model for everything:</p>
        </div>
      )}
      <form
        className="mt-2 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (selected) assign.mutate(selected);
        }}
      >
        <Select aria-label="Chat model" value={selected} onChange={(e) => setChoice(e.target.value)} disabled={!options.length}>
          {!options.length && <option value="">{loadingModels ? "Loading models…" : "No models found"}</option>}
          {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </Select>
        <Button type="submit" loading={assign.isPending} disabled={!selected || quickSetup.isPending}>Use for chat</Button>
      </form>
      {failed.length > 0 && (
        <p className="mt-1 text-sm text-subtle">
          Couldn't list the models of {failed.join(", ")}. Add one by hand in <Link to="/models/profiles">Profiles</Link>.
        </p>
      )}
      {error && <p role="alert" className="mt-1 text-[13px] text-danger">{error}</p>}
    </>
  );
}

function Step({ number, done, children }: { number: number; done?: boolean; children: React.ReactNode }) {
  return <li className="flex items-start gap-3 p-4">
    <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-sunken font-mono text-sm text-subtle">
      {done ? <Icon.Check size={14} /> : number}
    </span>
    <div className="min-w-0 flex-1 self-center text-sm font-medium">{children}</div>
  </li>;
}
