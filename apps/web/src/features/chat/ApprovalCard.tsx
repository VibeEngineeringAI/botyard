import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ApprovalSource } from "@botyard/core";
import { humanSpan } from "../computers/model.ts";
import { useNow } from "../computers/time.ts";
import { Button, Icon, Pill } from "../../ui/index.ts";
import { SendToIcon } from "../../ui/libraryIcons.tsx";
import { InstallRequest, McpServerRequest, shownInBody } from "./integrations.tsx";
import { LibrarySendRequest, libraryShownInBody } from "./libraryTools.tsx";
import { isProtected, redactForDisplay } from "./redact.ts";
import { isAlreadyAnswered, splitMcpName, str, type ToolView } from "./tools.ts";

export interface ApprovalCardProps {
  view: ToolView;
  botName: string;
  computerName?: string;
  /** Origin of a background run (routine or webhook) when this card pauses an unattended run. */
  source?: ApprovalSource;
  /** Epoch ms when the pending approval expires, if bounded. */
  expiresAt?: number;
  /**
   * Sends the answer. Rejects with an error the card shows inline; an `ApiError` with code `already_answered` means
   * someone answered first, and the card waits for the recorded decision instead of showing a failure.
   */
  onRespond: (approved: boolean) => Promise<void>;
  /** Set when no answer can be sent (its bot is archived): shown instead of the buttons. */
  blockedReason?: string;
}

const bodyKeys = ["body", "text", "message", "content", "prompt"];

const inlineLimit = 120;

type Field =
  | { key: string; kind: "protected" }
  | { key: string; kind: "inline"; text: string }
  | { key: string; kind: "long"; preview: string; full: string; summary: string };

function toField(key: string, v: unknown): Field {
  if (isProtected(key, v)) return { key, kind: "protected" };
  if (v === null || v === undefined) return { key, kind: "inline", text: "None" };
  if (typeof v === "number" || typeof v === "boolean") return { key, kind: "inline", text: String(v) };
  if (typeof v === "string") {
    if (v === "") return { key, kind: "inline", text: "(empty)" };
    if (v.length <= inlineLimit && !v.includes("\n")) return { key, kind: "inline", text: v };
    const firstLine = v.split("\n", 1)[0]!;
    return { key, kind: "long", preview: `${firstLine.slice(0, inlineLimit)}…`, full: v, summary: `Show all ${v.length.toLocaleString("en-US")} characters` };
  }
  if (Array.isArray(v) && v.every((x) => typeof x === "number" || (typeof x === "string" && x !== "" && !x.includes("\n")))) {
    const joined = v.join(", ");
    if (joined.length <= inlineLimit) return { key, kind: "inline", text: v.length ? joined : "(none)" };
  }
  const n = Array.isArray(v) ? v.length : Object.keys(v as object).length;
  if (n === 0) return { key, kind: "inline", text: "(none)" };
  const masked = redactForDisplay(v);
  const full = JSON.stringify(masked, null, 2);
  const count = `${n} ${Array.isArray(v) ? (n === 1 ? "item" : "items") : n === 1 ? "field" : "fields"}`;
  const flat = JSON.stringify(masked);
  return { key, kind: "long", preview: flat.length > inlineLimit ? `${flat.slice(0, inlineLimit)}…` : flat, full, summary: `Show all ${count}` };
}

/** A collapsed value; the full text is mounted only while open, so a closed one holds no focus stop. */
function LongValue({ field }: { field: Extract<Field, { kind: "long" }> }) {
  const [open, setOpen] = useState(false);
  const label = field.key.replace(/[_-]/g, " ");
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer rounded-control outline-offset-2 focus-visible:outline-2 focus-visible:outline-accent">
        {!open && <span>{field.preview} </span>}
        <span className="text-accent">{open ? `Hide full ${label}` : field.summary}</span>
      </summary>
      {open && (
        <pre
          tabIndex={0}
          role="region"
          aria-label={`Full value of ${label}`}
          className="m-0 mt-1 max-h-[40dvh] overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-control bg-sunken px-3 py-2 font-mono text-[12.5px]"
        >
          {field.full}
        </pre>
      )}
    </details>
  );
}

