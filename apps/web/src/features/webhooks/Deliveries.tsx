import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment, useState } from "react";
import type { WebhookDelivery } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { bytes } from "../../lib/format.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, CodeBlock, EmptyState, Pill, QueryState, SectionLabel, Select, Table, useToast } from "../../ui/index.ts";
import { CopyButton } from "../../ui/CopyButton.tsx";
import { humanSpan } from "../computers/model.ts";
import { useNow } from "../computers/time.ts";
import { RunConversationLink } from "../routines/RunHistory.tsx";
import { BODY_PREVIEW_CHARS, bodyPreviewView, deliveryStatusView, prettyBody } from "./model.ts";
import { failureTag, replayLostRetry, retryDelivery } from "./retry.ts";

export const DELIVERY_PAGE_SIZE = 25;

type StatusFilter = "all" | WebhookDelivery["status"] | "duplicates";

/**
 * Deliveries, newest first, paged with the cursor. `webhook.delivery` events
 * invalidate `qk.webhooks.deliveries(id)`, so new arrivals, retries and
 * duplicate counts show up without a reload.
 */
/** `othersItem`: an admin viewing someone else's endpoint. Bodies, results and conversations belong to its creator. */
export function Deliveries({ endpointId, othersItem = false }: { endpointId: string; othersItem?: boolean }) {
  const [filter, setFilter] = useState<StatusFilter>("all");
  const query = useInfiniteQuery({
    queryKey: qk.webhooks.deliveries(endpointId),
    queryFn: ({ pageParam }) => api.webhooks.deliveries(endpointId, { cursor: pageParam, limit: DELIVERY_PAGE_SIZE }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor || undefined,
  });
  const all = query.data?.pages.flatMap((p) => p.items) ?? [];
  const shown = all.filter((d) => filter === "all" || (filter === "duplicates" ? d.duplicateCount > 0 : d.status === filter));
  return (
    <section aria-labelledby="dlv-h" className="rounded-panel border border-line bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-2.5">
        <SectionLabel>
          <span id="dlv-h">Deliveries</span>
        </SectionLabel>
        <label htmlFor="dlv-filter" className="sr-only">
          Filter deliveries
        </label>
        <Select id="dlv-filter" className="!w-[170px]" value={filter} onChange={(e) => setFilter(e.target.value as StatusFilter)}>
          <option value="all">All statuses</option>
          <option value="awaiting_approval">Needs approval</option>
          <option value="failed">Failed</option>
          <option value="retrying">Retrying</option>
          <option value="processing">Processing</option>
          <option value="processed">Processed</option>
          <option value="duplicates">Had duplicates</option>
        </Select>
      </div>
      <QueryState
        query={query}
        isEmpty={(d) => d.pages.every((p) => p.items.length === 0)}
        empty={<EmptyState title="No deliveries yet">Requests to the endpoint URL appear here, including rejected duplicates.</EmptyState>}
      >
        {() => (
          <>
            {shown.length === 0 ? (
              <p className="m-0 px-4 py-6 text-center text-[13px] text-subtle">No loaded deliveries match this filter.</p>
            ) : (
              <div className="[&>div]:rounded-none [&>div]:border-0">
                <Table aria-label="Deliveries" className="[&_td]:align-middle">
                  <thead>
                    <tr>
                      <th scope="col">Idempotency key</th>
                      <th scope="col" className="max-shell:hidden">
                        Received
                      </th>
                      <th scope="col">Status</th>
                      <th scope="col" className="max-shell:hidden">
                        Attempts
                      </th>
                      <th scope="col">
                        <span className="sr-only">Details</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((d) => (
                      <DeliveryRow key={d.id} endpointId={endpointId} d={d} othersItem={othersItem} />
                    ))}
                  </tbody>
                </Table>
              </div>
            )}
            {query.hasNextPage && (
              <div className="flex justify-center border-t border-line p-3">
                <Button size="sm" loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
                  Load older deliveries
                </Button>
              </div>
            )}
          </>
        )}
      </QueryState>
    </section>
  );
}

