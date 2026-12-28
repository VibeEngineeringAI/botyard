import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import type { ModelPolicy, ModelProfile, PublicProvider } from "@botyard/core";
import { listPrice } from "@botyard/core/rules";
import { api, errorMessage, type List, type ProviderModel } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { Button, Card, Dialog, EmptyState, Icon, IconButton, Menu, Mono, PageHeader, Pill, QueryState, Switch, Table, useToast } from "../../ui/index.ts";
import { ActionHint } from "../settings/ActionHint.tsx";
import { formatUtcDate } from "../settings/openrouterConnect.ts";
import { ModelsIcon } from "../../ui/modelIcons.tsx";
import { usePolicies, useProfiles } from "./hooks.ts";
import { MODEL_TIER_LABEL, perMTok, policiesUsing, tokens } from "./logic.ts";
import { BackToModels } from "./ModelsLayout.tsx";
import { ProfileDialog } from "./ProfileDialog.tsx";

/** /models/profiles: the models the workspace may use. */
export function ProfilesPage() {
  const profiles = useProfiles();
  const policies = usePolicies();
  const providers = useQuery({ queryKey: qk.providers.all, queryFn: api.providers.list });
  const [editing, setEditing] = useState<ModelProfile | "new" | null>(null);
  const [deleting, setDeleting] = useState<ModelProfile | null>(null);
  const providerList = providers.data?.items ?? [];

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-ground">
      <PageHeader
        leading={<BackToModels />}
        title="Model profiles"
        subtitle="The models this workspace may use. Members never see them."
        actions={
          <>
            <Link to="/routing" className="hidden text-[13px] font-medium wide:inline">
              Routing log
            </Link>
            <ActionHint reason={!providers.data && (providers.isError ? "Couldn’t load providers" : "Loading providers…")}>
              <Button variant="primary" icon={<Icon.Plus size={14} />} onClick={() => setEditing("new")} disabled={!providers.data}>
                <span className="max-shell:hidden">New profile</span>
                <span className="shell:hidden">New</span>
              </Button>
            </ActionHint>
          </>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[1240px] flex-col gap-4 p-4 shell:p-6">
          <QueryState
            query={profiles}
            isEmpty={(d) => d.items.length === 0}
            empty={
              <EmptyState icon={<ModelsIcon />} title="No model profiles yet" action={<Button onClick={() => setEditing("new")}>Add a profile</Button>}>
                Add the models your bots may use, then list them in a policy.
              </EmptyState>
            }
          >
            {(d) => (
              <ProfileTable
                profiles={d.items}
                policies={policies.data?.items ?? []}
                providers={providerList}
                onEdit={(p) => setEditing(p)}
                onDelete={(p) => setDeleting(p)}
              />
            )}
          </QueryState>
        </div>
      </div>
      {editing && <ProfileDialog open onClose={() => setEditing(null)} profile={editing === "new" ? undefined : editing} providers={providerList} />}
      {deleting && <DeleteProfileDialog profile={deleting} onClose={() => setDeleting(null)} />}
    </main>
  );
}

interface TableProps {
  profiles: ModelProfile[];
  policies: ModelPolicy[];
  providers: PublicProvider[];
  onEdit: (p: ModelProfile) => void;
  onDelete: (p: ModelProfile) => void;
}

