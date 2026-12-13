import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PublicWebhookEndpoint } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { Button, Dialog, Pill, Spinner, useToast } from "../../ui/index.ts";
import { CopyButton } from "../../ui/CopyButton.tsx";
import { CurlExample } from "../webhooks/CurlExample.tsx";
import { Deliveries } from "../webhooks/Deliveries.tsx";
import { forgetSecret, isSignatureRejected, peekSecret, peekSecretNotShown, rotateOutcome, schemeLabel } from "../webhooks/model.ts";
import { beginRotation, endRotation, markSecretRejected, secretState, subscribeSecretState } from "../webhooks/secretState.ts";
import { idempotencyHeader, newMessageId, signatureHeaders } from "../webhooks/signing.ts";
import { SecretOnce } from "../webhooks/WebhookEditor.tsx";
import { PublicUrlWarning } from "../settings/PublicUrlWarning.tsx";

type Shown = { value: string; generation: number };

/**
 * The routine's webhook trigger, inline: the URL to post to, the signing secret
 * (shown once, after create or rotate), a test event with code examples, and
 * recent deliveries. Everything else about the endpoint is on its own page.
 */
export function WebhookTriggerCard({ endpointId, routineId, othersItem }: { endpointId: string; routineId: string; othersItem: boolean }) {
  const client = useQueryClient();
  const toast = useToast();
  const { user, isAdmin } = useViewer();
  const userId = user.id;
  const query = useQuery({ queryKey: qk.webhooks.detail(endpointId), queryFn: () => api.webhooks.get(endpointId) });
  const endpoint = query.data;
  const known = useSyncExternalStore(subscribeSecretState, () => secretState(userId, endpointId));
  const [shown, setShown] = useState<Shown | null>(() => {
    const value = peekSecret(endpointId);
    return value ? { value, generation: secretState(userId, endpointId).generation } : null;
  });
  const [notShown, setNotShown] = useState(() => peekSecretNotShown(endpointId));
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [examples, setExamples] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    // Shown here now; a later visit does not get it again.
    forgetSecret(endpointId);
    return () => {
      mounted.current = false;
    };
  }, [endpointId]);

  const rotate = useMutation({
    networkMode: "always",
    mutationFn: async () => {
      const flight = beginRotation(endpointId);
      try {
        const r = await api.webhooks.rotateSecret(endpointId);
        if (typeof r?.secret !== "string" || !r.secret) throw new Error("The server answered without the new secret.");
        return { secret: r.secret, flight };
      } catch (error) {
        endRotation(userId, endpointId, flight, rotateOutcome(error) === "unknown" ? "unknown" : "refused");
        throw error;
      }
    },
    onSuccess: ({ secret, flight }) => {
      const generation = endRotation(userId, endpointId, flight, mounted.current ? "shown" : "unseen");
      if (!mounted.current) return;
      setShown(generation === null ? null : { value: secret, generation });
      setNotShown(false);
      setConfirmRotate(false);
    },
  });
  const usable = !!shown && known.pending === 0 && !known.doubt && shown.generation === known.generation;
  const secret = usable ? shown.value : undefined;

  const test = useMutation({
    mutationFn: async ({ endpoint, secret }: { endpoint: PublicWebhookEndpoint; secret: string | undefined; generation?: number }) => {
      const key = endpoint.signature.scheme === "standard-webhooks" ? newMessageId() : `test-${crypto.randomUUID()}`;
      const body = JSON.stringify({ type: "botyard.test", id: key, sentAt: new Date().toISOString() });
      const headers = await signatureHeaders(endpoint.signature, secret, body, undefined, key);
      const keyHeader = idempotencyHeader(endpoint.signature, endpoint.idempotency);
      if (keyHeader) headers[keyHeader] = key;
      return api.hooks.send(endpoint.id, body, headers);
    },
    onSuccess: (ack) => {
      void client.invalidateQueries({ queryKey: qk.webhooks.deliveries(endpointId) });
      void client.invalidateQueries({ queryKey: qk.routines.runs(routineId) });
      toast.success(ack.status === "duplicate" ? "Sent. The server saw it as a duplicate." : "Test event accepted. The routine runs with it.");
    },
    onError: (e, sent) => {
      if (sent.generation !== undefined && isSignatureRejected(e)) markSecretRejected(userId, endpointId, sent.generation);
      toast.error(errorMessage(e));
    },
  });

  if (!endpoint) {
    return (
      <div className="flex flex-col gap-2 rounded-control border border-line bg-sunken p-3 text-[13px]">
        {query.isError ? (
          <span role="alert">
            Couldn't load the webhook trigger. {errorMessage(query.error)}{" "}
            <Button size="sm" onClick={() => void query.refetch()}>
              Try again
            </Button>
          </span>
        ) : (
          <span className="flex items-center gap-2 text-subtle">
            <Spinner size={12} /> Loading the webhook trigger…
          </span>
        )}
      </div>
    );
  }

  const signed = endpoint.signature.scheme !== "none";
  const runsThis = endpoint.target.type === "routine" && endpoint.target.routineId === routineId;
  const canTest = endpoint.enabled && runsThis && (!signed || !!secret);
  return (
    <section aria-label="Webhook trigger" className="flex flex-col gap-3 rounded-control border border-line bg-sunken p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[13px] font-medium">Webhook trigger</span>
        <Pill tone="idle">{schemeLabel(endpoint.signature.scheme)}</Pill>
        {!endpoint.enabled && <Pill tone="idle" dot="hollow">Not receiving</Pill>}
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`hook-url-${endpoint.id}`} className="text-[12px] font-medium text-subtle">
          Webhook URL
        </label>
        <span className="flex items-center gap-2">
          <span className="rounded-control border border-line bg-surface px-2 py-1 font-mono text-[11.5px] font-semibold">POST</span>
          <input
            id={`hook-url-${endpoint.id}`}
            readOnly
            className="h-9 min-w-0 flex-1 rounded-control border border-line bg-surface px-2.5 font-mono text-[12.5px] text-ink"
            value={endpoint.url}
            onFocus={(e) => e.currentTarget.select()}
          />
          <CopyButton value={endpoint.url} label="webhook URL" className="h-9" />
        </span>
      </div>
      <PublicUrlWarning url={endpoint.url} isAdmin={isAdmin} />
      {!runsThis && (
        <p className="m-0 text-[13px]">
          This endpoint was pointed somewhere else, so its deliveries no longer run this routine. Save the routine with this endpoint to point it back.
        </p>
      )}
      {secret && <SecretOnce secret={secret} onDismiss={() => setShown(null)} />}
      {signed && !secret && (
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          <span className="min-w-0 flex-1 text-subtle">
            {known.pending > 0
              ? "A secret rotation is still waiting for an answer."
              : known.doubt
                ? "The signing secret may have changed since it was shown. Rotate it to get one you can see, then update the sender."
                : notShown
                  ? "The signing secret went to an earlier answer that was lost. Rotate it to get one you can copy."
                  : "Signing secret is set. It is shown only when created or rotated."}
          </span>
          <Button
            size="sm"
            loading={rotate.isPending}
            onClick={() => {
              if (!rotate.isPending) rotate.reset();
              setConfirmRotate(true);
            }}
          >
            Rotate secret
          </Button>
        </div>
      )}
      <div className="flex flex-col gap-2">
        <button
          type="button"
          aria-expanded={examples}
          onClick={() => setExamples((v) => !v)}
          className="self-start rounded-control text-[13px] font-medium text-accent hover:underline"
        >
          {examples ? "Hide test event and code examples" : "Send a test event · Code examples"}
        </button>
        {examples && (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Button
                size="sm"
                loading={test.isPending}
                disabled={!canTest}
                onClick={() => test.mutate({ endpoint, secret, generation: secret ? shown!.generation : undefined })}
              >
                Send test event
              </Button>
              {!canTest && (
                <span className="text-[12px] text-subtle">
                  {!endpoint.enabled ? "Enable the routine to receive events." : !runsThis ? "The endpoint does not run this routine." : "Rotate the signing secret to sign a test event here."}
                </span>
              )}
            </div>
            <CurlExample url={endpoint.url} signature={endpoint.signature} idempotency={endpoint.idempotency} secret={secret} />
          </div>
        )}
      </div>
      <Deliveries endpointId={endpoint.id} othersItem={othersItem} />
      <Link to="/webhooks/$endpointId" params={{ endpointId: endpoint.id }} className="self-start text-[13px]">
        Endpoint settings (signing, retries, idempotency)
      </Link>
      <Dialog
        open={confirmRotate}
        onClose={() => setConfirmRotate(false)}
        title="Rotate the signing secret?"
        description="A new secret is made and shown once. Requests signed with the old one are rejected from now on, so update the sender right away."
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmRotate(false)}>
              Cancel
            </Button>
            <Button variant="danger" loading={rotate.isPending} onClick={() => rotate.mutate()}>
              Rotate
            </Button>
          </>
        }
      >
        {rotate.error ? (
          <p role="alert" className="m-0 text-[13px] text-danger">
            {errorMessage(rotate.error)}{" "}
            {rotateOutcome(rotate.error) === "unknown" ? "The secret may have been rotated before the answer was lost. Rotate again to get one you can see." : "The secret was not changed."}
          </p>
        ) : (
          <p className="m-0 text-[13px]">The old secret stops working immediately.</p>
        )}
      </Dialog>
    </section>
  );
}
