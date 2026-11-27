import { useState, type ReactNode } from "react";
import { Button, Icon, Pill } from "../../ui/index.ts";
import { splitMcpName, str, type ToolView } from "./tools.ts";

export interface ApprovalCardProps {
  view: ToolView;
  botName: string;
  computerName?: string;
  /** Sends the answer. Rejects with an error the card shows inline. */
  onRespond: (approved: boolean) => Promise<void>;
  /** Set when no answer can be sent (its bot is archived): shown instead of the buttons. */
  blockedReason?: string;
}

const bodyKeys = ["body", "text", "message", "content", "prompt"];
const hiddenKeys = new Set([...bodyKeys, "command"]);

function describe(view: ToolView, botName: string, computerName?: string): { icon: ReactNode; title: string } {
  if (view.kind === "image") return { icon: <Icon.File size={18} />, title: `${botName} wants to show an image in this chat` };
  if (view.name === "create_skill") return { icon: <Icon.Skill size={18} />, title: `${botName} wants to publish a skill everyone in this workspace can read` };
  if (view.name === "create_routine") {
    const action = view.input.cron ? "start a scheduled routine" : "create a manual routine";
    return { icon: <Icon.Routines size={18} />, title: `${botName} wants to ${action}` };
  }
  if (view.kind === "command") return { icon: <Icon.Terminal size={18} />, title: `${botName} wants to run a command${computerName ? ` on ${computerName}` : ""}` };
  if (view.kind === "message-bot") return { icon: <Icon.Handoff size={18} />, title: `${botName} wants to message another bot` };
  if (/mail|email/i.test(view.name)) return { icon: <Icon.Mail size={18} />, title: `${botName} wants to send an email` };
  const { server, tool } = splitMcpName(view.name);
  return { icon: <Icon.Shield size={18} />, title: `${botName} wants to use ${view.title ?? tool}${server ? ` from ${server}` : ""}` };
}

function scalar(v: unknown): string | undefined {
  if (typeof v === "string") return v.length > 120 ? `${v.slice(0, 120)}…` : v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v.join(", ");
  return undefined;
}

/** A pending tool call the user must approve or deny. */
export function ApprovalCard({ view, botName, computerName, onRespond, blockedReason }: ApprovalCardProps) {
  const [pending, setPending] = useState<"approve" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { icon, title } = describe(view, botName, computerName);
  const answered = view.state !== "approval-requested";
  const approved = view.approval?.approved;

  const fields = Object.entries(view.input)
    .filter(([k]) => !hiddenKeys.has(k) && !(view.name === "create_skill" && k === "instructions"))
    .map(([k, v]) => [k, view.name === "create_skill" ? str(v) : scalar(v)] as const)
    .filter((e): e is readonly [string, string] => e[1] !== undefined)
    .slice(0, 5);
  if (view.name === "create_routine" && view.input.cron && !view.input.timezone) fields.push(["timezone", "UTC"]);
  const command = str(view.input.command);
  const body = view.name === "create_skill" ? str(view.input.instructions) : bodyKeys.map((k) => str(view.input[k])).find(Boolean);
  const { server, tool } = splitMcpName(view.name);

  const respond = async (ok: boolean) => {
    setPending(ok ? "approve" : "deny");
    setError(null);
    try {
      await onRespond(ok);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't send your answer.");
    } finally {
      setPending(null);
    }
  };

  return (
    <section aria-label="Approval request" className="flex flex-col gap-3 rounded-panel border border-line bg-surface p-4 max-shell:p-3.5">
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="text-accent">{icon}</span>
        <strong className="font-semibold">{title}</strong>
        <span className="ml-auto">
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
      {view.approval?.requestReason && <p className="m-0 text-[13px] text-subtle">{view.approval.requestReason}</p>}
      {(fields.length > 0 || view.kind === "mcp" || view.kind === "generic") && (
        <dl className="m-0 grid grid-cols-[minmax(64px,auto)_1fr] gap-x-3 gap-y-1.5 text-[13px]">
          {fields.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="capitalize text-subtle">{k.replace(/[_-]/g, " ")}</dt>
              <dd className="m-0 min-w-0 break-words">{v}</dd>
            </div>
          ))}
          {(view.kind === "mcp" || view.kind === "generic") && (
            <div className="contents">
              <dt className="text-subtle">Via</dt>
              <dd className="m-0">
                {server ? `${server} · ` : ""}
                <span className="font-mono">{tool}</span>
              </dd>
            </div>
          )}
        </dl>
      )}
      {command && <pre className="m-0 overflow-x-auto whitespace-pre-wrap rounded-control bg-sunken px-3 py-2.5 font-mono text-[12.5px]">$ {command}</pre>}
      {view.name === "create_skill" && <p className="m-0 text-[13px] text-subtle">Approval also installs the skill on {botName}.</p>}
      {body && (
        <div>
          {view.kind === "creation" && <div className="mb-1 text-[13px] font-medium">{view.name === "create_skill" ? "Skill instructions" : "Prompt"}</div>}
          <div className="max-h-[32dvh] overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-control bg-sunken px-3 py-2.5 text-[13px]" tabIndex={0} role="region" aria-label={view.name === "create_skill" ? "Skill instructions" : "Tool request text"}>{body}</div>
        </div>
      )}
      {error && (
        <p role="alert" className="m-0 text-[13px] text-danger">
          {error}
        </p>
      )}
      {!answered && blockedReason && <p className="m-0 text-[13px] text-subtle">{blockedReason}</p>}
      {!answered && !blockedReason && (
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