function ProfileTable({ profiles, policies, providers, onEdit, onDelete }: TableProps) {
  const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? id;
  // Read already-loaded provider model lists without fetching them, so retiring models are flagged only when cached.
  const uniqueProviders = [...new Set(profiles.map((p) => p.provider))];
  const cachedModelLists = useQueries({
    queries: uniqueProviders.map((id) => ({
      queryKey: qk.providers.models(id),
      queryFn: () => api.providers.models(id),
      enabled: false,
    })),
  });
  const retiresAtOf = (p: ModelProfile): number | undefined => {
    const idx = uniqueProviders.indexOf(p.provider);
    if (idx < 0) return undefined;
    const list = cachedModelLists[idx]?.data as List<ProviderModel> | undefined;
    return list?.items.find((m) => m.id === p.model)?.retiresAt;
  };
  /** The price calls are charged at: the profile's own, else the provider's published one, else none. */
  const priceOf = (p: ModelProfile) => {
    const published = p.price ? undefined : listPrice(providers.find((x) => x.id === p.provider)?.kind, p.model);
    const price = p.price ?? published;
    return price ? { text: `${perMTok(price.inputPerMTok)} / ${perMTok(price.outputPerMTok)}`, source: published ? "Published" : "Your price" } : undefined;
  };
  const sorted = [...profiles].sort((a, b) => tierRank(a) - tierRank(b) || a.label.localeCompare(b.label));
  return (
    <>
      <div className="hidden shell:block">
        <Table aria-label="Model profiles">
          <thead>
            <tr>
              <th>Profile</th>
              <th>Model</th>
              <th>Tier</th>
              <th className="!text-right">Context</th>
              <th>Supports</th>
              <th className="!text-right">Price in / out</th>
              <th>Used by</th>
              <th>Enabled</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((p) => {
              const retiresAt = retiresAtOf(p);
              return (
              <tr key={p.id} className={p.enabled ? undefined : "text-subtle"}>
                <td className="min-w-[150px]">
                  <div className="flex flex-col gap-0.5">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium">{p.label}</span>
                      {retiresAt !== undefined && (
                        <Pill tone="danger" title={`The provider stops serving this model on ${formatUtcDate(retiresAt)}.`}>
                          Retires {formatUtcDate(retiresAt)}
                        </Pill>
                      )}
                    </span>
                    <span className="text-[12px] text-subtle">{providerName(p.provider)}</span>
                  </div>
                </td>
                <td className="max-w-[210px]">
                  <Mono className="block truncate text-[12.5px]" title={p.model}>
                    {p.model}
                  </Mono>
                </td>
                <td>{MODEL_TIER_LABEL[p.tier]}</td>
                <td className="whitespace-nowrap text-right font-mono">
                  <span>{tokens(p.contextTokens)}</span>
                  {p.workingTokens !== undefined && (
                    <span className="block text-[11.5px] text-subtle" title="Summarize above">
                      {tokens(p.workingTokens)} working
                    </span>
                  )}
                </td>
                <td className="min-w-[140px]">
                  <Supports profile={p} />
                </td>
                <td className="whitespace-nowrap text-right">
                  {priceOf(p) ? (
                    <span className="flex flex-col items-end">
                      <span className="font-mono">{priceOf(p)!.text}</span>
                      <span className="text-[11.5px] text-subtle">{priceOf(p)!.source}</span>
                    </span>
                  ) : (
                    <span className="text-subtle" title="No price is known for this model, so its cost is not counted">
                      Unknown
                    </span>
                  )}
                </td>
                <td>
                  <UsedBy profile={p} policies={policies} />
                </td>
                <td>
                  <EnabledSwitch profile={p} />
                </td>
                <td className="text-right">
                  <RowMenu profile={p} onEdit={onEdit} onDelete={onDelete} />
                </td>
              </tr>
              );
            })}
          </tbody>
        </Table>
        <p className="m-0 mt-2 text-[12px] text-subtle">Prices are US dollars per million tokens, used to estimate a cost when the provider reports none. "Published" is the provider's public API price; edit a profile to set your own.</p>
      </div>
      <ul aria-label="Model profiles" className="m-0 flex list-none flex-col gap-2 p-0 shell:hidden">
        {sorted.map((p) => {
          const retiresAt = retiresAtOf(p);
          return (
          <li key={p.id}>
            <Card className="flex flex-col gap-2 p-3.5">
              <div className="flex items-start gap-2">
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium">{p.label}</span>
                    {retiresAt !== undefined && (
                      <Pill tone="danger" title={`The provider stops serving this model on ${formatUtcDate(retiresAt)}.`}>
                        Retires {formatUtcDate(retiresAt)}
                      </Pill>
                    )}
                  </span>
                  <Mono className="truncate text-[12px] text-subtle">{p.model}</Mono>
                </div>
                <EnabledSwitch profile={p} />
                <RowMenu profile={p} onEdit={onEdit} onDelete={onDelete} />
              </div>
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-[12px] text-subtle">
                <span>{providerName(p.provider)}</span>
                <span>{MODEL_TIER_LABEL[p.tier]}</span>
                <span className="font-mono">
                  {p.workingTokens !== undefined ? `${tokens(p.contextTokens)} · ${tokens(p.workingTokens)} working` : `${tokens(p.contextTokens)} ctx`}
                </span>
                {priceOf(p) ? <span className="font-mono">{`${priceOf(p)!.text} per M`}</span> : <span>No price</span>}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Supports profile={p} />
                <UsedBy profile={p} policies={policies} />
              </div>
            </Card>
          </li>
          );
        })}
      </ul>
    </>
  );
}

