/**
 * The chat tools that add things to a bot or look at what it has (PROTOCOL.md): `register_mcp_server` and
 * `install_marketplace_item` (kind "integration", always approved first), `find_marketplace_items` and
 * `list_integrations` (kind "lookup"). A key a server needs is never given in chat: the result links to the
 * item's Marketplace page, whose install form takes it.
 */
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { CopyButton } from "../../ui/CopyButton.tsx";
import { Icon, Pill, Spinner } from "../../ui/index.ts";
import { StatusBadge, ToolBlock, verb } from "./toolBlock.tsx";
import { str, toolStatus, type ToolView } from "./tools.ts";

type ItemType = "skill" | "mcp" | "bundle";
const typeWords: Record<ItemType, string> = { skill: "Skill", mcp: "Tool server", bundle: "Bundle" };
const isItemType = (v: unknown): v is ItemType => v === "skill" || v === "mcp" || v === "bundle";

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// ---------------------------------------------------------------------------------------------------------------
// App pages named by the server

/** A page in this app the server named, as a typed route; anything else is not linked. */
export type AppPage =
  | { to: "/marketplace/$itemId"; itemId: string }
  | { to: "/routines/$routineId"; routineId: string }
  | { to: "/webhooks/$endpointId"; endpointId: string };

/** "/marketplace/bot-mcp-01k…" -> the item route. Only the pages these tools name are recognised. */
export function appPage(page: unknown): AppPage | null {
  if (typeof page !== "string") return null;
  const m = /^\/(marketplace|routines|webhooks)\/([^/?#]+)\/?$/.exec(page);
  if (!m) return null;
  let id: string;
  try {
    id = decodeURIComponent(m[2]!);
  } catch {
    return null;
  }
  if (m[1] === "marketplace") return { to: "/marketplace/$itemId", itemId: id };
  if (m[1] === "routines") return { to: "/routines/$routineId", routineId: id };
  return { to: "/webhooks/$endpointId", endpointId: id };
}

function PageLink({ page, install, className, children }: { page: AppPage; install?: boolean; className?: string; children: ReactNode }) {
  switch (page.to) {
    case "/marketplace/$itemId":
      return (
        <Link to="/marketplace/$itemId" params={{ itemId: page.itemId }} search={install ? { install: true } : {}} className={className}>
          {children}
        </Link>
      );
    case "/routines/$routineId":
      return (
        <Link to="/routines/$routineId" params={{ routineId: page.routineId }} className={className}>
          {children}
        </Link>
      );
    case "/webhooks/$endpointId":
      return (
        <Link to="/webhooks/$endpointId" params={{ endpointId: page.endpointId }} className={className}>
          {children}
        </Link>
      );
  }
}

const primaryLink =
  "inline-flex h-[30px] items-center gap-2 self-start rounded-control border border-accent bg-accent px-2.5 text-[13px] font-medium text-on-accent hover:no-underline hover:opacity-90 touch-target";

// ---------------------------------------------------------------------------------------------------------------
// Approval card bodies

export interface McpAuth {
  header: string;
  scheme: "bearer" | "plain";
  label: string;
}

/** `register_mcp_server`'s `auth`, with the server's default header. */
export function mcpAuth(v: unknown): McpAuth | undefined {
  if (!isObject(v)) return undefined;
  return {
    header: str(v.header) ?? "Authorization",
    scheme: v.scheme === "plain" ? "plain" : "bearer",
    label: str(v.label) ?? "key",
  };
}

/** Input keys the integration approval shows in its own body rather than in the parameter list. */
export function shownInBody(view: ToolView): string[] {
  if (view.name === "register_mcp_server") return ["name", "description", "url", "auth"];
  if (view.name === "install_marketplace_item") return ["item"];
  return [];
}

/** What a bot asks to connect: name, description, the full address and how its key is sent. */
export function McpServerRequest({ view, botName }: { view: ToolView; botName: string }) {
  const name = str(view.input.name);
  const description = str(view.input.description);
  const url = str(view.input.url);
  const auth = mcpAuth(view.input.auth);
  const unencrypted = !!url && /^http:/i.test(url);
  return (
    <div className="flex flex-col gap-2.5 text-[13px]">
      {(name || description) && (
        <div className="flex flex-col gap-0.5">
          {name && <span className="font-semibold [overflow-wrap:anywhere]">{name}</span>}
          {description && <span className="text-subtle [overflow-wrap:anywhere]">{description}</span>}
        </div>
      )}
      <div className="flex flex-col gap-1">
        <span className="text-[12px] font-medium text-subtle">Address</span>
        <code aria-label="Server address" className="block whitespace-pre-wrap [overflow-wrap:anywhere] rounded-control bg-sunken px-3 py-2 font-mono text-[12.5px] text-ink">
          {url ?? "No address given"}
        </code>
        {unencrypted && <span className="text-[12px] text-danger">This address is not encrypted (http, not https).</span>}
      </div>
      <p className="m-0">
        {botName} sends every call to these tools, and what it passes them, to this address. Approval adds the server to the Marketplace and{" "}
        {auth ? `installs it on ${botName} only, once you have added the key.` : `installs it on ${botName} only.`}
      </p>
      {auth ? (
        <p className="m-0 flex items-start gap-2 rounded-control border border-line px-3 py-2">
          <Icon.Shield size={15} className="mt-px shrink-0 text-subtle" />
          <span>
            It needs a {auth.label}, sent{" "}
            {auth.scheme === "bearer" ? (
              <>
                as <span className="font-mono">Bearer &lt;key&gt;</span>
              </>
            ) : (
              "as is"
            )}{" "}
            in the <span className="font-mono">{auth.header}</span> header
            . After you approve, you enter it on the server's Marketplace page. Never paste it into this chat.
          </span>
        </p>
      ) : (
        <p className="m-0 text-subtle">It does not ask for a key.</p>
      )}
    </div>
  );
}

export function InstallRequest({ botName }: { botName: string }) {
  return (
    <p className="m-0 text-[13px] text-subtle">
      Approval installs it on {botName} only. If it needs a key, you add it on the item's Marketplace page afterwards, never in this chat.
    </p>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Results

export interface IntegrationOutcome {
  id: string;
  name: string;
  type?: ItemType;
  outcome: "installed" | "already_installed" | "needs_secrets";
  page: AppPage | null;
  message?: string;
  secrets: { name: string; label: string }[];
}

export function parseIntegrationOutcome(output: unknown): IntegrationOutcome | null {
  if (!isObject(output)) return null;
  const id = str(output.id);
  const outcome = output.outcome;
  if (!id || (outcome !== "installed" && outcome !== "already_installed" && outcome !== "needs_secrets")) return null;
  const secrets = Array.isArray(output.secrets)
    ? output.secrets.filter(isObject).flatMap((s) => (str(s.name) ? [{ name: s.name as string, label: str(s.label) ?? (s.name as string) }] : []))
    : [];
  return {
    id,
    name: str(output.name) ?? id,
    type: isItemType(output.type) ? output.type : undefined,
    outcome,
    // Without a page from the server, the item's own page.
    page: appPage(output.page) ?? { to: "/marketplace/$itemId", itemId: id },
    message: str(output.message),
    secrets,
  };
}

function joinLabels(labels: string[]): string {
  return labels.length <= 1 ? (labels[0] ?? "") : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
}

/** `register_mcp_server` / `install_marketplace_item` once decided. `fallback` renders an answer that is not understood. */
export function IntegrationResult({ view, botName, fallback }: { view: ToolView; botName?: string; fallback: ReactNode }) {
  const status = toolStatus(view);
  const registering = view.name === "register_mcp_server";
  const asked = (registering ? str(view.input.name) : str(view.input.item)) ?? (registering ? "a tool server" : "an item");
  const icon = registering ? <Icon.Plug size={15} /> : <Icon.Marketplace size={15} />;
  if (status !== "done") {
    const words = registering
      ? { running: "Connecting ", done: "Connected ", denied: "Didn't connect ", waiting: "Wants to connect ", error: "Couldn't connect " }
      : { running: "Installing ", done: "Installed ", denied: "Didn't install ", waiting: "Wants to install ", error: "Couldn't install " };
    return (
      <div role="note" className="flex items-start gap-2 text-[13px] text-subtle">
        <span className="mt-px shrink-0">{icon}</span>
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {verb(status, words)}
          <strong className="font-semibold text-ink">{asked}</strong>
          {botName ? ` ${registering ? "to" : "on"} ${botName}` : ""}
          {status === "error" && view.errorText && <span className="text-danger">: {view.errorText}</span>}
        </span>
        {status === "running" && <Spinner size={12} className="mt-0.5 text-busy" />}
      </div>
    );
  }
  const result = parseIntegrationOutcome(view.output);
  if (!result) return <>{fallback}</>;
  const needsKey = result.outcome === "needs_secrets";
  const keys = result.secrets.map((s) => s.label);
  const keyWord = keys.length > 1 ? "keys" : "key";
  return (
    <section aria-label={`${registering ? "Tool server" : "Marketplace item"}: ${result.name}`} className="flex flex-col gap-2 rounded-panel border border-line bg-surface p-3 text-[13px]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-subtle">{icon}</span>
        <strong className="min-w-0 font-semibold [overflow-wrap:anywhere]">{result.name}</strong>
        {result.type && <span className="text-[12px] text-subtle">{typeWords[result.type]}</span>}
        <span className="ml-auto">
          {needsKey ? (
            <Pill tone="accent">{keys.length > 1 ? "Needs keys" : "Needs a key"}</Pill>
          ) : result.outcome === "installed" ? (
            <Pill tone="ready" dot>
              Installed
            </Pill>
          ) : (
            <Pill tone="neutral">Already installed</Pill>
          )}
        </span>
      </div>
      {result.message && <p className="m-0 [overflow-wrap:anywhere]">{result.message}</p>}
      {needsKey && keys.length > 0 && <p className="m-0 text-subtle">It needs {joinLabels(keys)}. Enter {keys.length > 1 ? "them" : "it"} on the Marketplace page, not in this chat.</p>}
      {result.page &&
        (needsKey ? (
          <PageLink page={result.page} install className={primaryLink}>
            <Icon.Shield size={14} />
            Add the {keyWord} in Marketplace
          </PageLink>
        ) : (
          <PageLink page={result.page} className="self-start text-accent hover:underline">
            Open {result.name} in Marketplace
          </PageLink>
        ))}
    </section>
  );
}

/** A webhook's public address with a copy button, for `create_webhook`'s result. */
export function WebhookAddress({ url }: { url: string }) {
  return (
    <span className="mt-1.5 flex flex-wrap items-center gap-2">
      <code aria-label="Webhook address" className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] rounded-control bg-sunken px-2.5 py-1.5 font-mono text-[12.5px] text-ink">
        {url}
      </code>
      <CopyButton value={url} label="webhook address" />
    </span>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Lookups

interface FoundItem {
  id: string;
  name: string;
  type?: ItemType;
  publisher?: string;
  description?: string;
  onThisBot: boolean;
  needsSecrets: string[];
}

function parseFound(output: unknown): { items: FoundItem[]; more: boolean } | null {
  if (!isObject(output) || !Array.isArray(output.items)) return null;
  const items = output.items.filter(isObject).flatMap((i): FoundItem[] => {
    const id = str(i.id);
    if (!id) return [];
    return [{
      id,
      name: str(i.name) ?? id,
      type: isItemType(i.type) ? i.type : undefined,
      publisher: str(i.publisher),
      description: str(i.description),
      onThisBot: i.onThisBot === true,
      needsSecrets: Array.isArray(i.needsSecrets) ? i.needsSecrets.filter((s): s is string => typeof s === "string" && s !== "") : [],
    }];
  });
  return { items, more: output.more === true };
}

interface Integrations {
  skills: { itemId: string; name: string; description?: string }[];
  mcpServers: { itemId: string; name: string; address?: string }[];
  routines: { id: string; name: string; enabled: boolean; schedule?: string; page: AppPage }[];
  webhooks: { id: string; name: string; enabled: boolean; url?: string; page: AppPage }[];
}

const listOf = (v: unknown) => (Array.isArray(v) ? v.filter(isObject) : []);

function parseIntegrations(output: unknown): Integrations | null {
  if (!isObject(output)) return null;
  if (!["skills", "mcpServers", "routines", "webhooks"].some((k) => Array.isArray(output[k]))) return null;
  return {
    skills: listOf(output.skills).flatMap((s) => (str(s.itemId) ? [{ itemId: s.itemId as string, name: str(s.name) ?? (s.itemId as string), description: str(s.description) }] : [])),
    mcpServers: listOf(output.mcpServers).flatMap((s) => (str(s.itemId) ? [{ itemId: s.itemId as string, name: str(s.name) ?? (s.itemId as string), address: str(s.address) }] : [])),
    routines: listOf(output.routines).flatMap((r) =>
      str(r.id) ? [{ id: r.id as string, name: str(r.name) ?? (r.id as string), enabled: r.enabled !== false, schedule: str(r.schedule), page: appPage(r.page) ?? { to: "/routines/$routineId" as const, routineId: r.id as string } }] : [],
    ),
    webhooks: listOf(output.webhooks).flatMap((w) =>
      str(w.id) ? [{ id: w.id as string, name: str(w.name) ?? (w.id as string), enabled: w.enabled !== false, url: str(w.url), page: appPage(w.page) ?? { to: "/webhooks/$endpointId" as const, endpointId: w.id as string } }] : [],
    ),
  };
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Row({ children }: { children: ReactNode }) {
  return <li className="flex min-w-0 flex-col gap-0.5 px-3.5 py-2 text-[13px]">{children}</li>;
}

function Group({ title, empty, children }: { title: string; empty: string; children: ReactNode[] }) {
  return (
    <div>
      <p className="m-0 px-3.5 pt-2.5 label-caps">{title}</p>
      {children.length ? (
        <ul aria-label={title} className="m-0 flex list-none flex-col divide-y divide-line p-0">
          {children}
        </ul>
      ) : (
        <p className="m-0 px-3.5 py-2 text-[13px] text-subtle">{empty}</p>
      )}
    </div>
  );
}

const itemLink = (itemId: string, name: string) => (
  <Link to="/marketplace/$itemId" params={{ itemId }} search={{}} className="font-medium text-accent hover:underline [overflow-wrap:anywhere]">
    {name}
  </Link>
);

/** `find_marketplace_items` and `list_integrations`: a collapsed block that lists what was found, with links. */
export function LookupBlock({ view, botName }: { view: ToolView; botName?: string }) {
  const status = toolStatus(view);
  const finding = view.name === "find_marketplace_items";
  const who = botName ?? "the bot";
  const query = str(view.input.query);
  const type = isItemType(view.input.type) ? view.input.type : undefined;
  const label = finding ? "Tool call: search Marketplace" : `Tool call: list ${who}'s skills and tools`;
  const icon = finding ? <Icon.Search size={16} /> : <Icon.Marketplace size={16} />;
  const title = finding ? (
    <>
      {verb(status, { running: "Searching Marketplace", done: "Searched Marketplace", denied: "Didn't search Marketplace", waiting: "Wants to search Marketplace", error: "Couldn't search Marketplace" })}
      {query && <> for “{query}”</>}
      {type && <span className="text-subtle"> · {typeWords[type].toLowerCase()}s</span>}
    </>
  ) : (
    verb(status, { running: `Checking ${who}'s skills and tools`, done: `Checked ${who}'s skills and tools`, denied: `Didn't check ${who}'s skills and tools`, waiting: `Wants to check ${who}'s skills and tools`, error: `Couldn't check ${who}'s skills and tools` })
  );

  if (status === "error") {
    return (
      <ToolBlock label={label} icon={icon} title={title} status={<StatusBadge status={status} />} defaultOpen>
        {view.errorText ? <p className="m-0 px-3.5 py-2.5 text-[13px] text-danger">{view.errorText}</p> : undefined}
      </ToolBlock>
    );
  }
  if (status !== "done") return <ToolBlock label={label} icon={icon} title={title} status={<StatusBadge status={status} />} defaultOpen={false} />;

  if (finding) {
    const found = parseFound(view.output);
    if (!found) return <ToolBlock label={label} icon={icon} title={title} status={<StatusBadge status="done" />} defaultOpen={false} />;
    return (
      <ToolBlock label={label} icon={icon} title={title} status={null} meta={`${found.items.length}${found.more ? "+" : ""} found`} defaultOpen={false}>
        {found.items.length ? (
          <ul aria-label="Found in Marketplace" className="m-0 flex list-none flex-col divide-y divide-line p-0">
            {found.items.map((item) => (
              <Row key={item.id}>
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  {itemLink(item.id, item.name)}
                  {item.type && <span className="text-[12px] text-subtle">{typeWords[item.type]}</span>}
                  {item.publisher && <span className="text-[12px] text-subtle">by {item.publisher}</span>}
                  {item.onThisBot && (
                    <Pill tone="ready" dot>
                      On {who}
                    </Pill>
                  )}
                </span>
                {item.description && <span className="text-subtle [overflow-wrap:anywhere]">{item.description}</span>}
                {item.needsSecrets.length > 0 && <span className="text-[12px] text-subtle">Needs {joinLabels(item.needsSecrets)}</span>}
              </Row>
            ))}
            {found.more && <li className="px-3.5 py-2 text-[12px] text-subtle">More items match; the bot saw only these.</li>}
          </ul>
        ) : (
          <p className="m-0 px-3.5 py-2.5 text-[13px] text-subtle">Nothing in the Marketplace matched.</p>
        )}
      </ToolBlock>
    );
  }

  const have = parseIntegrations(view.output);
  if (!have) return <ToolBlock label={label} icon={icon} title={title} status={<StatusBadge status="done" />} defaultOpen={false} />;
  const summary = [
    count(have.skills.length, "skill", "skills"),
    count(have.mcpServers.length, "tool server", "tool servers"),
    count(have.routines.length, "routine", "routines"),
    count(have.webhooks.length, "webhook", "webhooks"),
  ].join(", ");
  const off = (enabled: boolean) => (enabled ? null : <Pill tone="idle" dot="hollow">Off</Pill>);
  return (
    <ToolBlock label={label} icon={icon} title={title} status={null} meta={<span className="font-sans">{summary}</span>} defaultOpen={false}>
      <div className="flex flex-col pb-1">
        <Group title="Skills" empty="No skills.">
          {have.skills.map((s) => (
            <Row key={s.itemId}>
              {itemLink(s.itemId, s.name)}
              {s.description && <span className="text-subtle [overflow-wrap:anywhere]">{s.description}</span>}
            </Row>
          ))}
        </Group>
        <Group title="Tool servers" empty="No tool servers.">
          {have.mcpServers.map((s) => (
            <Row key={s.itemId}>
              {itemLink(s.itemId, s.name)}
              {s.address && <span className="font-mono text-[12px] text-subtle [overflow-wrap:anywhere]">{s.address}</span>}
            </Row>
          ))}
        </Group>
        <Group title="Routines" empty="No routines.">
          {have.routines.map((r) => (
            <Row key={r.id}>
              <span className="flex flex-wrap items-center gap-2">
                <PageLink page={r.page} className="font-medium text-accent hover:underline [overflow-wrap:anywhere]">
                  {r.name}
                </PageLink>
                {off(r.enabled)}
              </span>
              {r.schedule && <span className="font-mono text-[12px] text-subtle">{r.schedule}</span>}
            </Row>
          ))}
        </Group>
        <Group title="Webhooks" empty="No webhooks.">
          {have.webhooks.map((w) => (
            <Row key={w.id}>
              <span className="flex flex-wrap items-center gap-2">
                <PageLink page={w.page} className="font-medium text-accent hover:underline [overflow-wrap:anywhere]">
                  {w.name}
                </PageLink>
                {off(w.enabled)}
              </span>
              {w.url && <span className="font-mono text-[12px] text-subtle [overflow-wrap:anywhere]">{w.url}</span>}
            </Row>
          ))}
        </Group>
      </div>
    </ToolBlock>
  );
}