function when(ts: number): string {
  const d = new Date(ts);
  return `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${d.toLocaleTimeString("en-GB", { hourCycle: "h23" })}`;
}

export function DeliveryStatus({ d }: { d: WebhookDelivery }) {
  const v = deliveryStatusView(d);
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Pill tone={v.tone} dot={v.hollow ? "hollow" : true}>
        {v.label}
      </Pill>
      {d.duplicateCount > 0 && (
        <Pill
          tone="accent"
          className="border-dashed"
          title={`${d.duplicateCount} later request${d.duplicateCount === 1 ? "" : "s"} with the same key (or, on a signed endpoint, the same body) ${d.duplicateCount === 1 ? "was" : "were"} answered from this delivery and not processed again.`}
        >
          Duplicate × {d.duplicateCount}
        </Pill>
      )}
    </span>
  );
}

function Attempts({ d }: { d: WebhookDelivery }) {
  const now = useNow(d.status === "retrying" && d.nextAttemptAt !== undefined);
  const next = d.status === "retrying" && d.nextAttemptAt ? d.nextAttemptAt - now : null;
  return (
    <span className="font-mono">
      {d.attempts}
      <span className="text-subtle">/{d.maxAttempts}</span>
      {next !== null && <span className="text-subtle"> · next in {next > 0 ? humanSpan(next) : "a moment"}</span>}
    </span>
  );
}

export function DeliveryRow({ endpointId, d, othersItem = false }: { endpointId: string; d: WebhookDelivery; othersItem?: boolean }) {
  const [open, setOpen] = useState(false);
  const detailsId = `dlv-${d.id}`;
  return (
    <Fragment>
      <tr className={cn(open && "bg-sunken [&>td]:!border-b-0")}>
        <td className="max-w-[260px] max-shell:max-w-[150px]">
          <span className="flex min-w-0 items-center gap-1">
            <span className="truncate font-mono text-[12.5px]" title={d.idempotencyKey}>
              {d.idempotencyKey}
            </span>
            <CopyButton value={d.idempotencyKey} label="idempotency key" variant="ghost" className="h-6 shrink-0 px-1.5 text-[12px]" />
          </span>
          <span className="font-mono text-[12px] text-subtle shell:hidden">{when(d.receivedAt)}</span>
        </td>
        <td className="whitespace-nowrap font-mono max-shell:hidden">{when(d.receivedAt)}</td>
        <td>
          <DeliveryStatus d={d} />
        </td>
        <td className="whitespace-nowrap max-shell:hidden">
          <Attempts d={d} />
        </td>
        <td className="text-right">
          <Button size="sm" aria-expanded={open} aria-controls={detailsId} onClick={() => setOpen(!open)}>
            {open ? "Hide" : "Details"}
          </Button>
        </td>
      </tr>
      {open && (
        <tr id={detailsId} className="bg-sunken">
          <td colSpan={5} className="!pt-1 !pb-4">
            <DeliveryDetails endpointId={endpointId} d={d} othersItem={othersItem} />
          </td>
        </tr>
      )}
    </Fragment>
  );
}

