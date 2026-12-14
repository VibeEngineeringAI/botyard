/** Tool call blocks: computer command, shared file, bot hand-off, skill load, MCP and generic tools. */
import { useContext } from "react";
import { Link } from "@tanstack/react-router";
import type { Bot } from "@botyard/core";
import { bytes, shortDuration } from "../../lib/format.ts";
import { cn } from "../../lib/cn.ts";
import { BotAvatar, Button, Icon, Skeleton, Spinner } from "../../ui/index.ts";
import { lazyPage } from "../../app/routeLoading.ts";
import { ChoiceCard, SetupLine } from "./choices.tsx";
import { ComputerImage } from "./ComputerImage.tsx";
import { LazyPart } from "./LazyPart.tsx";
import { redactForDisplay } from "./redact.ts";
import { IntegrationResult, LookupBlock, WebhookAddress } from "./integrations.tsx";
import { LibraryToolBlock } from "./libraryTools.tsx";
import { parseSharedFile, SharedFile } from "./SharedFile.tsx";
import { TakeoverActionContext, TakeoverCard } from "./TakeoverCard.tsx";
import { stripBidiOptional } from "../browser/originDisplay.ts";
import { StatusBadge, ToolBlock, verb } from "./toolBlock.tsx";
import { num, splitMcpName, str, toolStatus, type ToolView } from "./tools.ts";

// Pages a bot shows are rare, and their frame brings the sanitizer (DOMPurify) with it: loaded on first use.
const HtmlFrame = lazyPage(() => import("./htmlFrame/HtmlFrame.tsx"), "HtmlFrame");

export interface ToolContext {
  conversationId?: string;
  /** The bot that made the call. */
  bot?: Bot;
  /** Display name of that bot's computer, e.g. `atlas-01`. */
  computerName?: string;
  bots: ReadonlyMap<string, Bot>;
  /** Why no one can answer an approval in this chat (it is read-only), if so. */
  approvalsBlocked?: string;
}

export function ToolCall({ view, ctx }: { view: ToolView; ctx: ToolContext }) {
  switch (view.kind) {
    case "command":
      return <CommandBlock view={view} ctx={ctx} />;
    case "file":
      return <FileBlock view={view} ctx={ctx} />;
    case "message-bot":
      return <HandoffLine view={view} ctx={ctx} />;
    case "creation":
      return <CreationResult view={view} />;
    case "integration":
      return <IntegrationResult view={view} botName={ctx.bot?.name} fallback={<GenericBlock view={view} />} />;
    case "lookup":
      return <LookupBlock view={view} botName={ctx.bot?.name} />;
    case "library":
      return <LibraryToolBlock view={view} fallback={<GenericBlock view={view} />} />;
    case "memory":
      return <MemoryToolBlock view={view} ctx={ctx} />;
    case "skill":
      return <SkillLine view={view} />;
    case "choices":
      return <ChoiceCard view={view} />;
    case "setup":
      return <SetupLine view={view} />;
    case "image": {
      const output = view.output as { imageId?: unknown; alt?: unknown; width?: unknown; height?: unknown } | null;
      if (toolStatus(view) !== "done" || !ctx.conversationId || typeof output?.imageId !== "string"
        || !/^img_[0-9a-hjkmnp-tv-z]{26}$/.test(output.imageId)) return <GenericBlock view={view} />;
      return <ComputerImage key={`${ctx.conversationId}/${output.imageId}`} conversationId={ctx.conversationId}
        imageId={output.imageId} alt={str(output.alt) ?? "Computer image"} width={num(output.width)} height={num(output.height)} />;
    }
    case "shared-file": {
      if (toolStatus(view) !== "done") return <ShareBlock view={view} ctx={ctx} />;
      const file = ctx.conversationId ? parseSharedFile(view.output) : null;
      if (!file) return <GenericBlock view={view} />;
      return <SharedFile key={`${ctx.conversationId}/${file.fileId}`} conversationId={ctx.conversationId!} file={file} />;
    }
    case "html":
      return (
        // The frame's own starting height, so the chat does not jump when it arrives.
        <LazyPart what="This page" fallback={<Skeleton className="h-[120px] w-full" />}>
          <HtmlFrame view={view} />
        </LazyPart>
      );
    case "takeover":
      return <TakeoverCard view={view} botName={ctx.bot?.name} botId={ctx.bot?.id} />;
    case "browser":
      return <BrowserToolBlock view={view} ctx={ctx} />;
    default:
      return <GenericBlock view={view} />;
  }
}

