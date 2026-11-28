import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { Bot, MarketplaceItemDetail } from "@botyard/core";
import { errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { BotAvatar, Button, Dialog, Field, Icon, Input, SectionLabel, useToast } from "../../ui/index.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { useTakeBack } from "../../lib/takeBack.ts";
import { useInstallMutation, useUninstallMutation } from "./hooks.ts";
import { activeBots } from "../bots/archive.tsx";
import {
  BOT_SOURCE,
  hasUpdate,
  initialForm,
  joinNames,
  membersManagedByBundle,
  missingSecrets,
  runsOnHost,
  secretRows,
  toInstallInput,
  type InstallFormState,
} from "./logic.ts";

export interface InstallPanelProps {
  item: MarketplaceItemDetail;
  /** Bundle members' details (with their installs); undefined while loading or for non-bundles. */
  members?: MarketplaceItemDetail[];
  bots: Bot[];
  /** Name of the bundle that installed this item, when `item.install.viaBundle` is set. */
  viaBundleName?: string;
  /** Called after a successful install, update or uninstall (the phone sheet closes itself). */
  onDone?: () => void;
}

/** Install / update / uninstall form for one item, bound to PUT and DELETE /api/installs/:itemId. */
export function InstallPanel({ item, members, bots, viaBundleName, onDone }: InstallPanelProps) {
  const toast = useToast();
  const navigate = useNavigate();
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
  const save = useInstallMutation(item.id);
  // Members put items only on the bots they manage and never on all bots; only an admin decides for other people's
  // bots. A skill published by a workspace bot stays published with no bots; removing it unpublishes it.
  const authored = item.source === BOT_SOURCE;
  // The outcome is reported from the mutation itself, so an uninstall already sent when the panel goes away (the
  // person navigated elsewhere) still says how it ended.
  const remove = useUninstallMutation(item.id, {
    onSuccess: () => {
      toast.success(authored ? `${item.name} removed from Marketplace.` : `${item.name} uninstalled.`);
      if (!removeGuard.shown.current) return;
      setConfirmUninstall(false);
      onDone?.();
      if (authored) void navigate({ to: "/marketplace", search: { tab: "skill" } });
    },
    onError: (err) => {
      if (!removeGuard.shown.current) toast.error(`${item.name} was not ${authored ? "removed" : "uninstalled"}. ${errorMessage(err)}`);
    },
  });
  // The confirmation stays open until the uninstall answers, so one confirmed offline can still be cancelled; closing
  // it or leaving the page takes it back too (see lib/takeBack.ts).
  const removeGuard = useTakeBack(confirmUninstall, [remove], () => setConfirmUninstall(false));
  const ownBotsOnly = !isAdmin;
  const mayToggle = (bot: Bot) => !ownBotsOnly || mayManage(bot.createdBy);
  const mayRemove = !!install && mayManage(install.installedBy);
  // Anyone may install; changing an install (bots, secrets, version) or removing it needs whoever installed it or an admin.
  const lockedInstall = !!install && (authored ? ownBotsOnly && install.botIds === "all" : !mayRemove);
  // On someone else's install, a person may still take it off the bots they manage.
  const myBotsOnIt =
    lockedInstall && !authored && install.botIds !== "all" ? bots.filter((bot) => install.botIds.includes(bot.id) && mayManage(bot.createdBy)) : [];
  const takeOff = (bot: Bot) => {
    if (!install || install.botIds === "all") return;
    save.mutate(
      { botIds: install.botIds.filter((id) => id !== bot.id) },
      { onSuccess: () => toast.success(`${item.name} was taken off ${bot.name}.`) },
    );
  };
  // Items that start a process on the server host are admin installs.
  const adminOnly = !install && !isAdmin && runsOnHost(item, members);
  const readOnly = lockedInstall || adminOnly;

  // When the install changes elsewhere (another tab, a bundle), start again from the stored state.
  const installStamp = install ? JSON.stringify([install.updatedAt, install.botIds]) : "none";
  useEffect(() => {
    setForm(startForm());
    setSubmitted(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the stored install and its effective assignments
  }, [installStamp]);

  const rows = useMemo(() => secretRows(item, members), [item, members]);
  const missing = missingSecrets(rows, form.secrets);
  // A bot-created skill stays published with no bots, so an empty choice is allowed there.
  const noBots = !authored && form.target === "some" && form.botIds.length === 0;
  const update = hasUpdate(item.version, install);
  const installedBots = install ? (install.botIds === "all" ? "all" : new Set(install.botIds)) : null;
  const botName = (id: string) => bots.find((b) => b.id === id)?.name ?? id;
  // Archived bots can't be given anything new; one it is already on stays listed so it can be taken off.
  const choosable = activeBots(bots, install && install.botIds !== "all" ? install.botIds : []);

  const managed = item.type === "bundle" && members ? membersManagedByBundle(members) : [];
  const ownInstalls = item.type === "bundle" && members ? members.filter((m) => !managed.includes(m)) : [];

  const primaryLabel = install
    ? update
      ? `Update to v${item.version}`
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
    if (readOnly) return;
    setSubmitted(true);
    if (noBots || missing.length) return;
    save.mutate(toInstallInput(form), {
      onSuccess: (result) => {
        setForm((f) => ({ ...f, secrets: {} }));
        setSubmitted(false);
        const where = result.botIds === "all" ? "all bots" : result.botIds.length ? joinNames(result.botIds.map(botName)) : "no bots";
        toast.success(install ? `${item.name} updated on ${where}.` : `${item.name} installed on ${where}.`);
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
  // An uninstall's error is shown in its confirmation, which stays open on an error.
  const serverError = save.error ? errorMessage(save.error) : null;

  return (
    <form onSubmit={onSubmit} aria-label={`Install ${item.name}`} className="flex flex-col gap-5" noValidate>
      {install && (
        <div className="flex flex-col gap-1 rounded-panel border border-line bg-sunken px-3 py-2.5 text-[13px]">
          <span className="inline-flex items-center gap-1.5 font-medium text-ready">
            <Icon.Check size={14} />
            {install.botIds === "all" ? "Installed on all bots" : install.botIds.length ? `Installed on ${joinNames(install.botIds.map(botName))}` : "Not on any bot yet"}
          </span>
          <span className="text-subtle">
            Version <span className="font-mono">{install.version}</span>
            {update && (
              <>
                {" "}
                · <span className="text-accent">v{item.version} available</span>
              </>
            )}
          </span>
          {install.viaBundle && (
            <span className="text-subtle">
              Installed as part of the{" "}
              <Link to="/marketplace/$itemId" params={{ itemId: install.viaBundle }} className="text-accent hover:underline">
                {viaBundleName ?? install.viaBundle}
              </Link>{" "}
              bundle. Saving here makes it a separate install.
            </span>
          )}
        </div>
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
      <fieldset disabled={readOnly} className="m-0 flex min-w-0 flex-col gap-5 border-0 p-0">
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
              const status = checked ? (had ? "Installed" : install ? "Will add" : null) : had ? "Will remove" : null;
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
          {!members ? (
            <p className="m-0 text-subtle">Loading the bundle's items…</p>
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
                  and {ownInstalls.length === 1 ? "keeps its" : "keep their"} current settings.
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

      {(clientError || serverError) && (
        <div role="alert" className="flex items-start gap-2 rounded-panel border border-danger/40 bg-sunken px-3 py-2.5 text-[13px] text-danger">
          <Icon.Alert size={16} className="mt-px shrink-0" />
          <span>{clientError ?? serverError}</span>
        </div>
      )}

      <div className="flex flex-col gap-2">
        {adminOnly ? (
          <Button variant="primary" className="h-11" disabled>
            Admin install only
          </Button>
        ) : (
          !lockedInstall && (
            <Button type="submit" variant="primary" className="h-11" loading={save.isPending} disabled={remove.isPending}>
              {primaryLabel}
            </Button>
          )
        )}
        {install && mayRemove && (authored || !lockedInstall) && (
          <Button variant="danger" onClick={() => setConfirmUninstall(true)} disabled={save.isPending} loading={remove.isPending}>
            {authored ? "Remove from Marketplace" : "Uninstall"}
          </Button>
        )}
      </div>

      <Dialog
        open={confirmUninstall}
        onClose={removeGuard.close}
        title={authored ? `Remove ${item.name} from Marketplace?` : `Uninstall ${item.name}?`}
        footer={
          <>
            <Button disabled={removeGuard.sending} onClick={removeGuard.close}>
              Cancel
            </Button>
            <Button
              variant="primary"
              className="border-danger bg-danger"
              loading={remove.isPending}
              onClick={() =>
                removeGuard.once(() => {
                  save.reset();
                  remove.mutate();
                })
              }
            >
              {authored ? "Remove" : "Uninstall"}
            </Button>
          </>
        }
      >
        <p className="m-0 text-[14px]">
          {authored
            ? `Nobody will be able to find or install it, and ${!install || install.botIds === "all" ? "every bot" : install.botIds.length ? joinNames(install.botIds.map(botName)) : "no bot"} will lose it, including bots other people added it to.`
            : `${!install || install.botIds === "all" ? "Every bot" : joinNames(install.botIds.map(botName))} will lose it, and its saved secrets are deleted.`}
          {item.type === "bundle" && " Items the bundle installed are removed too, unless you installed them on their own or another bundle still needs them."}
        </p>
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
