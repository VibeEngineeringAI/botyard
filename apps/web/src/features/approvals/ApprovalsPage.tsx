import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import type { ApprovalSource, PendingApprovalItem } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { humanSpan } from "../computers/model.ts";
import { useNow } from "../computers/time.ts";
import { Button, Card, EmptyState, Icon, PageHeader, Pill, QueryState, useToast } from "../../ui/index.ts";
import { usePendingApprovals } from "./hooks.ts";

type Filter = "all" | "runs" | "chats";

function sourceBadge(source?: ApprovalSource): { label: string; tone: "neutral" | "accent" | "danger" } | null {
  if (!source) return null;
  if (source.kind === "routine") {
    return { label: `Routine · ${source.name}`, tone: "neutral" };
  }
  const unsigned = source.signatureScheme === "none";
  return {
    label: `Webhook · ${source.name}${unsigned ? " (unsigned)" : ""}`,
    tone: unsigned ? "danger" : "accent",
  };
}

/** /approvals — unified pending-action inbox for tool approvals and human browser takeovers. */
export function ApprovalsPage() {
  const query = usePendingApprovals();
  const [filter, setFilter] = useState<Filter>("all");
  const items = query.data?.items ?? [];
  const filtered = items.filter((item) => {
    if (filter === "runs") return item.conversationKind === "run";
    if (filter === "chats") return item.conversationKind !== "run";
    return true;
  });
  const runCount = items.filter((i) => i.conversationKind === "run").length;
  const chatCount = items.length - runCount;

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-ground">
      <PageHeader
        title="Approvals"
        subtitle="Paused routines, webhooks, and chat actions waiting for your decision."
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[880px] flex-col gap-4 p-4 pb-10 shell:p-6">
          <div role="group" aria-label="Filter pending actions" className="flex flex-wrap gap-2">
            {(
              [
                ["all", `All (${items.length})`],
                ["runs", `Background runs (${runCount})`],
                ["chats", `Chats (${chatCount})`],
              ] as const
            ).map(([key, label]) => (
              <Button
                key={key}
                aria-pressed={filter === key}
                size="sm"
                variant={filter === key ? "primary" : "secondary"}
                onClick={() => setFilter(key)}
              >
                {label}
              </Button>
            ))}
          </div>
          <QueryState
            query={query}
            isEmpty={(d) => d.items.length === 0}
            empty={
              <EmptyState title="No pending approvals">
                When a routine, webhook, or chat bot pauses for your approval or needs you to take over a task, it will appear here.
              </EmptyState>
            }
          >
            {() =>
              filtered.length === 0 ? (
                <Card className="p-6 text-center text-[13px] text-subtle">
                  No pending actions match this filter.
                </Card>
              ) : (
                <div className="flex flex-col gap-3">
                  {filtered.map((item) => (
                    <PendingActionRow key={`${item.conversationId}:${item.generation}`} item={item} />
                  ))}
                </div>
              )
            }
          </QueryState>
        </div>
      </div>
    </main>
  );
}

function PendingActionRow({ item }: { item: PendingApprovalItem }) {
  const client = useQueryClient();
  const toast = useToast();
  const now = useNow(item.expiresAt !== undefined);
  const remaining = item.expiresAt !== undefined ? Math.max(0, item.expiresAt - now) : null;
  const badge = sourceBadge(item.source);
  const isWebhook = item.source?.kind === "webhook";
  const unsignedWebhook = item.source?.kind === "webhook" && item.source.signatureScheme === "none";

  const cancel = useMutation({
    mutationFn: () => api.conversations.cancelApproval(item.conversationId),
    onSuccess: () => {
      toast.success("Paused run cancelled.");
      void client.invalidateQueries({ queryKey: qk.approvals.list });
      void client.invalidateQueries({ queryKey: qk.conversations.detail(item.conversationId) });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-accent">
          {item.kind === "human_takeover" ? <Icon.Computers size={18} /> : <Icon.Shield size={18} />}
        </span>
        <strong className="min-w-0 font-semibold [overflow-wrap:anywhere]">{item.botName}</strong>
        <span className="min-w-0 text-[13px] text-subtle [overflow-wrap:anywhere]">· {item.conversationTitle || "Untitled conversation"}</span>
        {badge && <Pill tone={badge.tone}>{badge.label}</Pill>}
        {item.kind === "human_takeover" && <Pill tone="accent">Takeover needed</Pill>}
        {remaining !== null && (
          <span className="ml-auto font-mono text-[12px] text-subtle">
            {remaining > 0 ? `Expires in ${humanSpan(remaining)}` : "Expiring…"}
          </span>
        )}
      </div>

      {isWebhook && (
        <p
          role="note"
          className={
            unsignedWebhook
              ? "m-0 rounded-control border border-danger/40 bg-danger/10 px-3 py-2 text-[12.5px] text-danger"
              : "m-0 rounded-control border border-line bg-sunken px-3 py-2 text-[12.5px] text-subtle"
          }
        >
          {unsignedWebhook
            ? "Triggered by an unsigned public webhook. Anyone with the URL could have sent this request — review carefully before approving."
            : "Triggered by an external webhook. Inspect the exact command and parameters in the thread before approving."}
        </p>
      )}

      {item.kind === "human_takeover" && item.takeover ? (
        <div className="flex flex-col gap-1 text-[13px]">
          <p className="m-0">{item.takeover.reason}</p>
          {item.takeover.instructions && <p className="m-0 text-subtle">{item.takeover.instructions}</p>}
        </div>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-[13px]">
          {item.calls.map((call) => (
            <li key={call.toolCallId} className="flex flex-wrap items-center gap-2 rounded-control bg-sunken px-3 py-2">
              <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{call.summary}</span>
              <span className="min-w-0 font-mono text-[12px] text-subtle [overflow-wrap:anywhere]">{call.toolName}</span>
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Link
          to="/chats/$conversationId"
          params={{ conversationId: item.conversationId }}
          className="inline-flex h-8 items-center rounded-control bg-accent px-3 text-[13px] font-medium text-on-accent hover:no-underline touch-target"
        >
          Review in thread
        </Link>
        {item.conversationKind === "run" && (
          <Button size="sm" variant="ghost" loading={cancel.isPending} onClick={() => cancel.mutate()}>
            Cancel run
          </Button>
        )}
      </div>
    </Card>
  );
}
