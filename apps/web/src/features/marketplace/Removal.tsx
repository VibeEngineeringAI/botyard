/**
 * Telling the truth about grants and uninstalls. Everything here reads the
 * server's report (`InstallGrants`): bundle membership is the installed
 * snapshot's, which the catalog cannot tell the client. Nothing is claimed
 * from a report that is missing, and what happened after an uninstall is read
 * back from the server rather than assumed from the preview.
 */
import { Link } from "@tanstack/react-router";
import type { PublicInstall } from "@botyard/core";
import { ApiError, api } from "../../lib/api.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { fetchInstallGrants } from "./hooks.ts";
import { botsLabel, grantSources, joinNames, lostLabel, secretList, type Grant, type InstallGrants, type RemovalEffect } from "./logic.ts";

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const verb = (subject: string, singular: string, plural: string) => (/ and |all bots|every bot/.test(subject) ? plural : singular);

export function BundleLink({ bundleId, names, onNavigate }: { bundleId: string; names: Record<string, string>; onNavigate?: () => void }) {
  return (
    <Link to="/marketplace/$itemId" params={{ itemId: bundleId }} onClick={onNavigate} className="text-accent hover:underline">
      {names[bundleId] ?? bundleId}
    </Link>
  );
}

/** Each install record that puts the item on bots. */
export function GrantList({ grants, names, botName }: { grants: Grant[]; names: Record<string, string>; botName: (id: string) => string }) {
  const { mayManage } = useViewer();
  return (
    <ul aria-label="Why bots have it" className="m-0 flex list-none flex-col gap-0.5 p-0 text-subtle">
      {grants.map((grant) =>
        grant.kind === "direct" || !grant.bundleId ? (
          <li key="direct">Its own install: {botsLabel(grant.botIds, botName)}</li>
        ) : (
          <li key={grant.bundleId}>
            The <BundleLink bundleId={grant.bundleId} names={names} /> bundle: {botsLabel(grant.botIds, botName)}
            {mayManage(grant.installedBy) ? "" : " (installed by someone else)"}
          </li>
        ),
      )}
    </ul>
  );
}

/** Where to go to remove what remains, and whether this person can. */
function RemainingRoute({ grants, names, delisted, onNavigate }: { grants: Grant[]; names: Record<string, string>; delisted: string[]; onNavigate: () => void }) {
  const { mayManage } = useViewer();
  const bundles = grants.filter((g): g is Grant & { bundleId: string } => g.kind === "bundle" && !!g.bundleId);
  if (!bundles.length) return null;
  return (
    <ul aria-label="What still installs it" className="m-0 flex list-none flex-col gap-1 p-0">
      {bundles.map((g) => (
        <li key={g.bundleId}>
          <BundleLink bundleId={g.bundleId} names={names} onNavigate={onNavigate} />
          {": "}
          {delisted.includes(g.bundleId)
            ? mayManage(g.installedBy)
              ? "no longer in the catalog, so it can only be uninstalled. You can do that on its page."
              : "no longer in the catalog, and someone else installed it. Only they or an admin can uninstall it."
            : mayManage(g.installedBy)
            ? "you can uninstall it, or change its bots, on its page."
            : g.botIds === "all"
              ? "someone else installed it on every bot. Only they or an admin can change or uninstall it."
              : "someone else installed it. Only they or an admin can uninstall it; you can take the bots you manage off it on its page."}
        </li>
      ))}
    </ul>
  );
}

function effectSentence(effect: RemovalEffect, report: InstallGrants, botName: (id: string) => string): string {
  const name = report.names[effect.itemId] ?? effect.itemId;
  if (effect.after === null) return `${name} is uninstalled${effect.secretsDeleted.length ? ` and its saved secrets (${secretList(effect.secretsDeleted)}) are deleted` : ""}.`;
  const lost = lostLabel(effect.before, effect.after, botName);
  const kept = effect.secretsKept.length ? `, and keeps its saved secrets (${secretList(effect.secretsKept)})` : "";
  return `${name} stays on ${botsLabel(effect.after, botName)} through ${grantSources(effect.grantsAfter, report.names)}${kept}.${lost ? ` ${capitalize(lost)} ${verb(lost, "loses", "lose")} it.` : ""}`;
}