function MemoryToolBlock({ view, ctx }: { view: ToolView; ctx: ToolContext }) {
  const status = toolStatus(view);
  const out = (view.output && typeof view.output === "object" ? view.output : {}) as Record<string, unknown>;
  const scope = str(view.input.scope);
  const scopeParam = scope === "user" || scope === "bot" || scope === "workspace" ? scope : undefined;
  const entry = out.entry && typeof out.entry === "object" ? (out.entry as Record<string, unknown>) : undefined;
  const titleText = str(entry?.title) ?? str(view.input.title);
  const query = str(view.input.query);
  const items = Array.isArray(out.items) ? out.items : undefined;

  let heading: string;
  if (view.name === "memory_write") {
    const action = verb(status, {
      running: "Saving memory",
      done: out.action === "updated" ? "Updated memory" : "Saved memory",
      denied: "Didn't save memory",
      waiting: "Wants to save memory",
      error: "Couldn't save memory",
    });
    heading = `${action}${scope ? ` (${scope})` : ""}${titleText ? `: ${titleText}` : ""}`;
  } else if (view.name === "memory_delete") {
    const action = verb(status, {
      running: "Deleting memory",
      done: "Deleted memory",
      denied: "Didn't delete memory",
      waiting: "Wants to delete memory",
      error: "Couldn't delete memory",
    });
    heading = `${action}${scope ? ` (${scope})` : ""}`;
  } else if (view.name === "memory_search") {
    heading = `${verb(status, { running: "Searching memory", done: "Searched memory", denied: "Didn't search memory", waiting: "Wants to search memory", error: "Couldn't search memory" })}${query ? `: "${query}"` : ""}`;
  } else {
    heading = `${verb(status, { running: "Reading memory", done: "Checked memory", denied: "Didn't read memory", waiting: "Wants to read memory", error: "Couldn't read memory" })}${scope ? ` (${scope})` : ""}`;
  }

  const content = str(entry?.content) ?? str(view.input.content);
  const detail = view.errorText ?? (items ? `${items.length} ${items.length === 1 ? "entry" : "entries"} found.` : content);

  return (
    <ToolBlock
      label={`Memory tool: ${view.name}`}
      icon={<Icon.Brain size={16} />}
      title={heading}
      status={status === "done" ? null : <StatusBadge status={status} />}
      defaultOpen={status === "error"}
    >
      <div className="flex flex-col gap-2 bg-sunken p-3 text-[12.5px]">
        {detail && <p className={cn("m-0 whitespace-pre-wrap break-words", status === "error" ? "text-danger" : "text-ink")}>{detail}</p>}
        <Link
          to="/memory"
          search={{
            ...(scopeParam ? { scope: scopeParam } : {}),
            ...(scopeParam === "bot" && ctx.bot ? { botId: ctx.bot.id } : {}),
          }}
          className="self-start text-[12px] font-medium text-accent hover:underline"
        >
          Open Memory browser
        </Link>
      </div>
    </ToolBlock>
  );
}

