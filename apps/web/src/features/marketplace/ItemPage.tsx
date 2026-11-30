import { Link } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import type { McpSpec, PublicInstall } from "@botyard/core";
import { errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { Button, Card, CodeBlock, Drawer, EmptyState, ErrorState, Icon, SectionLabel, Skeleton } from "../../ui/index.ts";
import { useBotList, useBundleMembers, useInstallGrants, useMarketplaceItem, useMarketplaceItemsById, useMediaQuery } from "./hooks.ts";
import { ChatOrigin } from "./ChatOrigin.tsx";
import { InstallPanel } from "./InstallPanel.tsx";
import { BOT_SOURCE, CHAT_SOURCE, isRemote, typeLabel, versionChange, type BotList, type ItemDetail, type MemberState } from "./logic.ts";
import { InstalledLine, ItemIcon, SourceMarker, TypeBadge } from "./parts.tsx";
import { Readme } from "./Readme.tsx";

const tabFor = { skill: "skill", mcp: "mcp", bundle: "bundle" } as const;
const plural = { skill: "Skills", mcp: "MCP servers", bundle: "Bundles" } as const;

/**
 * /marketplace/$itemId. The install form is an inline side panel at ≥1240px;
 * narrower screens open it as a sheet (from the right on tablets, from the
 * bottom on phones). `openInstall` opens the sheet on arrival (card "Install").
 */
export function ItemPage({ itemId, openInstall = false }: { itemId: string; openInstall?: boolean }) {
  const query = useMarketplaceItem(itemId);
  // A refetch that 404s keeps the old data; the 404 is the current answer (a registry refresh delisted it).
  const notFound = (query.error as { status?: number } | null)?.status === 404;
  const item = notFound ? undefined : query.data;
  // The catalog's members and the installed bundle's, so the form can show either version without loading again.
  const memberIds = item?.type === "bundle" ? [...new Set([...(item.bundle?.items ?? []), ...(item.installed?.bundle?.items ?? [])])] : [];
  const members = useBundleMembers(memberIds);
  const viaBundle = useMarketplaceItemsById(item?.install?.viaBundle ? [item.install.viaBundle] : [])[0]?.data;
  const bots = useBotList();
  // The server's account of what puts it on bots; for an item missing from the catalog, whether it is still installed at all.
  const grants = useInstallGrants(itemId, notFound || (!!item?.install && item.source !== BOT_SOURCE));
  const desktop = useMediaQuery("(min-width: 900px)");
  const wide = useMediaQuery("(min-width: 1240px)");
  const [sheet, setSheet] = useState(openInstall);

  const crumbs = (
    <nav aria-label="Breadcrumb" className="flex min-h-14 shrink-0 items-center gap-2 shell:h-14 border-b border-line bg-surface px-2 text-[13px] shell:px-6">
      <Link to="/marketplace" search={{}} aria-label="Back to Browse" className="inline-flex size-11 items-center justify-center rounded-control text-subtle hover:bg-sunken shell:hidden">
        <Icon.Back size={18} />
      </Link>
      <Link to="/marketplace" search={{}} className="text-accent hover:underline max-shell:hidden">
        Browse
      </Link>
      {item && (
        <>
          <span aria-hidden="true" className="text-subtle max-shell:hidden">
            /
          </span>
          <Link to="/marketplace" search={{ tab: tabFor[item.type] }} className="text-subtle hover:text-ink hover:underline max-shell:hidden">
            {plural[item.type]}
          </Link>
          <span aria-hidden="true" className="text-subtle max-shell:hidden">
            /
          </span>
          <span aria-current="page" className="truncate">
            {item.name}
          </span>
        </>
      )}
    </nav>
  );

  if (query.isPending) {
    return (
      <main className="flex min-w-0 flex-1 flex-col bg-ground">
        {crumbs}
        <div role="status" aria-label="Loading item" className="flex max-w-[880px] flex-col gap-4 p-4 shell:p-6">
          <div className="flex gap-4">
            <Skeleton className="size-14 rounded-panel" />
            <div className="flex flex-1 flex-col gap-2">
              <Skeleton className="h-7 w-1/3" />
              <Skeleton className="h-4 w-1/2" />
            </div>
          </div>
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-40 w-full rounded-panel" />
        </div>
      </main>
    );
  }
  // Not in the catalog any more, but still installed: bots keep it, so it must stay visible and removable.
  // A failed re-read (the 404 after an uninstall included) must not keep showing old data as current.
  const shown = item ?? (notFound && grants.data && !grants.isError ? delistedDetail(grants.data.install, grants.data.names[itemId] ?? itemId) : undefined);
  if (!shown) {
    // Only the server saying "not installed" (404) establishes that nothing is left; a failed read does not.
    const absent = notFound && (grants.error as { status?: number } | null)?.status === 404;
    return (
      <main className="flex min-w-0 flex-1 flex-col bg-ground">
        {crumbs}
        {notFound && grants.isPending ? (
          <div role="status" aria-label="Loading item" className="p-4 shell:p-6">
            <Skeleton className="h-40 w-full rounded-panel" />
          </div>
        ) : absent ? (
          <EmptyState icon={<Icon.Marketplace />} title="Item not found" action={<Link to="/marketplace" search={{}} className="text-[13px] font-medium text-accent hover:underline">Back to Browse</Link>}>
            It is not in the catalog and not installed. A registry may have removed it.
          </EmptyState>
        ) : notFound ? (
          <ErrorState
            title="Couldn't check this item"
            message={`It is not in the catalog, and whether it is still installed could not be checked. ${errorMessage(grants.error)}`}
            onRetry={() => void grants.refetch()}
          />
        ) : (
          <ErrorState message={errorMessage(query.error)} onRetry={() => void query.refetch()} />
        )}
      </main>
    );
  }

  const reach = shown.install && shown.source !== BOT_SOURCE ? (grants.isError ? null : (grants.data?.reach ?? null)) : (shown.install?.botIds ?? null);
  return <ItemView item={shown} delisted={!item} members={item ? members : NO_MEMBERS} viaBundleName={viaBundle?.name ?? (shown.install?.viaBundle ? grants.data?.names[shown.install.viaBundle] : undefined)} bots={bots} reach={reach} crumbs={crumbs} wide={wide} desktop={desktop} sheet={sheet} setSheet={setSheet} />;
}

/** A delisted item has no catalog entry to list members from. */
const NO_MEMBERS: MemberState = { status: "ready", byId: new Map(), missing: [] };

/** A detail stand-in for an installed item whose catalog entry is gone: the server still has its install record. */
function delistedDetail(install: PublicInstall, name: string): ItemDetail {
  return {
    id: install.itemId,
    type: install.type,
    name,
    publisher: "Unknown",
    description: "This item is installed but no longer in the catalog.",
    version: install.version,
    categories: [],
    icon: { glyph: "circle", color: "var(--idle)" },
    readme: "",
    permissions: [],
    tools: [],
    secrets: [],
    source: "unknown",
    install,
  };
}

interface ItemViewProps {
  item: ItemDetail;
  delisted: boolean;
  members: MemberState;
  viaBundleName: string | undefined;
  bots: ReturnType<typeof useBotList>;
  /** What bots have it through all its grants, as the server reports; null while unknown or not installed. */
  reach: BotList | null;
  crumbs: ReactNode;
  wide: boolean;
  desktop: boolean;
  sheet: boolean;
  setSheet: (open: boolean) => void;
}

function ItemView({ item, delisted, members, viaBundleName, bots, reach, crumbs, wide, desktop, sheet, setSheet }: ItemViewProps) {
  const panel = bots.error ? (
    <ErrorState title="Couldn't load bots" message={errorMessage(bots.error)} onRetry={() => void bots.refetch()} className="py-6" />
  ) : !bots.data ? (
    <div role="status" aria-label="Loading bots" className="flex flex-col gap-3">
      <Skeleton className="h-9 w-full" />
      <Skeleton className="h-11 w-full" />
      <Skeleton className="h-11 w-full" />
    </div>
  ) : (
    <InstallPanel
      key={item.id}
      item={item}
      members={item.type === "bundle" ? members : undefined}
      bots={bots.data.items}
      viaBundleName={viaBundleName}
      delisted={delisted}
      onDone={() => setSheet(false)}
    />
  );
  const panelTitle = item.install ? "Installed" : item.type === "bundle" ? "Install bundle" : "Install on bots";

  return (
    <div className="flex min-w-0 flex-1">
      <main className="flex min-w-0 flex-1 flex-col bg-ground">
        {crumbs}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {delisted ? (
            <div className="flex w-full max-w-[880px] flex-col gap-2 p-4 shell:p-6">
              <h1 className="m-0 font-display text-[26px] font-semibold leading-[1.15]">{item.name}</h1>
              <span className="font-mono text-[13px] text-subtle">{item.id}</span>
              <p className="m-0 max-w-[680px] text-[15px]">
                This {typeLabel[item.type].toLowerCase()} is no longer in the catalog: its registry stopped listing it, or the registry was removed. It is
                still installed, and bots keep using the copy saved at install time until it is uninstalled.
              </p>
            </div>
          ) : (
            <ItemBody item={item} members={members} />
          )}
          {/* Narrow screens: a bar that opens the install sheet. */}
          <div className="sticky bottom-0 flex items-center gap-3 border-t border-line bg-surface px-4 py-3 wide:hidden">
            <div className="min-w-0 flex-1 text-[13px]">
              {reach ? (
                <InstalledLine installedOn={reach} />
              ) : item.install ? (
                <span className="text-subtle">Installed</span>
              ) : (
                <span className="text-subtle">Not installed</span>
              )}
              {versionChange(item) && <span className="block text-[12px] text-accent">{versionChange(item) === "update" ? `v${item.version} available` : `Catalog has v${item.version}`}</span>}
            </div>
            <Button variant={item.install ? "secondary" : "primary"} onClick={() => setSheet(true)}>
              {item.install ? "Manage" : item.type === "bundle" ? "Install bundle" : "Install"}
            </Button>
          </div>
        </div>
      </main>
      {/* One form in the DOM at a time: inline from 1240px, otherwise in the sheet. */}
      {wide ? (
        <aside aria-label="Install" className="flex w-[320px] shrink-0 flex-col gap-4 overflow-y-auto border-l border-line bg-surface p-4">
          <h2 className="m-0 font-display text-[18px] font-semibold">{panelTitle}</h2>
          {panel}
        </aside>
      ) : (
        <Drawer open={sheet} onClose={() => setSheet(false)} title={panelTitle} side={desktop ? "right" : "bottom"}>
          <div className="p-4">{panel}</div>
        </Drawer>
      )}
    </div>
  );
}

function ItemBody({ item, members }: { item: ItemDetail; members: MemberState }) {
  return (
    <div className="flex w-full max-w-[880px] flex-col gap-5 p-4 shell:p-6">
      <header className="flex flex-wrap items-start gap-4">
        <ItemIcon icon={item.icon} size="lg" />
        <div className="flex min-w-[220px] flex-1 flex-col gap-1.5">
          <h1 className="m-0 font-display text-[26px] font-semibold leading-[1.15]">{item.name}</h1>
          <div className="flex flex-wrap items-center gap-2 text-[13px] text-subtle">
            <span>by {item.publisher}</span>
            <TypeBadge type={item.type} size="md" />
            <span className="inline-flex h-[22px] items-center rounded-full border border-line px-2 font-mono text-[12px]">v{item.version}</span>
            {isRemote(item.source) ? (
              <SourceMarker source={item.source} size="md" />
            ) : (
              <span className="inline-flex h-[22px] items-center rounded-full border border-line px-2 text-[12px]">{item.source === BOT_SOURCE ? "Bot-created" : item.source === CHAT_SOURCE ? "Added from a chat" : "Built-in"}</span>
            )}
          </div>
        </div>
      </header>
      <p className="m-0 max-w-[680px] text-[15px]">{item.description}</p>
      {isRemote(item.source) && (
        <p className="m-0 flex max-w-[680px] items-start gap-2 rounded-panel border border-line bg-surface px-3 py-2.5 text-[13px]">
          <Icon.Alert size={16} className="mt-px shrink-0 text-subtle" />
          <span>
            This item comes from the third-party registry <span className="font-mono">{item.source}</span>, not from Botyard. Read what it can do before
            installing it.
          </span>
        </p>
      )}

      {item.custom && <ChatOrigin item={item} custom={item.custom} />}

      {item.readme.trim() && (
        <Section title="About">
          <Readme markdown={item.readme} />
        </Section>
      )}

      <Section title={`What it adds${item.tools.length ? ` · ${item.tools.length} ${item.tools.length === 1 ? "tool" : "tools"}` : ""}`}>
        {item.tools.length ? (
          <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
            {item.tools.map((t) => (
              <li key={t} className="inline-flex h-7 items-center rounded-control border border-line bg-sunken px-2 font-mono text-[12.5px]">
                {t}
              </li>
            ))}
          </ul>
        ) : (
          <p className="m-0 text-[13px] text-subtle">
            {item.type === "skill"
              ? "No new tools. The bot loads these instructions when a task calls for them."
              : item.type === "bundle"
                ? "The tools of the items below."
                : "The server lists its tools when a bot connects."}
          </p>
        )}
      </Section>

      <Section title="What it can do">
        {item.permissions.length ? (
          <ul className="m-0 flex list-none flex-col gap-2.5 p-0 text-[13px]">
            {item.permissions.map((p, i) => (
              <li key={i} className="flex gap-2.5">
                <Icon.Shield size={16} className="mt-px shrink-0 text-subtle" />
                <span>{p}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="m-0 text-[13px] text-subtle">The publisher did not list any permissions.</p>
        )}
      </Section>

      {item.type === "skill" && item.skill && <SkillFiles files={item.skill.files} />}
      {item.type === "mcp" && item.mcp && <McpDetails spec={item.mcp} item={item} />}
      {item.type === "bundle" && (
        <Section title={`Includes · ${item.bundle?.items.length ?? 0}`}>
          {members.status === "error" ? (
            <ErrorState title="Couldn't load the bundle's items" message={errorMessage(members.error)} onRetry={members.retry} className="py-4" />
          ) : members.status === "pending" ? (
            <Skeleton className="h-20 w-full rounded-panel" />
          ) : (
            <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(min(240px,100%),1fr))] gap-3 p-0">
              {(item.bundle?.items ?? []).filter((id) => members.missing.includes(id)).map((id) => (
                <li key={id} className="flex h-full flex-col gap-0.5 rounded-panel border border-line bg-surface p-3 text-[13px]">
                  <span className="truncate font-mono">{id}</span>
                  <span className="text-[12px] text-danger">No longer in the catalog</span>
                </li>
              ))}
              {(item.bundle?.items ?? []).flatMap((id) => members.byId.get(id) ?? []).map((m) => (
                <li key={m.id}>
                  <Link
                    to="/marketplace/$itemId"
                    params={{ itemId: m.id }}
                    className="flex h-full items-start gap-3 rounded-panel border border-line bg-surface p-3 text-ink hover:bg-sunken"
                  >
                    <ItemIcon icon={m.icon} />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="truncate font-semibold">{m.name}</span>
                      <span className="text-[12px] text-subtle">{typeLabel[m.type]}</span>
                      {/* Its page says which bots have it and through what. */}
                      {m.install && <span className="text-[12px] font-medium text-ready">Installed</span>}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}
    </div>
  );
}

function Section({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  return (
    <Card className={cn("flex flex-col gap-3 p-5", className)}>
      <SectionLabel>{title}</SectionLabel>
      {children}
    </Card>
  );
}

function SkillFiles({ files }: { files: { path: string; content: string }[] }) {
  const ordered = [...files].sort((a, b) => (a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path.localeCompare(b.path)));
  const [selected, setSelected] = useState(ordered[0]?.path ?? "");
  const file = ordered.find((f) => f.path === selected) ?? ordered[0];
  return (
    <Section title={`Files · ${files.length}`}>
      <div className="flex flex-col overflow-hidden rounded-control border border-line md:flex-row">
        <ul aria-label="Skill files" className="m-0 flex shrink-0 list-none flex-row overflow-x-auto border-b border-line bg-surface p-1 md:w-[200px] md:flex-col md:border-b-0 md:border-r">
          {ordered.map((f) => (
            <li key={f.path}>
              <button
                type="button"
                aria-pressed={f.path === file?.path}
                onClick={() => setSelected(f.path)}
                className={cn(
                  "flex h-9 w-full items-center gap-2 whitespace-nowrap rounded-[6px] px-2 text-left font-mono text-[12.5px] touch-target",
                  f.path === file?.path ? "bg-sunken text-ink" : "text-subtle hover:text-ink",
                )}
              >
                <Icon.File size={14} className="shrink-0" />
                <span className="truncate">{f.path}</span>
              </button>
            </li>
          ))}
        </ul>
        {file && (
          <CodeBlock label={file.path} className="max-h-[420px] min-w-0 flex-1 overflow-y-auto">
            {file.content}
          </CodeBlock>
        )}
      </div>
    </Section>
  );
}

function McpDetails({ spec, item }: { spec: McpSpec; item: ItemDetail }) {
  const rows: [string, ReactNode][] =
    spec.transport === "http"
      ? [
          ["Transport", "HTTP (remote server)"],
          ["Runs on", "The publisher's server. Botyard connects to it over HTTPS."],
          ["URL", <span className="break-all font-mono text-[12.5px]">{spec.url}</span>],
        ]
      : [
          ["Transport", "stdio (local process)"],
          ["Runs on", spec.runsOn === "host" ? "The Botyard server host" : "The bot's computer (runs when the computer is enabled for a turn)"],
        ];
  const templates = spec.transport === "http" ? Object.entries(spec.headers) : Object.entries(spec.env);
  return (
    <Section title="How it runs">
      <dl className="m-0 grid grid-cols-1 gap-x-4 gap-y-1 text-[13px] md:grid-cols-[140px_1fr] md:gap-y-2.5">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-subtle max-md:mt-1.5">{k}</dt>
            <dd className="m-0 min-w-0">{v}</dd>
          </div>
        ))}
      </dl>
      {spec.transport === "stdio" && (
        <div className="flex flex-col gap-1.5">
          <span className="text-[12px] font-medium text-subtle">Command</span>
          <CodeBlock label="Launch command" className="rounded-control">
            {[spec.command, ...spec.args.map(shellQuote)].join(" ")}
          </CodeBlock>
        </div>
      )}
      {templates.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-[12px] font-medium text-subtle">{spec.transport === "http" ? "Headers" : "Environment"}</span>
          <CodeBlock className="rounded-control">{templates.map(([k, v]) => `${k}${spec.transport === "http" ? ": " : "="}${v}`).join("\n")}</CodeBlock>
          <span className="text-[12px] text-subtle">
            <span className="font-mono">{"${NAME}"}</span> is filled in from the install's secrets.
          </span>
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        <span className="text-[12px] font-medium text-subtle">Secrets it needs</span>
        {item.secrets.length === 0 ? (
          <p className="m-0 text-[13px] text-subtle">None.</p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-2 p-0 text-[13px]">
            {item.secrets.map((s) => (
              <li key={s.name} className="flex flex-col">
                <span>
                  <span className="font-medium">{s.label}</span> <span className="font-mono text-[12px] text-subtle">{s.name}</span>{" "}
                  <span className={cn("text-[12px]", s.required ? "text-danger" : "text-subtle")}>· {s.required ? "required" : "optional"}</span>
                  {item.install?.secretNames.includes(s.name) && <span className="text-[12px] text-ready"> · saved</span>}
                </span>
                {s.description && <span className="text-[12px] text-subtle">{s.description}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  );
}

function shellQuote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}
