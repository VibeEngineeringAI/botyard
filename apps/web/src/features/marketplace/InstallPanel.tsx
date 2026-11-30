import { Link, useNavigate, useRouter, type RouterHistory } from "@tanstack/react-router";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { BotAvatar, Button, Dialog, Field, Icon, Input, SectionLabel, useToast } from "../../ui/index.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { useTakeBack } from "../../lib/takeBack.ts";
import { useInstallGrants, useInstallMutation, useUninstallMutation } from "./hooks.ts";
import { afterRemovalMessage, GrantList, installedIds, RemovalDetails } from "./Removal.tsx";
import { activeBots } from "../bots/archive.tsx";
import {
  BOT_SOURCE,
  covers,
  formView,
  initialForm,
  joinNames,
  memberView,
  membersManagedByBundle,
  missingSecrets,
  runsOnHost,
  secretRows,
  toInstallInput,
  versionActionLabel,
  versionChange,
  type InstallFormState,
  type InstallGrants,
  type ItemDetail,
  type MemberState,
} from "./logic.ts";
import type { Bot, PublicInstall } from "@botyard/core";

/** Navigations seen per history, counted from the first uninstall a page sends. */
const navigations = new WeakMap<RouterHistory, { count: number }>();

/**
 * The route visit current now: `current()` stays true until any navigation (another page, another item, or coming
 * back to this one). It says whether the person is still where they asked, which the panel being on screen does not:
 * the answer can take the panel away (a removed item's page 404s) while they never left.
 */
export function routeVisit(history: RouterHistory): { current: () => boolean } {
  let seen = navigations.get(history);
  if (!seen) {
    const counter = { count: 0 };
    history.subscribe(() => {
      counter.count++;
    });
    navigations.set(history, counter);
    seen = counter;
  }
  const counter = seen;
  const at = counter.count;
  return { current: () => counter.count === at };
}

export interface InstallPanelProps {
  item: ItemDetail;
  /** Bundle members' details (with their installs), for both the catalog's and the installed member list. Bundles only. */
  members?: MemberState;
  bots: Bot[];
  /** Name of the bundle that installed this item, when `item.install.viaBundle` is set. */
  viaBundleName?: string;
  /** Installed, but no longer in the catalog: it can only be uninstalled. */
  delisted?: boolean;
  /** Called after a successful install, update or uninstall (the phone sheet closes itself). */
  onDone?: () => void;
}