function BrowserToolBlock({ view, ctx }: { view: ToolView; ctx: ToolContext }) {
  const { openBrowserScreen } = useContext(TakeoverActionContext);
  const status = toolStatus(view);
  const out = (view.output && typeof view.output === "object" ? view.output : {}) as Record<string, unknown>;
  const shot = out.shot && typeof out.shot === "object" ? (out.shot as { id?: unknown; w?: unknown; h?: unknown }) : undefined;
  const shotId = typeof shot?.id === "string" && /^img_[0-9a-hjkmnp-tv-z]{26}$/.test(shot.id) ? shot.id : undefined;
  const url = stripBidiOptional(str(out.url) ?? str(view.input.url));
  const title = stripBidiOptional(str(out.title));
  const text = str(out.text) ?? str(out.message) ?? str(out.preview);
  const action = view.name.replace(/^browser_/, "");
  return (
    <ToolBlock
      label={`Browser tool: ${action}`}
      icon={<Icon.Monitor size={16} />}
      title={
        <>
          Browser · <span className="font-mono">{action}</span>
          {url && (
            <>
              {" "}
              <bdi dir="ltr" className="break-all font-mono text-subtle">{url.length > 60 ? `${url.slice(0, 60)}…` : url}</bdi>
            </>
          )}
        </>
      }
      status={<StatusBadge status={status} />}
      defaultOpen={status === "error" || Boolean(shotId)}
    >
      <div className="flex flex-col gap-2 bg-sunken p-3">
        {title && <div className="break-words text-[12px] font-medium text-ink"><bdi>{title}</bdi></div>}
        {shotId && ctx.conversationId && (
          <ComputerImage
            key={`${ctx.conversationId}/${shotId}`}
            conversationId={ctx.conversationId}
            imageId={shotId}
            alt={title ? `Browser screenshot: ${title}` : "Browser screenshot"}
            width={num(shot?.w)}
            height={num(shot?.h)}
          />
        )}
        {(view.errorText || text) && (
          <pre className={cn("m-0 max-h-[240px] overflow-auto whitespace-pre-wrap break-words font-mono text-[12px] leading-[1.5]", status === "error" ? "text-danger" : "text-ink")}>
            {view.errorText ?? text}
          </pre>
        )}
        {openBrowserScreen && ctx.bot?.computer.enabled && !ctx.bot.archived && (
          <div>
            <Button size="sm" variant="secondary" onClick={() => openBrowserScreen(ctx.bot?.id)}>
              View live screen
            </Button>
          </div>
        )}
      </div>
    </ToolBlock>
  );
}

interface ExecLike {
  stdout?: string;
  stderr?: string;
  output?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  durationMs?: number;
  truncated?: boolean;
}

function CommandBlock({ view, ctx }: { view: ToolView; ctx: ToolContext }) {
  const status = toolStatus(view);
  const command = str(view.input.command) ?? str(view.input.cmd) ?? str(view.input.script) ?? "";
  const out: ExecLike =
    typeof view.output === "string" ? { stdout: view.output } : view.output && typeof view.output === "object" ? (view.output as ExecLike) : {};
  const exitCode = out.exitCode;
  const duration = num(out.durationMs);
  const where = ctx.computerName ? (
    <>
      {" "}
      on <span className="font-mono">{ctx.computerName}</span>
    </>
  ) : null;
  const body = [command && `$ ${command}`, out.stdout ?? out.output, out.stderr, out.truncated ? "[output truncated]" : undefined, out.timedOut ? "[timed out]" : undefined, view.errorText]
    .filter((s): s is string => !!s)
    .map((s) => s.replace(/\n+$/, ""))
    .join("\n");
  const lines = body.split("\n").length;
  return (
    <ToolBlock
      label={`Tool call: run command${ctx.computerName ? ` on ${ctx.computerName}` : ""}`}
      icon={<Icon.Terminal size={16} />}
      title={
        <>
          {verb(status, { running: "Running command", done: "Ran command", denied: "Didn't run command", waiting: "Wants to run command" })}
          {where}
        </>
      }
      status={<StatusBadge status={status} exitCode={exitCode} />}
      meta={duration !== undefined ? shortDuration(duration) : undefined}
      defaultOpen={status === "error" || (lines <= 14 && status !== "running")}
    >
      {body ? (
        <pre className="m-0 max-h-[360px] overflow-auto whitespace-pre-wrap break-words bg-sunken px-3.5 py-3 font-mono text-[12.5px] leading-[1.6] text-ink">
          {body}
        </pre>
      ) : undefined}
    </ToolBlock>
  );
}

/** computer_read_file / computer_write_file */
function FileBlock({ view, ctx }: { view: ToolView; ctx: ToolContext }) {
  const status = toolStatus(view);
  const writing = /write/.test(view.name);
  const out = (view.output && typeof view.output === "object" ? view.output : {}) as Record<string, unknown>;
  const path = str(view.input.path) ?? str(out.path) ?? "file";
  const content = writing ? str(view.input.content) : str(out.content);
  const size = num(out.bytes);
  const body = status === "error" ? view.errorText : content && (out.truncated ? `${content}\n[truncated]` : content);
  const action = writing
    ? verb(status, { running: "Writing", done: "Wrote", denied: "Didn't write", waiting: "Wants to write", error: "Couldn't write" })
    : verb(status, { running: "Reading", done: "Read", denied: "Didn't read", waiting: "Wants to read", error: "Couldn't read" });
  return (
    <ToolBlock
      label={`Tool call: ${writing ? "write" : "read"} file${ctx.computerName ? ` on ${ctx.computerName}` : ""}`}
      icon={<Icon.Terminal size={16} />}
      title={
        <>
          {action} <span className="font-mono">{path}</span>
          {ctx.computerName && (
            <>
              {" "}
              on <span className="font-mono">{ctx.computerName}</span>
            </>
          )}
        </>
      }
      status={status === "done" ? null : <StatusBadge status={status} />}
      meta={size !== undefined ? bytes(size) : undefined}
      defaultOpen={status === "error"}
    >
      {body ? (
        <pre className={cn("m-0 max-h-[360px] overflow-auto whitespace-pre-wrap break-words bg-sunken px-3.5 py-3 font-mono text-[12.5px] leading-[1.6]", status === "error" ? "text-danger" : "text-ink")}>
          {body}
        </pre>
      ) : undefined}
    </ToolBlock>
  );
}