/**
 * Mail operations named by exactly what they do. Anything else on a mail server (search, read, label, delete…)
 * is described by its own tool name, so a search is never presented as sending.
 */
const mailActions: Record<string, string> = {
  send: "send an email",
  send_email: "send an email",
  send_mail: "send an email",
  send_message: "send an email",
  reply: "reply to an email",
  reply_to_message: "reply to an email",
  forward: "forward an email",
  forward_message: "forward an email",
  create_draft: "save an email draft",
  draft_message: "save an email draft",
};

function describe(view: ToolView, botName: string, computerName?: string): { icon: ReactNode; title: string } {
  if (view.kind === "image") return { icon: <Icon.File size={18} />, title: `${botName} wants to show an image in this chat` };
  if (view.kind === "shared-file") return { icon: <Icon.File size={18} />, title: `${botName} wants to share a file from ${computerName ?? "its computer"} in this chat` };
  if (view.name === "create_skill") return { icon: <Icon.Skill size={18} />, title: `${botName} wants to publish a skill everyone in this workspace can read` };
  if (view.name === "create_routine") {
    const action = view.input.cron ? "start a scheduled routine" : "create a manual routine";
    return { icon: <Icon.Routines size={18} />, title: `${botName} wants to ${action}` };
  }
  if (view.name === "register_mcp_server") return { icon: <Icon.Plug size={18} />, title: `${botName} wants to connect a tool server` };
  if (view.name === "install_marketplace_item") return { icon: <Icon.Marketplace size={18} />, title: `${botName} wants to install ${str(view.input.item) ?? "a Marketplace item"} on itself` };
  if (view.name === "library_send") {
    const file = str(view.input.name) ?? str(view.input.file) ?? "a file";
    const dest = str(view.input.destination) ?? "a destination";
    return { icon: <SendToIcon size={18} />, title: `${botName} wants to send ${file} to ${dest}` };
  }
  if (view.kind === "command") return { icon: <Icon.Terminal size={18} />, title: `${botName} wants to run a command${computerName ? ` on ${computerName}` : ""}` };
  if (view.kind === "message-bot") return { icon: <Icon.Handoff size={18} />, title: `${botName} wants to message another bot` };
  const { server, tool } = splitMcpName(view.name);
  const mailAction = /mail/i.test(view.name) ? mailActions[tool.toLowerCase()] : undefined;
  if (mailAction) return { icon: <Icon.Mail size={18} />, title: `${botName} wants to ${mailAction}` };
  return { icon: <Icon.Shield size={18} />, title: `${botName} wants to use ${view.title ?? tool}${server ? ` from ${server}` : ""}` };
}