export function DeliveryDetails({ endpointId, d, othersItem = false }: { endpointId: string; d: WebhookDelivery; othersItem?: boolean }) {
  const client = useQueryClient();
  const toast = useToast();
  // The tag is taken at the click, so a repeat of a lost request names the same failure.
  const retry = useMutation({
    mutationFn: (tag: string) => retryDelivery(endpointId, d.id, tag),
    retry: replayLostRetry,
    retryDelay: 1000,
    onSuccess: (next) => {
      if (next.status === "failed") toast.success("This failure was retried already, and that attempt failed too.");
      else if (next.status === "processed") toast.success("This failure was retried already, and that attempt succeeded.");
      else toast.success("Delivery queued again.");
    },
    onError: (e) => toast.error(errorMessage(e)),
    // Whatever the answer (or none), show where the delivery now stands. Returned so Retry
    // stays busy until the refreshed delivery is in, and cannot be clicked on the old failure.
    onSettled: () => client.invalidateQueries({ queryKey: qk.webhooks.deliveries(endpointId) }),
  });
  const headers = Object.entries(d.request.headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
  const preview = bodyPreviewView(d.request);
  const withheld = preview.kind === "withheld" || othersItem;
  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      <div className="flex min-w-0 flex-col gap-1.5">
        <span className="flex items-center justify-between gap-2">
          <span className="text-[12px] font-medium text-subtle">Request · {bytes(d.request.bodyBytes)}</span>
        </span>
        <CodeBlock label="Request headers and body" className="max-h-[320px] overflow-y-auto rounded-control border border-line !bg-surface">
          {headers ? `${headers}\n\n` : null}
          {preview.kind === "shown" ? (
            <>
              {prettyBody(preview.text, d.request.contentType)}
              {preview.cut !== "no" && (
                <span className="text-subtle">
                  {"\n"}… first {BODY_PREVIEW_CHARS.toLocaleString("en-GB")} characters
                  {preview.cut === "yes" ? ` of ${bytes(d.request.bodyBytes)} shown` : " shown; the body has bytes that are not text, so it may continue"}
                </span>
              )}
            </>
          ) : preview.kind === "empty" ? (
            <span className="text-subtle">{withheld && !headers ? "Headers are visible only to the person who created this endpoint.\n\n" : ""}The request had an empty body.</span>
          ) : (
            <span className="text-subtle">
              {headers ? "The body is" : "Headers and body are"} visible only to the person who created this endpoint.
            </span>
          )}
        </CodeBlock>
        <span className="text-[12px] text-subtle">Signature, authorization and cookie headers are redacted before storage.</span>
      </div>
      <div className="flex min-w-0 flex-col gap-1.5">
        <span className="text-[12px] font-medium text-subtle">Outcome</span>
        <div className="flex flex-col gap-2 rounded-control border border-line bg-surface p-3 text-[13px]">
          {d.status === "awaiting_approval" ? (
            <>
              <span className="font-medium text-accent">Paused waiting for approval</span>
              {d.approval && (
                <p className="m-0 text-subtle">
                  Waiting for {d.approval.pendingCount === 1 ? "1 pending tool call" : `${d.approval.pendingCount} pending tool calls`}.
                </p>
              )}
              {d.approval?.conversationId && !othersItem && (
                <Link
                  to="/chats/$conversationId"
                  params={{ conversationId: d.approval.conversationId }}
                  className="self-start text-[13px] font-medium text-accent"
                >
                  Review approval
                </Link>
              )}
            </>
          ) : d.result ? (
            <>
              <span className={d.result.ok ? "text-ready" : "text-danger"}>{d.result.ok ? "Processed" : "Did not succeed"}</span>
              {d.result.summary && <p className="m-0 whitespace-pre-wrap break-words">{d.result.summary}</p>}
              <span className="flex flex-wrap gap-x-3 text-[12px] text-subtle">
                {d.result.runId && (
                  <span>
                    Run <span className="font-mono">{d.result.runId}</span>
                  </span>
                )}
                {d.result.conversationId && !othersItem && (
                  <RunConversationLink conversationId={d.result.conversationId} activityAt={d.processedAt ?? d.receivedAt} />
                )}
              </span>
            </>
          ) : d.status === "failed" || d.status === "retrying" ? null : (
            <span className="text-subtle">{d.status === "processed" ? "No result recorded." : "Not finished yet."}</span>
          )}
          {d.error && (
            <p role="status" className="m-0 whitespace-pre-wrap break-words text-danger">
              {d.error}
            </p>
          )}
          {d.duplicateCount > 0 && (
            <p className="m-0 text-[12px] text-subtle">
              {d.duplicateCount} repeat{d.duplicateCount === 1 ? "" : "s"} of this key
              {d.lastDuplicateAt ? `, the last at ${when(d.lastDuplicateAt)},` : ""} got this delivery's status back and did not run anything again.
            </p>
          )}
          {d.status === "failed" && (
            <Button size="sm" className="self-start" loading={retry.isPending} onClick={() => retry.mutate(failureTag(d))}>
              Retry
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