/** computer_share_file until it has finished: copying a large file off the computer can take a minute or more. */
function ShareBlock({ view, ctx }: { view: ToolView; ctx: ToolContext }) {
  const status = toolStatus(view);
  const name = str(view.input.name) ?? str(str(view.input.path)?.split(/[\\/]/).pop()) ?? "file";
  return (
    <ToolBlock
      label={`Tool call: share file${ctx.computerName ? ` from ${ctx.computerName}` : ""}`}
      icon={<Icon.File size={16} />}
      title={
        <>
          {verb(status, { running: "Copying", done: "Shared", denied: "Didn't share", waiting: "Wants to share", error: "Couldn't share" })}{" "}
          <span className="font-mono">{name}</span>
          {status === "running" && ` from ${ctx.bot ? `${ctx.bot.name}'s` : "the bot's"} computer…`}
        </>
      }
      status={<StatusBadge status={status} />}
      defaultOpen={status === "error"}
    >
      {status === "error" && view.errorText ? (
        <pre className="m-0 max-h-[360px] overflow-auto whitespace-pre-wrap break-words bg-sunken px-3.5 py-3 font-mono text-[12.5px] leading-[1.6] text-danger">
          {view.errorText}
        </pre>
      ) : undefined}
    </ToolBlock>
  );
}

function HandoffLine({ view, ctx }: { view: ToolView; ctx: ToolContext }) {
  const status = toolStatus(view);
  const out = (view.output && typeof view.output === "object" ? view.output : {}) as Record<string, unknown>;
  const targetRef = str(out.botId) ?? str(view.input.bot) ?? str(view.input.botId) ?? str(view.input.to) ?? str(view.input.name);
  const target =
    (targetRef && ctx.bots.get(targetRef)) ||
    [...ctx.bots.values()].find((b) => targetRef && b.name.toLowerCase() === targetRef.toLowerCase());
  const summary = str(view.input.summary) ?? str(view.input.message) ?? str(view.input.text) ?? str(view.input.prompt);
  const convId = str(out.conversationId);
  const from = ctx.bot?.name ?? "Bot";
  const to = target?.name ?? str(out.botName) ?? targetRef ?? "another bot";
  const content = (
    <>
      {target ? <BotAvatar color={target.color} glyph={target.glyph} size="xs" /> : <Icon.Handoff size={14} />}
      <span className="min-w-0 truncate">
        <strong className="font-semibold text-ink">
          {from} → {to}
        </strong>
        {" · direct message"}
        {summary && <> · {summary.length > 90 ? `${summary.slice(0, 90)}…` : summary}</>}
      </span>
      {status === "running" && <Spinner size={12} className="text-busy" />}
      {status === "error" && <span className="text-danger">· {view.errorText ?? "failed"}</span>}
      {status === "denied" && <span>denied</span>}
    </>
  );
  const cls =
    "inline-flex min-h-[30px] max-w-full items-center gap-2 self-start rounded-control border border-line bg-surface px-2.5 py-1 text-[12px] text-subtle";
  return convId ? (
    <Link
      to="/chats/$conversationId"
      params={{ conversationId: convId }}
      aria-label={`Hand-off: ${from} to ${to}. Open the conversation.`}
      className={cn(cls, "hover:bg-sunken hover:no-underline")}
    >
      {content}
    </Link>
  ) : (
    <div role="note" aria-label={`Hand-off: ${from} to ${to}`} className={cls}>
      {content}
    </div>
  );
}

function CreationResult({ view }: { view: ToolView }) {
  const result = view.output as { id?: string; name?: string; created?: boolean; url?: unknown } | undefined;
  if (toolStatus(view) !== "done" || !result?.id) return <GenericBlock view={view} />;
  const { id, name } = result;
  const label = name ?? str(view.input.name) ?? id;
  const kind = view.name.slice("create_".length);
  return (
    <div role="note" className="text-[13px] text-subtle">
      {result.created ? "Created" : "Already saved"} {kind} · {" "}
      {kind === "skill" ? <Link to="/marketplace/$itemId" params={{ itemId: id }} search={{}}>{label}</Link> :
        kind === "routine" ? <Link to="/routines/$routineId" params={{ routineId: id }}>{label}</Link> :
        <Link to="/webhooks/$endpointId" params={{ endpointId: id }}>{label}</Link>}
      {kind === "webhook" && result.created && <span> · Open the endpoint and choose Rotate secret to connect a sender.</span>}
      {kind === "webhook" && str(result.url) && <WebhookAddress url={result.url as string} />}
    </div>
  );
}

function SkillLine({ view }: { view: ToolView }) {
  const status = toolStatus(view);
  const name = str(view.input.name) ?? str(view.input.skill) ?? str(view.input.id) ?? view.name;
  const path = str(view.input.path);
  return (
    <div role="note" className="flex items-center gap-2 text-[13px] text-subtle">
      <Icon.Skill size={15} />
      <span>
        {path
          ? verb(status, { running: "Reading ", done: "Read ", denied: "Didn't read ", waiting: "Wants to read ", error: "Couldn't read " })
          : verb(status, { running: "Loading skill ", done: "Loaded skill ", denied: "Didn't load skill ", waiting: "Wants to load skill ", error: "Couldn't load skill " })}
        {path && (
          <>
            <span className="font-mono text-ink">{path}</span> from{" "}
          </>
        )}
        <strong className="font-semibold text-ink">{name}</strong>
      </span>
      {status === "running" && <Spinner size={12} className="text-busy" />}
      {status === "error" && view.errorText && <span className="text-danger">· {view.errorText}</span>}
      {status === "denied" && <span>· denied</span>}
    </div>
  );
}

function json(v: unknown): string {
  if (v === undefined) return "";
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

function GenericBlock({ view }: { view: ToolView }) {
  const status = toolStatus(view);
  const isMcp = view.kind === "mcp";
  const { server, tool } = isMcp ? splitMcpName(view.name) : { server: undefined, tool: view.name };
  // Masked the same way as the approval card, so a finished or reloaded call never shows what its approval hid.
  const input = Object.keys(view.input).length ? json(redactForDisplay(view.input)) : "";
  const output = status === "error" ? (view.errorText ?? "") : json(redactForDisplay(view.output));
  return (
    <ToolBlock
      label={`Tool call: ${view.title ?? tool}`}
      icon={isMcp ? <Icon.Plug size={16} /> : <Icon.Tool size={16} />}
      title={
        <>
          {verb(status, { running: "Using ", done: "Used ", denied: "Didn't use ", waiting: "Wants to use ", error: "Tried to use " })}
          <span className="font-mono">{view.title ?? tool}</span>
          {server && <span className="text-subtle"> · {server}</span>}
        </>
      }
      status={<StatusBadge status={status} />}
      defaultOpen={status === "error"}
    >
      {input || output ? (
        <div className="flex flex-col">
          {input && (
            <div>
              <p className="m-0 px-3.5 pt-2.5 label-caps">Input</p>
              <pre className="m-0 max-h-[240px] overflow-auto whitespace-pre-wrap break-words bg-sunken px-3.5 py-2.5 font-mono text-[12.5px] leading-[1.6]">{input}</pre>
            </div>
          )}
          {output && (
            <div>
              <p className="m-0 px-3.5 pt-2.5 label-caps">{status === "error" ? "Error" : "Output"}</p>
              <pre
                className={cn(
                  "m-0 max-h-[240px] overflow-auto whitespace-pre-wrap break-words bg-sunken px-3.5 py-2.5 font-mono text-[12.5px] leading-[1.6]",
                  status === "error" && "text-danger",
                )}
              >
                {output}
              </pre>
            </div>
          )}
        </div>
      ) : undefined}
    </ToolBlock>
  );
}