const tierRank = (p: ModelProfile) => ({ small: 0, medium: 1, large: 2 })[p.tier];

function Supports({ profile }: { profile: ModelProfile }) {
  const list = (["tools", "images", "reasoning"] as const).filter((k) => profile.supports[k]);
  if (!list.length) return <span className="text-[12px] text-subtle">Text only</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {list.map((k) => (
        <Pill key={k}>{k === "tools" ? "Tools" : k === "images" ? "Images" : "Reasoning"}</Pill>
      ))}
    </span>
  );
}

function UsedBy({ profile, policies }: { profile: ModelProfile; policies: ModelPolicy[] }) {
  const using = policiesUsing(profile.id, policies);
  if (!using.length) return <span className="text-[12px] text-subtle">No policy</span>;
  return (
    <span className="flex flex-wrap gap-x-2 gap-y-0.5 text-[13px]">
      {using.map((p, i) => (
        <Link key={p.id} to="/models/policies/$policyId" params={{ policyId: p.id }}>
          {p.name}
          {i < using.length - 1 ? "," : ""}
        </Link>
      ))}
    </span>
  );
}

function EnabledSwitch({ profile }: { profile: ModelProfile }) {
  const client = useQueryClient();
  const toast = useToast();
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api.models.updateProfile(profile.id, { enabled }),
    onMutate: (enabled) => {
      client.setQueryData<List<ModelProfile>>(qk.models.profiles, (old) => old && { ...old, items: old.items.map((p) => (p.id === profile.id ? { ...p, enabled } : p)) });
    },
    onError: (err) => toast.error(errorMessage(err)),
    onSettled: () => void client.invalidateQueries({ queryKey: qk.models.all }),
  });
  return (
    <ActionHint reason={toggle.isPending && "Saving…"}>
      <Switch aria-label={`${profile.label} enabled`} checked={profile.enabled} disabled={toggle.isPending} onChange={(v) => toggle.mutate(v)} />
    </ActionHint>
  );
}

function RowMenu({ profile, onEdit, onDelete }: { profile: ModelProfile; onEdit: (p: ModelProfile) => void; onDelete: (p: ModelProfile) => void }) {
  return (
    <Menu
      trigger={
        <IconButton label={`Actions for ${profile.label}`} size="sm">
          <Icon.More size={16} />
        </IconButton>
      }
      items={[
        { label: "Edit", onSelect: () => onEdit(profile) },
        { label: "Delete", danger: true, onSelect: () => onDelete(profile) },
      ]}
    />
  );
}

/** A Delete confirmed offline is taken back by Cancel, closing or leaving (see lib/takeBack.ts). */
function DeleteProfileDialog({ profile, onClose }: { profile: ModelProfile; onClose: () => void }) {
  const client = useQueryClient();
  const toast = useToast();
  const remove = useDiscardableMutation({
    mutationFn: (_: void) => api.models.removeProfile(profile.id),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: qk.models.all });
      toast.success(`${profile.label} deleted.`);
      if (guard.shown.current) onClose();
    },
    onError: (err) => {
      if (!guard.shown.current) toast.error(`${profile.label} was not deleted. ${errorMessage(err)}`);
    },
  });
  const guard = useTakeBack(true, [remove], onClose);
  return (
    <Dialog
      open
      onClose={guard.close}
      title={`Delete ${profile.label}?`}
      description="This can't be undone."
      footer={
        <>
          <Button disabled={guard.sending} onClick={guard.close}>
            Cancel
          </Button>
          <Button variant="danger" loading={remove.isPending} onClick={() => guard.once(() => remove.mutate())}>
            Delete profile
          </Button>
        </>
      }
    >
      <p className="m-0 text-[14px]">
        Past routing decisions keep the model slug. A profile that a policy still lists can't be deleted: remove it from those policies first, or switch it off instead.
      </p>
      {remove.isPaused && (
        <p role="status" className="m-0 mt-3 text-[13px] text-subtle">
          You're offline. {profile.label} will be deleted when you're back online. Cancel to keep it.
        </p>
      )}
      {remove.error && (
        <p role="alert" className="m-0 mt-3 text-[13px] text-danger">
          {errorMessage(remove.error)}
        </p>
      )}
    </Dialog>
  );
}
