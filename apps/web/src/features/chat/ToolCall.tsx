/** Tool call blocks: computer command, shared file, bot hand-off, skill load, MCP and generic tools. */
import { Link } from "@tanstack/react-router";
import { useId, type ReactNode } from "react";
import type { Bot } from "@botyard/core";
import { bytes, shortDuration } from "../../lib/format.ts";
import { cn } from "../../lib/cn.ts";
import { BotAvatar, Button, Icon, Pill, Spinner } from "../../ui/index.ts";
import { useDetailOpen } from "./detailState.ts";
import { ChoiceCard, SetupLine } from "./choices.tsx";
import { ComputerImage } from "./ComputerImage.tsx";
import { HtmlFrame } from "./htmlFrame/HtmlFrame.tsx";
import { redactForDisplay } from "./redact.ts";
import { parseSharedFile, SharedFile } from "./SharedFile.tsx";
import { num, splitMcpName, str, toolStatus, type ToolStatus, type ToolView } from "./tools.ts";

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
      return <HtmlFrame view={view} />;
    default:
      return <GenericBlock view={view} />;
  }
}

/**
 * The verb for a call's title. Only a call that ran says it was used: a denied one says it did not happen, and one
 * still waiting for approval says what it wants to do.
 */
function verb(status: ToolStatus, words: { running: string; done: string; denied: string; waiting: string; error?: string }): string {
  if (status === "running") return words.running;
  if (status === "denied") return words.denied;
  if (status === "awaiting-approval") return words.waiting;
  if (status === "error") return words.error ?? words.done;
  return words.done;
}

function StatusBadge({ status, exitCode }: { status: ToolStatus; exitCode?: number | null }) {
  if (status === "running")
    return (
      <Pill tone="busy">
        <Spinner size={11} />
        Running
      </Pill>
    );
  if (status === "error") return <Pill tone="danger" dot>Error</Pill>;
  if (status === "denied") return <Pill tone="idle" dot="hollow">Denied</Pill>;
  if (status === "awaiting-approval") return <Pill tone="accent">Needs approval</Pill>;
  if (exitCode === 0) return null;
  if (exitCode !== undefined && exitCode !== null)
    return (
      <Pill tone="danger" dot mono={false}>
        exit {exitCode}
      </Pill>
    );
  return <Pill tone="ready" dot>Done</Pill>;
}

/** Collapsible tool block shell shared by command / MCP / generic tools. */
function ToolBlock({
  label,
  icon,
  title,
  status,
  meta,
  defaultOpen,
  children,
}: {
  label: string;
  icon: ReactNode;
  title: ReactNode;
  status: ReactNode;
  meta?: ReactNode;
  defaultOpen: boolean;
  children?: ReactNode;
}) {
  const [open, setOpen] = useDetailOpen(defaultOpen);
  const bodyId = useId();
  return (
    <section aria-label={label} className="overflow-hidden rounded-panel border border-line bg-surface">
      <div className="flex flex-wrap items-center gap-2.5 py-2 pl-3 pr-2">
        <span className="text-subtle">{icon}</span>
        <span className="min-w-0 flex-1 truncate text-[13px]">{title}</span>
        {status}
        {meta && <span className="font-mono text-[12px] text-subtle">{meta}</span>}
        {children && (
          <Button size="sm" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
            {open ? "Collapse" : "Expand"}
          </Button>
        )}
      </div>
      {children && open && (
        <div id={bodyId} className="border-t border-line">
          {children}
        </div>
      )}
    </section>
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
  const result = view.output as { id?: string; name?: string; created?: boolean } | undefined;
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