/** Install / update / uninstall form for one item, bound to PUT and DELETE /api/installs/:itemId. */
export function InstallPanel({ item, members, bots, viaBundleName, delisted = false, onDone }: InstallPanelProps) {
  const toast = useToast();
  const navigate = useNavigate();
  const router = useRouter();
  const install = item.install;
  const { isAdmin, mayManage } = useViewer();
  // Members never pick "All bots", so their form starts from specific bots.
  const startForm = (): InstallFormState => {
    const start = initialForm(install);
    return !isAdmin && start.target === "all" ? { target: "some", botIds: [], secrets: {} } : start;
  };
  const [form, setForm] = useState<InstallFormState>(startForm);
  const [submitted, setSubmitted] = useState(false);
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  // An existing install changes version only when the person picks the catalog's version; a save otherwise keeps
  // the manifest it was installed with (the server does the same when no version is sent).
  const change = versionChange(item);
  const [switching, setSwitching] = useState(false);
  const usingCatalog = !install || (change !== null && switching);
  const targetVersion = usingCatalog ? item.version : undefined;
  const view = useMemo(() => formView(item, usingCatalog), [item, usingCatalog]);
  const save = useInstallMutation(item.id);
  // The outcome is reported from the mutation itself, so an uninstall already sent when the panel goes away still
  // says how it ended. The confirmation stays open until it answers, so one confirmed offline can still be cancelled;
  // closing it or leaving the page takes it back (see lib/takeBack.ts).
  const remove = useUninstallMutation(item.id, {
    // Read just before the request goes out, not when it was confirmed: it may have waited for the connection.
    prepare: async ({ before }: { before: PublicInstall; shown: InstallGrants | undefined; visit: { current: () => boolean } }) =>
      !authored && before.type === "bundle" ? await installedIds() : undefined,
    onSuccess: (listedBefore, { before, shown, visit }) => {
      // The confirmation still on screen is the UI that asked: it closes now, and the sheet with it. Nothing later
      // may close a sheet, since by then it can be one the person opened again.
      if (removeGuard.shown.current) onDone?.();
      setConfirmUninstall(false);
      if (authored) {
        toast.success(`${item.name} removed from Marketplace.`);
        // Its page is gone, and may already show "not found". Only someone still on the visit that asked is taken
        // to the catalog; anyone who went elsewhere, or came back since, stays where they are.
        if (visit.current()) void navigate({ to: "/marketplace", search: { tab: "skill" } });
        return;
      }
      // Reading back what is left can be slow, so it only reports.
      void afterRemovalMessage(item.name, before, shown, botName, listedBefore).then((message) => toast.success(message));
    },
    // While the confirmation is open the error is shown there.
    onError: (err) => {
      if (!removeGuard.shown.current) toast.error(`${item.name} was not ${authored ? "removed" : "uninstalled"}. ${errorMessage(err)}`);
    },
  });
  const removeGuard = useTakeBack(confirmUninstall, [remove], () => setConfirmUninstall(false));
  // Members put items only on the bots they manage and never on all bots; only an admin decides for other people's
  // bots. A skill published by a workspace bot stays published with no bots; removing it unpublishes it.
  const authored = item.source === BOT_SOURCE;
  const ownBotsOnly = !isAdmin;
  const mayToggle = (bot: Bot) => !ownBotsOnly || mayManage(bot.createdBy);
  const mayRemove = !!install && mayManage(install.installedBy);
  // Anyone may install; changing an install (bots, secrets, version) or removing it needs whoever installed it or an admin.
  const lockedInstall = !!install && (authored ? ownBotsOnly && install.botIds === "all" : !mayRemove);
  // What puts it on bots and what uninstalling would do, from the server (bundle membership is the installed snapshot's).
  const grantsQuery = useInstallGrants(item.id, !!install && !authored);
  // A failed refetch keeps the old data; it no longer describes the present, so nothing is claimed from it.
  const report = grantsQuery.isError ? undefined : grantsQuery.data;
  const grants = report && item.type !== "bundle" ? report.grants : [];
  const bundleGrants = grants.filter((g) => g.kind === "bundle");
  const ownInstall = !!install && !install.viaBundle;
  // On someone else's install, a person may still take it off the bots they manage: only its own, listed install.
  const myBotsOnIt =
    lockedInstall && !authored && !delisted && ownInstall && install.botIds !== "all"
      ? bots.filter((bot) => install.botIds.includes(bot.id) && mayManage(bot.createdBy))
      : [];
  const takeOff = (bot: Bot) => {
    if (!install || install.botIds === "all") return;
    save.mutate(
      { botIds: install.botIds.filter((id) => id !== bot.id) },
      { onSuccess: () => toast.success(`${bot.name} was taken off ${item.name}'s own install. Anything else that installs it is unchanged.`) },
    );
  };
  // Items that start a process on the server host are admin installs.
  const memberIds = item.type === "bundle" ? (view.bundle?.items ?? []) : [];
  const ready = members?.status === "ready" ? members : null;
  const memberDetails = useMemo(() => {
    if (!ready) return undefined;
    const ids = view.type === "bundle" ? (view.bundle?.items ?? []) : [];
    return ids.flatMap((id) => {
      const m = ready.byId.get(id);
      return m ? [memberView(m, view.id, usingCatalog)] : [];
    });
  }, [ready, view, usingCatalog]);
  // Without every member's details the form cannot show their secrets or tell whether they run on the host.
  const membersUnknown = item.type === "bundle" && !ready;
  const goneFromCatalog = ready ? memberIds.filter((id) => ready.missing.includes(id)) : [];
  const memberName = (id: string) => ready?.byId.get(id)?.name ?? id;
  // What an explicit version change of the bundle does to the members it owns.
  const ownedByBundle = (id: string) => ready?.byId.get(id)?.install?.viaBundle === item.id || (ready?.missing.includes(id) ?? false);
  const dropped = install && usingCatalog && item.type === "bundle" ? (item.installed?.bundle?.items ?? []).filter((id) => !memberIds.includes(id) && ownedByBundle(id)) : [];
  const moved = install && usingCatalog && ready
    ? memberIds.flatMap((id) => {
        const m = ready.byId.get(id);
        return m?.install?.viaBundle === item.id && m.install.version !== m.version ? [`${m.name} v${m.install.version} → v${m.version}`] : [];
      })
    : [];
  const adminOnly = !install && !isAdmin && runsOnHost(item, memberDetails);
  const readOnly = lockedInstall || adminOnly || delisted;

  // When the install changes elsewhere (another tab, a bundle), start again from the stored state.
  const installStamp = JSON.stringify([item.id, item.version, install ? [install.updatedAt, install.botIds, install.version] : "none"]);
  useEffect(() => {
    setForm(startForm());
    setSubmitted(false);
    setSwitching(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the stored install and its effective assignments
  }, [installStamp]);

  const rows = useMemo(() => secretRows(view, memberDetails), [view, memberDetails]);
  const missing = missingSecrets(rows, form.secrets);
  // A bot-created skill stays published with no bots, so an empty choice is allowed there.
  const noBots = !authored && form.target === "some" && form.botIds.length === 0;
  const installedBots = install ? (install.botIds === "all" ? "all" : new Set(install.botIds)) : null;
  const botName = (id: string) => bots.find((b) => b.id === id)?.name ?? id;
  // Archived bots can't be given anything new; one it is already on stays listed so it can be taken off.
  const choosable = activeBots(bots, install && install.botIds !== "all" ? install.botIds : []);

  const managed = memberDetails ? membersManagedByBundle(memberDetails) : [];
  const ownInstalls = memberDetails ? memberDetails.filter((m) => !managed.includes(m)) : [];

  const primaryLabel = install
    ? change && switching
      ? versionActionLabel(change, item.version)
      : "Save changes"
    : form.target === "all"
      ? "Install on all bots"
      : form.botIds.length === 1
        ? `Install on ${botName(form.botIds[0]!)}`
        : form.botIds.length > 1
          ? `Install on ${form.botIds.length} bots`
          : "Install";

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (readOnly || membersUnknown || save.isPending || remove.isPending) return;
    setSubmitted(true);
    if (noBots || missing.length) return;
    // Only fields the current choice shows: a value typed for the other version would be refused.
    const shown = new Set(rows.map((r) => r.spec.name));
    const secrets = Object.fromEntries(Object.entries(form.secrets).filter(([name]) => shown.has(name)));
    save.mutate(toInstallInput({ ...form, secrets }, targetVersion), {
      onSuccess: (result) => {
        setForm((f) => ({ ...f, secrets: {} }));
        setSubmitted(false);
        const where = result.botIds === "all" ? "all bots" : result.botIds.length ? joinNames(result.botIds.map(botName)) : "no bots";
        const also = bundleGrants.length ? " Bundles that include it still apply too." : "";
        toast.success(
          (!install ? `${item.name} installed on ${where}.` : change && switching ? `${item.name} is now v${item.version} on ${where}.` : `${item.name} updated on ${where}.`) + also,
        );
        onDone?.();
      },
    });
  };

  const toggleBot = (id: string, on: boolean) =>
    setForm((f) => ({ ...f, botIds: on ? [...new Set([...f.botIds, id])] : f.botIds.filter((b) => b !== id) }));

  const clientError = submitted
    ? noBots
      ? "Choose at least one bot, or pick All bots."
      : missing.length
        ? `Fill in ${joinNames(missing.map((s) => s.label))} to install ${item.name}.`
        : null
    : null;
  const serverError = save.error ? errorMessage(save.error) : null;

  // Uninstall needs the server's preview, so the confirmation says what will remain. Authored skills keep their own flow.
  const preview = report?.uninstall;
  const blockedBy = !authored && preview && !preview.allowed && preview.code !== "not_owner" ? preview.message : null;
  const keepsOthers = !!preview?.allowed && preview.effects[0]?.itemId === item.id && preview.effects[0].after !== null && item.type !== "bundle";
  const removalReady = authored || (!!report && !grantsQuery.isFetching);
  const uninstallLabel = authored ? "Remove from Marketplace" : keepsOthers ? "Remove its own install" : "Uninstall";

  return (
    <form onSubmit={onSubmit} aria-label={`Install ${item.name}`} className="flex flex-col gap-5" noValidate>
      {install && (
        <div className="flex flex-col gap-1 rounded-panel border border-line bg-sunken px-3 py-2.5 text-[13px]">
          <span className="inline-flex items-center gap-1.5 font-medium text-ready">
            <Icon.Check size={14} />
            {authored || item.type === "bundle"
              ? install.botIds === "all" ? "Installed on all bots" : install.botIds.length ? `Installed on ${joinNames(install.botIds.map(botName))}` : "Not on any bot yet"
              : !report
                ? "Installed"
                : report.reach === "all" ? "Installed on all bots" : report.reach.length ? `Installed on ${joinNames(report.reach.map(botName))}` : "Not on any bot yet"}
          </span>
          {!authored && item.type !== "bundle" && grantsQuery.isPending && <span className="text-subtle">Checking which bots have it…</span>}
          {!authored && grantsQuery.isError && (
            <span className="text-danger">
              Couldn't check which bots have it or what uninstalling would leave.{" "}
              <button type="button" className="font-medium text-accent hover:underline" onClick={() => void grantsQuery.refetch()}>
                Retry
              </button>
            </span>
          )}
          {report && (grants.length > 1 || bundleGrants.length) ? <GrantList grants={grants} names={report.names} botName={botName} /> : null}
          <span className="text-subtle">
            Version <span className="font-mono">{install.version}</span>
            {change && (
              <>
                {" "}
                · <span className="text-accent">{change === "update" ? `v${item.version} available` : `the catalog now has v${item.version}`}</span>
              </>
            )}
          </span>
          {install.viaBundle && (
            <span className="text-subtle">
              Installed as part of the{" "}
              <Link to="/marketplace/$itemId" params={{ itemId: install.viaBundle }} className="text-accent hover:underline">
                {viaBundleName ?? install.viaBundle}
              </Link>{" "}
              bundle.{readOnly ? "" : " Saving here makes it a separate install."} To take it off bots, change or uninstall the bundles that include it.
            </span>
          )}
        </div>
      )}

      {delisted && (
        <p role="note" className="m-0 flex flex-col gap-1 rounded-panel border border-line bg-sunken px-3 py-2.5 text-[13px]">
          <strong className="font-semibold">No longer in the catalog</strong>
          <span className="text-subtle">
            Its registry no longer lists it, but bots keep using the copy saved when it was installed. It can't be changed or updated any more, only
            uninstalled.
          </span>
        </p>
      )}

      {adminOnly && (
        <p role="note" className="m-0 flex flex-col gap-1 rounded-panel border border-line bg-sunken px-3 py-2.5 text-[13px]">
          <strong className="font-semibold">Admin install only</strong>
          <span className="text-subtle">It runs on the Botyard server itself, not on a bot's computer, so only an admin can install it. Ask your workspace admin.</span>
        </p>
      )}
      {lockedInstall && (
        <p role="note" className="m-0 rounded-panel border border-line bg-sunken px-3 py-2.5 text-[13px] text-subtle">
          {authored
            ? "An admin put this on every bot. Only an admin can change that."
            : myBotsOnIt.length
              ? "Someone else installed this, with their own settings. Only they or an admin can change it, but you can take it off the bots you manage."
              : delisted
                ? "Someone else installed this. Only they or an admin can uninstall it."
                : "Someone else installed this. Only they or an admin can change its bots or secrets, update it or uninstall it."}
        </p>
      )}
      {myBotsOnIt.length > 0 && (
        <ul aria-label="Your bots with this installed" className="m-0 flex list-none flex-col p-0">
          {myBotsOnIt.map((bot) => (
            <li key={bot.id} className="flex min-h-11 items-center gap-2.5 border-b border-line last:border-b-0">
              <BotAvatar color={bot.color} glyph={bot.glyph} size="sm" />
              <span className="min-w-0 flex-1 truncate text-[14px]">{bot.name}</span>
              <Button type="button" variant="secondary" size="sm" disabled={save.isPending} onClick={() => takeOff(bot)}>
                Take off
              </Button>
            </li>
          ))}
        </ul>
      )}
      {ownBotsOnly && !lockedInstall && !adminOnly && (
        <p role="note" className="m-0 rounded-panel border border-line bg-sunken px-3 py-2.5 text-[13px] text-subtle">
          You can add this to the bots you manage or take it off them. Other people decide for their own bots.
        </p>
      )}

      {/* Disabled as a whole when this person may not change the install. */}
      {!delisted && (
      <fieldset disabled={readOnly} className="m-0 flex min-w-0 flex-col gap-5 border-0 p-0">
      {install && change && (
        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
          <legend className="mb-2 p-0 label-caps">Version</legend>
          <div role="radiogroup" aria-label="Version" className="grid grid-cols-2 gap-1 rounded-control bg-sunken p-1">
            {[false, true].map((on) => (
              <button
                key={String(on)}
                type="button"
                role="radio"
                aria-checked={switching === on}
                onClick={() => setSwitching(on)}
                className={cn(
                  "h-8 rounded-[6px] text-[13px] font-medium touch-target",
                  switching === on ? "bg-surface text-ink shadow-[0_0_0_1px_var(--line)]" : "text-subtle hover:text-ink",
                )}
              >
                {on ? versionActionLabel(change, item.version) : `Keep v${install.version}`}
              </button>
            ))}
          </div>
          <p className="m-0 text-[12px] text-subtle">
            {switching
              ? `Bots get v${item.version} when you save${item.type === "bundle" ? ", and so do the items this bundle installed" : ""}.`
              : `Saving keeps v${install.version} and its settings${item.type === "bundle" ? " for the bundle and its items" : ""}.`}
          </p>
        </fieldset>
      )}
      <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
        <legend className="mb-2 p-0 label-caps">Bots</legend>
        {!ownBotsOnly && (
        <div role="radiogroup" aria-label="Which bots" className="grid grid-cols-2 gap-1 rounded-control bg-sunken p-1">
          {(["all", "some"] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="radio"
              aria-checked={form.target === t}
              onClick={() => setForm((f) => ({ ...f, target: t }))}
              className={cn(
                "h-8 rounded-[6px] text-[13px] font-medium touch-target",
                form.target === t ? "bg-surface text-ink shadow-[0_0_0_1px_var(--line)]" : "text-subtle hover:text-ink",
              )}
            >
              {t === "all" ? "All bots" : "Specific bots"}
            </button>
          ))}
        </div>
        )}
        {form.target === "all" && !ownBotsOnly ? (
          <p className="m-0 text-[12px] text-subtle">Every bot gets it, including bots you add later.</p>
        ) : choosable.length === 0 ? (
          <p className="m-0 text-[13px] text-subtle">{ownBotsOnly ? "Create a bot to install this." : "There are no bots yet. Create one, or install on All bots."}</p>
        ) : (
          <ul aria-label="Choose bots" className="m-0 flex list-none flex-col p-0">
            {choosable.map((bot) => {
              const checked = form.target === "all" || form.botIds.includes(bot.id);
              const had = installedBots === "all" || (installedBots?.has(bot.id) ?? false);
              // Unchecking a bot that a bundle also covers takes it off this install only: the bot keeps the item.
              const keptByBundle = !!install && !install.viaBundle && bundleGrants.some((g) => covers(g.botIds, bot.id));
              const status = checked ? (had ? "Installed" : install ? "Will add" : null) : had ? (keptByBundle ? "Kept by bundle" : report || authored || item.type === "bundle" ? "Will remove" : "Off its own install") : null;
              const toggleable = mayToggle(bot);
              return (
                <li key={bot.id} className="border-b border-line last:border-b-0">
                  <label className={cn("flex min-h-11 items-center gap-2.5", toggleable ? "cursor-pointer" : "cursor-not-allowed text-subtle")}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!toggleable}
                      title={toggleable ? undefined : "Only this bot's manager can change this."}
                      onChange={(e) => toggleBot(bot.id, e.target.checked)}
                      className="size-[18px] shrink-0 cursor-pointer accent-(--accent)"
                    />
                    <BotAvatar color={bot.color} glyph={bot.glyph} size="sm" />
                    <span className="min-w-0 flex-1 truncate text-[14px]">{bot.name}</span>
                    {status && (
                      <span className={cn("text-[12px] font-medium", status === "Installed" ? "text-ready" : status === "Will remove" ? "text-danger" : "text-accent")}>
                        {status}
                      </span>
                    )}
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>

      {item.type === "bundle" && (
        <section aria-label="Bundle contents" className="flex flex-col gap-1.5 text-[13px]">
          <SectionLabel as="h3">Also installs</SectionLabel>
          {members?.status === "error" ? (
            <div role="alert" className="flex flex-col items-start gap-2 text-danger">
              <span>Couldn't load the bundle's items, so it can't be saved yet. {errorMessage(members.error)}</span>
              <Button type="button" size="sm" icon={<Icon.Retry size={14} />} onClick={members.retry}>
                Try again
              </Button>
            </div>
          ) : !ready ? (
            <p role="status" className="m-0 text-subtle">Loading the bundle's items…</p>
          ) : (
            <>
              {managed.length > 0 && (
                <p className="m-0">
                  {install ? "Keeps these installed with it" : "Installing this bundle also installs"}: {joinNames(managed.map((m) => m.name))}.
                </p>
              )}
              {ownInstalls.length > 0 && (
                <p className="m-0 text-subtle">
                  {joinNames(ownInstalls.map((m) => m.name))} {ownInstalls.length === 1 ? "is" : "are"} already installed on {ownInstalls.length === 1 ? "its" : "their"} own
                  and {ownInstalls.length === 1 ? "keeps its" : "keep their"} current settings, including saved secrets. The bundle's bots get{" "}
                  {ownInstalls.length === 1 ? "it" : "them"} too.
                </p>
              )}
              {goneFromCatalog.length > 0 && (
                <p className="m-0 text-subtle">
                  {joinNames(goneFromCatalog)} {goneFromCatalog.length === 1 ? "is" : "are"} no longer in the catalog.{" "}
                  {install && !usingCatalog ? "The installed copies keep working." : "Saving may fail until the publisher restores it."}
                </p>
              )}
              {moved.length > 0 && <p className="m-0">Also changes: {joinNames(moved)}.</p>}
              {dropped.length > 0 && (
                <p className="m-0 text-danger">
                  No longer included: {joinNames(dropped.map(memberName))}. {dropped.length === 1 ? "It is" : "They are"} removed unless another bundle needs{" "}
                  {dropped.length === 1 ? "it" : "them"}.
                </p>
              )}
            </>
          )}
        </section>
      )}

      {rows.length > 0 && (
        <section aria-label="Secrets" className="flex flex-col gap-3">
          <SectionLabel as="h3">{rows.some((r) => r.spec.required) ? "Required secrets" : "Secrets"}</SectionLabel>
          {rows.map(({ spec, saved, usedBy }) => {
            const fieldMissing = submitted && missing.some((m) => m.name === spec.name);
            return (
              <Field
                key={spec.name}
                label={
                  <span className="flex flex-wrap items-baseline gap-x-1.5">
                    {spec.label}
                    {spec.required ? <span className="text-[12px] font-normal text-danger">· required</span> : <span className="text-[12px] font-normal text-subtle">· optional</span>}
                    {saved && <span className="text-[12px] font-normal text-ready">· saved</span>}
                  </span>
                }
                error={fieldMissing ? `${spec.label} is required.` : undefined}
                hint={
                  <>
                    {spec.description && <span className="block">{spec.description}</span>}
                    {usedBy.length > 0 && <span className="block">Used by {joinNames(usedBy)}.</span>}
                    <span className="block">
                      {saved
                        ? "A value is saved. Leave this empty to keep it, or type a new one to replace it."
                        : "Stored encrypted on the server. Bots never see the value."}
                    </span>
                  </>
                }
              >
                {({ id, describedBy, invalid }) => (
                  <Input
                    id={id}
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    className="font-mono"
                    placeholder={saved ? "•••••••• (saved)" : spec.name}
                    aria-describedby={describedBy}
                    aria-invalid={invalid || undefined}
                    aria-required={spec.required && !saved}
                    value={form.secrets[spec.name] ?? ""}
                    onChange={(e) => setForm((f) => ({ ...f, secrets: { ...f.secrets, [spec.name]: e.target.value } }))}
                  />
                )}
              </Field>
            );
          })}
        </section>
      )}

      </fieldset>
      )}

      {(clientError || serverError) && (
        <div role="alert" className="flex items-start gap-2 rounded-panel border border-danger/40 bg-sunken px-3 py-2.5 text-[13px] text-danger">
          <Icon.Alert size={16} className="mt-px shrink-0" />
          <span>{clientError ?? serverError}</span>
        </div>
      )}

      <div className="flex flex-col gap-2">
        {delisted ? null : adminOnly ? (
          <Button variant="primary" className="h-11" disabled>
            Admin install only
          </Button>
        ) : (
          !lockedInstall && (
            <Button type="submit" variant="primary" className="h-11" loading={save.isPending} disabled={remove.isPending || membersUnknown}>
              {primaryLabel}
            </Button>
          )
        )}
        {blockedBy && <p className="m-0 text-[13px] text-subtle">{blockedBy}</p>}
        {install && mayRemove && (authored || !lockedInstall) && !blockedBy && (
          <Button
            variant="danger"
            onClick={() => {
              if (!authored) void grantsQuery.refetch();
              setConfirmUninstall(true);
            }}
            disabled={save.isPending || (!authored && !report)}
            loading={remove.isPending}
          >
            {uninstallLabel}
          </Button>
        )}
        {!authored && install && mayRemove && grantsQuery.isPending && <span className="text-[12px] text-subtle">Checking what else installs it…</span>}
      </div>

      <Dialog
        open={confirmUninstall}
        onClose={removeGuard.close}
        title={authored ? `Remove ${item.name} from Marketplace?` : keepsOthers ? `Remove ${item.name}'s own install?` : `Uninstall ${item.name}?`}
        footer={
          <>
            <Button disabled={removeGuard.sending} onClick={removeGuard.close}>
              Cancel
            </Button>
            <Button
              variant="primary"
              className="border-danger bg-danger"
              loading={remove.isPending}
              disabled={!removalReady || (!authored && !preview?.allowed)}
              onClick={() =>
                removeGuard.once(() => {
                  save.reset();
                  remove.mutate({ before: install!, shown: report, visit: routeVisit(router.history) });
                })
              }
            >
              {authored || keepsOthers ? "Remove" : "Uninstall"}
            </Button>
          </>
        }
      >
        {authored ? (
          <p className="m-0 text-[14px]">
            {`Nobody will be able to find or install it, and ${!install || install.botIds === "all" ? "every bot" : install.botIds.length ? joinNames(install.botIds.map(botName)) : "no bot"} will lose it, including bots other people added it to.`}
          </p>
        ) : (
          <div className="flex flex-col gap-2 text-[14px]">
            {grantsQuery.isError ? (
              <p role="alert" className="m-0 text-danger">
                Couldn't check what uninstalling would leave behind, so it can't be confirmed yet.{" "}
                <button type="button" className="font-medium text-accent hover:underline" onClick={() => void grantsQuery.refetch()}>
                  Retry
                </button>
              </p>
            ) : !removalReady || !report ? (
              <p className="m-0 text-subtle">Checking what else installs it…</p>
            ) : (
              <RemovalDetails report={report} itemId={item.id} botName={botName} onNavigate={() => setConfirmUninstall(false)} />
            )}
          </div>
        )}
        {remove.isPaused && (
          <p role="status" className="m-0 mt-3 text-[13px] text-subtle">
            You're offline. {item.name} will be {authored ? "removed" : "uninstalled"} when you're back online. Cancel to keep it.
          </p>
        )}
        {remove.error && (
          <p role="alert" className="m-0 mt-3 text-[13px] text-danger">
            {errorMessage(remove.error)}
          </p>
        )}
      </Dialog>
    </form>
  );
}