/** The confirmation's body: what uninstalling does to this item and to everything it affects. */
export function RemovalDetails({ report, itemId, botName, onNavigate }: { report: InstallGrants; itemId: string; botName: (id: string) => string; onNavigate: () => void }) {
  if (!report.uninstall.allowed) return <p className="m-0">{report.uninstall.message}</p>;
  const [self, ...others] = report.uninstall.effects;
  if (!self || self.itemId !== itemId) return null;
  const isBundle = self.type === "bundle";
  return (
    <>
      {isBundle ? (
        <p className="m-0">{`${capitalize(botsLabel(self.before, botName))} ${verb(botsLabel(self.before, botName), "loses", "lose")} what only this bundle gave ${self.before === "all" || self.before.length !== 1 ? "them" : "it"}.${self.secretsDeleted.length ? ` The bundle's saved secrets (${secretList(self.secretsDeleted)}) are deleted.` : ""}`}</p>
      ) : self.after === null ? (
        // The installed edition, not a version the form has picked but not saved.
        <p className="m-0">{`${capitalize(botsLabel(self.before, botName))} will lose v${report.install.version}${self.secretsDeleted.length ? `, and its saved secrets (${secretList(self.secretsDeleted)}) are deleted` : ""}.`}</p>
      ) : (
        <>
          <p className="m-0">
            {(() => {
              const lost = lostLabel(self.before, self.after, botName);
              const sources = grantSources(self.grantsAfter, report.names);
              const where = self.after === "all" ? "all bots, including bots added later," : botsLabel(self.after, botName);
              return `${lost ? `${capitalize(lost)} will lose it.` : "No bot loses it."} It stays on ${where} through ${sources}.`;
            })()}
          </p>
          <p className="m-0">
            {self.secretsKept.length
              ? `Its saved secrets (${secretList(self.secretsKept)}) are not deleted: they are deleted only when nothing installs it any more.`
              : "It has no saved secrets."}
          </p>
          <p className="m-0">To take it off every bot, the rest has to go too:</p>
          <RemainingRoute grants={self.grantsAfter} names={report.names} delisted={report.delisted ?? []} onNavigate={onNavigate} />
        </>
      )}
      {isBundle && others.length === 0 && <p className="m-0">No other installed item changes.</p>}
      {others.map((effect) => (
        <p key={effect.itemId} className="m-0">
          {effectSentence(effect, report, botName)}
        </p>
      ))}
    </>
  );
}

/** Ids of every installed item, or undefined when they could not be read. */
export async function installedIds(): Promise<Set<string> | undefined> {
  try {
    return new Set((await api.marketplace.installs()).items.map((i) => i.itemId));
  } catch {
    return undefined;
  }
}

/**
 * The message after an uninstall answered 200, from what the server holds now:
 * the item and anything the preview said it would affect are read back, so a
 * change that raced the uninstall is reported as it turned out. When that read
 * fails, nothing is claimed beyond the request having gone through.
 */
export async function afterRemovalMessage(
  itemName: string,
  install: PublicInstall,
  preview: InstallGrants | undefined,
  botName: (id: string) => string,
  listedBefore?: Set<string>,
): Promise<string> {
  const uncertain = `The uninstall of ${itemName} went through, but what is still installed could not be checked. Reload to see.`;
  if (install.type === "bundle") {
    const now = await installedIds();
    if (!now) return uncertain;
    if (now.has(install.itemId)) return `${itemName} is installed again: someone installed it while it was being removed.`;
    const name = (id: string) => preview?.names[id] ?? id;
    const previewed = preview?.uninstall.allowed ? preview.uninstall.effects.filter((e) => e.itemId !== install.itemId) : [];
    // Compared with what was installed just before the request (when known), so a member that another change took away is still reported.
    const candidates = new Set([...previewed.map((e) => e.itemId), ...[...(listedBefore ?? [])].filter((id) => id !== install.itemId)]);
    const gone = [...candidates].filter((id) => !now.has(id));
    const stays = previewed.filter((e) => now.has(e.itemId)).map((e) => e.itemId);
    const parts = [`${itemName} uninstalled.`];
    if (gone.length) {
      parts.push(`${joinNames(gone.map(name))} ${gone.length === 1 ? "is" : "are"} no longer installed${gone.length === 1 ? ", with any saved secrets it had" : ", with any saved secrets they had"}.`);
    }
    if (stays.length) parts.push(`${joinNames(stays.map(name))} ${stays.length === 1 ? "is" : "are"} still installed.`);
    if (!preview && !listedBefore) parts.push("Reload to see what else changed.");
    return parts.join(" ");
  }
  let report: InstallGrants;
  try {
    report = await fetchInstallGrants(install.itemId);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return `${itemName} uninstalled from every bot.${install.secretNames.length ? " Its saved secrets were deleted." : ""}`;
    }
    return uncertain;
  }
  const saved = report.install.secretNames;
  const where = report.reach === "all" ? "all bots" : botsLabel(report.reach, botName);
  const sources = grantSources(report.grants, report.names);
  return `${report.grants.some((g) => g.kind === "direct") ? `${itemName} is installed on its own again` : `Removed ${itemName}'s own install`}. It is still on ${where}${sources ? ` through ${sources}` : ""}${saved.length ? `, with its saved secrets (${secretList(saved)})` : ""}.`;
}