/** A pending tool call the user must approve or deny. */
export function ApprovalCard({ view, botName, computerName, source, expiresAt, onRespond, blockedReason }: ApprovalCardProps) {
  const [pending, setPending] = useState<"approve" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [answeredElsewhere, setAnsweredElsewhere] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);
  // Whether keyboard focus is in this card, kept true when the focused button is removed by a re-render.
  const focusInside = useRef(false);
  const { icon, title } = describe(view, botName, computerName);
  const answered = view.state !== "approval-requested";
  const approved = view.approval?.approved;
  const now = useNow(!answered && expiresAt !== undefined);
  const remaining = !answered && expiresAt !== undefined ? Math.max(0, expiresAt - now) : null;
  const isWebhook = source?.kind === "webhook";
  const unsignedWebhook = source?.kind === "webhook" && source.signatureScheme === "none";

  const command = str(view.input.command);
  // Only the key actually shown as the body leaves the list; every other parameter is listed in full.
  const bodyKey = view.name === "create_skill" ? (str(view.input.instructions) ? "instructions" : undefined) : bodyKeys.find((k) => str(view.input[k]));
  const body = bodyKey ? str(view.input[bodyKey]) : undefined;
  const ownBody = view.kind === "integration" ? shownInBody(view) : view.kind === "library" ? libraryShownInBody(view) : [];
  const fields = Object.entries(view.input)
    .filter(([k]) => k !== bodyKey && !(k === "command" && command) && !ownBody.includes(k))
    .map(([k, v]) => toField(k, v));
  // A scheduled routine with no timezone runs in UTC; say so instead of an empty value.
  if (view.name === "create_routine" && view.input.cron && !str(view.input.timezone)) {
    const at = fields.findIndex((f) => f.key === "timezone");
    const utc: Field = { key: "timezone", kind: "inline", text: "UTC" };
    if (at >= 0) fields[at] = utc;
    else fields.push(utc);
  }
  const { server, tool } = splitMcpName(view.name);

  // Focus goes to the stable anchor around the card (MessageView keeps it while the card becomes the finished tool
  // call), or to the card itself, never to the page body.
  const keepFocus = () => {
    const section = sectionRef.current;
    if (!section) return;
    (section.closest<HTMLElement>("[data-approval-anchor]") ?? section).focus({ preventScroll: true });
  };

  // The decision can arrive from another tab or person while focus is on a button that is about to disappear.
  useLayoutEffect(() => {
    if (!answered || !focusInside.current) return;
    const active = document.activeElement;
    if (!active || active === document.body) keepFocus();
  }, [answered]);

  const respond = async (ok: boolean) => {
    if (pending || answeredElsewhere) return;
    // The pressed button is about to be disabled, which would drop focus to the page.
    if (sectionRef.current?.contains(document.activeElement)) keepFocus();
    setPending(ok ? "approve" : "deny");
    setError(null);
    try {
      await onRespond(ok);
    } catch (e) {
      if (isAlreadyAnswered(e)) setAnsweredElsewhere(true);
      else setError(e instanceof Error ? e.message : "Couldn't send your answer.");
    } finally {
      setPending(null);
    }
  };

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      onFocus={() => (focusInside.current = true)}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget)) return;
        // A blur from the focused button being removed leaves it disconnected; only a real move away counts.
        const left = e.target;
        queueMicrotask(() => {
          if (left.isConnected && !sectionRef.current?.contains(document.activeElement)) focusInside.current = false;
        });
      }}
      aria-label="Approval request"
      className="outline-none focus-visible:outline-2 focus-visible:outline-accent flex flex-col gap-3 rounded-panel border border-line bg-surface p-4 max-shell:p-3.5">
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="text-accent">{icon}</span>
        <strong className="min-w-0 font-semibold [overflow-wrap:anywhere]">{title}</strong>
        <span className="ml-auto" role="status">
          {!answered ? (
            <Pill tone="accent" className="max-shell:hidden">
              Needs approval
            </Pill>
          ) : approved === false ? (
            <Pill tone="idle" dot="hollow">Denied</Pill>
          ) : (
            <Pill tone="ready" dot>Approved</Pill>
          )}
        </span>
      </div>
      {(source || remaining !== null) && (
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-subtle">
          {source && (
            <Pill tone={unsignedWebhook ? "danger" : isWebhook ? "accent" : "neutral"}>
              {source.kind === "routine"
                ? `Routine · ${source.name}`
                : `Webhook · ${source.name}${unsignedWebhook ? " (unsigned)" : ""}`}
            </Pill>
          )}
          {remaining !== null && (
            <span className="font-mono">
              {remaining > 0 ? `Expires in ${humanSpan(remaining)}` : "Expiring…"}
            </span>
          )}
        </div>
      )}
      {isWebhook && !answered && (
        <p
          role="note"
          className={
            unsignedWebhook
              ? "m-0 rounded-control border border-danger/40 bg-danger/10 px-3 py-2 text-[12.5px] text-danger"
              : "m-0 rounded-control border border-line bg-sunken px-3 py-2 text-[12.5px] text-subtle"
          }
        >
          {unsignedWebhook
            ? "Triggered by an unsigned public webhook. Anyone with the URL could have sent this payload — inspect every argument carefully before approving."
            : "Triggered by an external webhook. Treat values below as untrusted external input and inspect them carefully before approving."}
        </p>
      )}
      {view.approval?.requestReason && <p className="m-0 text-[13px] text-subtle">{view.approval.requestReason}</p>}
      {view.name === "register_mcp_server" && <McpServerRequest view={view} botName={botName} />}
      {view.name === "library_send" && <LibrarySendRequest view={view} />}
      {(fields.length > 0 || view.kind === "mcp" || view.kind === "generic") && (
        <dl aria-label="Parameters" className="m-0 grid grid-cols-[minmax(64px,auto)_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[13px] max-shell:flex max-shell:flex-col max-shell:gap-1.5">
          {fields.map((f) => (
            <div key={f.key} className="contents max-shell:block">
              <dt className="capitalize text-subtle [overflow-wrap:anywhere]">{f.key.replace(/[_-]/g, " ")}</dt>
              <dd className="m-0 min-w-0 [overflow-wrap:anywhere]">
                {f.kind === "inline" && f.text}
                {f.kind === "protected" && <span className="italic text-subtle">Hidden (protected value)</span>}
                {f.kind === "long" && <LongValue field={f} />}
              </dd>
            </div>
          ))}
          {(view.kind === "mcp" || view.kind === "generic") && (
            <div className="contents max-shell:block">
              <dt className="text-subtle">Via</dt>
              <dd className="m-0 min-w-0 [overflow-wrap:anywhere]">
                {server ? `${server} · ` : ""}
                <span className="font-mono">{tool}</span>
              </dd>
            </div>
          )}
        </dl>
      )}
      {command && <pre className="m-0 overflow-x-auto whitespace-pre-wrap rounded-control bg-sunken px-3 py-2.5 font-mono text-[12.5px]">$ {command}</pre>}
      {view.name === "create_skill" && <p className="m-0 text-[13px] text-subtle">Approval also installs the skill on {botName}.</p>}
      {view.name === "install_marketplace_item" && <InstallRequest botName={botName} />}
      {body && (
        <div>
          {view.kind === "creation" && <div className="mb-1 text-[13px] font-medium">{view.name === "create_skill" ? "Skill instructions" : "Prompt"}</div>}
          <div className="max-h-[32dvh] overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-control bg-sunken px-3 py-2.5 text-[13px]" tabIndex={0} role="region" aria-label={view.name === "create_skill" ? "Skill instructions" : "Tool request text"}>{body}</div>
        </div>
      )}
      {error && !answered && (
        <p role="alert" className="m-0 text-[13px] text-danger">
          {error}
        </p>
      )}
      {!answered && blockedReason && <p className="m-0 text-[13px] text-subtle">{blockedReason}</p>}
      {answeredElsewhere && (
        <p role="status" className="m-0 text-[13px] text-subtle">
          {answered ? "Someone answered this first, in another tab or session. This is the decision that was recorded." : "Someone answered this first, in another tab or session. Loading the recorded decision…"}
        </p>
      )}
      {!answered && !blockedReason && !answeredElsewhere && (
        <div className="flex flex-wrap gap-2 max-shell:[&>button]:flex-1">
          <Button variant="primary" loading={pending === "approve"} disabled={pending !== null} onClick={() => void respond(true)}>
            Approve
          </Button>
          <Button loading={pending === "deny"} disabled={pending !== null} onClick={() => void respond(false)}>
            Deny
          </Button>
        </div>
      )}
      {answered && view.approval?.reason && <p className="m-0 text-[13px] text-subtle">Reason: {view.approval.reason}</p>}
    </section>
  );
}
