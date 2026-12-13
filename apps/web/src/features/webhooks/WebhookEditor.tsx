import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { ApprovalMode, ApprovalProfile, ApprovalTimeoutAction, PublicWebhookEndpoint } from "@botyard/core";
import { api, errorMessage, type List } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { Button, Dialog, Field, Icon, Input, PageHeader, Pill, SectionLabel, Select, Switch, Textarea, useToast } from "../../ui/index.ts";
import { ActionHint } from "../settings/ActionHint.tsx";
import { useUnsavedChanges } from "../settings/useUnsavedChanges.tsx";
import { PublicUrlWarning } from "../settings/PublicUrlWarning.tsx";
import { CopyButton } from "../../ui/CopyButton.tsx";
import { DurationInput } from "../../ui/DurationInput.tsx";
import { useBotMap } from "../computers/hooks.ts";
import { BackToList } from "../routines/AutomationColumn.tsx";
import { DetailQueryState } from "../routines/DetailQueryState.tsx";
import { keepNewerEdits, saveScope, useSaveGuard } from "../routines/saveGuard.ts";
import { webhookCreator, type CreatedWebhook } from "./createWebhook.ts";
import { CurlExample } from "./CurlExample.tsx";
import { Deliveries } from "./Deliveries.tsx";
import { SCHEMES, draftFrom, forgetSecret, isSignatureRejected, peekSecret, peekSecretNotShown, rotateOutcome, stashSecret, stashSecretNotShown, toInput, validateEndpoint, type EndpointDraft, type KeySource, type Scheme } from "./model.ts";
import { idempotencyHeader, signatureHeaders } from "./signing.ts";
import { NO_SECRET_STATE, beginRotation, endRotation, markSecretRejected, secretState, subscribeSecretState } from "./secretState.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { OthersItemNote, useOwnership } from "../routines/ownership.tsx";
import { activeBots } from "../bots/archive.tsx";
import { formatDate } from "../../lib/time.ts";

/** /webhooks/$endpointId */
export function WebhookDetailPage() {
  const { endpointId } = useParams({ strict: false }) as { endpointId: string };
  const query = useQuery({ queryKey: qk.webhooks.detail(endpointId), queryFn: () => api.webhooks.get(endpointId) });
  return (
    <DetailQueryState query={query} title="Webhook endpoint" back={{ to: "/webhooks", label: "All endpoints" }} noun="endpoint">
      {(endpoint) => <WebhookEditor key={endpoint.id} endpoint={endpoint} />}
    </DetailQueryState>
  );
}

/** /webhooks/new, or /webhooks/new?botId=… to message that bot directly */
export function NewWebhookPage() {
  const search = useSearch({ strict: false }) as { botId?: unknown };
  return <WebhookEditor defaultBotId={typeof search.botId === "string" ? search.botId : undefined} />;
}

const same = (a: EndpointDraft, b: EndpointDraft) => JSON.stringify(a) === JSON.stringify(b);

/** A plain secret this page was handed (after create or rotate), with the generation it is valid under. Never stored anywhere else. */
type ShownSecret = { userId: string; endpointId: string; value: string; generation: number };

export function WebhookEditor({ endpoint, defaultBotId }: { endpoint?: PublicWebhookEndpoint; defaultBotId?: string }) {
  const client = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const { bots } = useBotMap();
  const routines = useQuery({ queryKey: qk.routines.list, queryFn: api.routines.list });
  const [draft, setDraft] = useState(() => draftFrom(endpoint, { botId: defaultBotId }));
  const [base, setBase] = useState(() => draftFrom(endpoint, { botId: defaultBotId }));
  const [showErrors, setShowErrors] = useState(false);
  const { user, isAdmin } = useViewer();
  const userId = user.id;
  // Shared by every view of this endpoint and kept across navigation; see secretState.ts.
  const known = useSyncExternalStore(subscribeSecretState, () => (endpoint ? secretState(userId, endpoint.id) : NO_SECRET_STATE));
  const [shown, setShown] = useState<ShownSecret | null>(() => {
    const value = endpoint ? peekSecret(endpoint.id) : undefined;
    return endpoint && value ? { userId, endpointId: endpoint.id, value, generation: secretState(userId, endpoint.id).generation } : null;
  });
  // A new endpoint whose create was a retry answered without the secret, until a rotation shows one.
  const [secretNotShown, setSecretNotShown] = useState(() => !!endpoint && peekSecretNotShown(endpoint.id));
  // Mutation callbacks run with the options from when they started; this lets them see the page as it is now.
  const live = useRef({ mounted: false, userId, endpointId: endpoint?.id });
  live.current.userId = userId;
  live.current.endpointId = endpoint?.id;
  useEffect(() => {
    const state = live.current;
    state.mounted = true;
    return () => {
      state.mounted = false;
    };
  }, []);
  const [confirm, setConfirm] = useState<"rotate" | "delete" | null>(null);
  const [keyTouched, setKeyTouched] = useState(false);
  const owner = useOwnership(endpoint?.createdBy, !!endpoint);
  useEffect(() => {
    if (endpoint) forgetSecret(endpoint.id);
  }, [endpoint]);
  useEffect(() => {
    if (!endpoint) return;
    const next = draftFrom(endpoint);
    if (!same(next, base)) {
      setDraft((d) => (same(d, base) ? next : d));
      setBase(next);
    }
  }, [endpoint, base]);

  const creating = !endpoint;
  const errors = validateEndpoint(draft, creating);
  const dirty = creating || !same(draft, base);
  const set = <K extends keyof EndpointDraft>(k: K, v: EndpointDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const err = (k: keyof EndpointDraft) => (showErrors ? errors[k] : undefined);

  const guard = useSaveGuard();
  // One idempotency key per new-endpoint form, so a retry after a lost answer cannot make a second endpoint.
  const [creator] = useState(webhookCreator);
  const save = useMutation({
    // Sent now or failed now, never paused for the network: a held save would replay on reconnect over
    // edits made since, or after the author discarded the draft and left.
    networkMode: "always",
    scope: saveScope("webhook", endpoint?.id),
    mutationFn: async ({ draft: sent, press }: { draft: EndpointDraft; press: number }) => {
      guard.check(press);
      const input = toInput(sent, !endpoint);
      return endpoint ? api.webhooks.update(endpoint.id, input) : creator.create(input);
    },
    onSuccess: (saved, { draft: sent }) => {
      void client.invalidateQueries({ queryKey: qk.webhooks.list });
      setShowErrors(false);
      if (endpoint) {
        // Before the cache update, so the "changed elsewhere" effect already sees the saved base.
        const d = draftFrom(saved);
        setBase(d);
        // Edits made while the save was in flight stay in the form.
        setDraft((current) => keepNewerEdits(current, sent, d));
        client.setQueryData(qk.webhooks.detail(saved.id), saved);
      } else {
        const { secret: plain, secretShown, ...view } = saved as CreatedWebhook;
        client.setQueryData(qk.webhooks.detail(saved.id), view);
        // Only for the form that is moving on to show it. After Discard the author chose not to see it,
        // and it is not kept for a later visit; they can rotate the secret to get one.
        if (!guard.closed.current) {
          if (plain) stashSecret(saved.id, plain);
          // A retry answered with the endpoint an earlier attempt made. A pasted secret is still the one typed here
          // (the server replays only for the same one); a generated one went only to the lost answer.
          else if (secretShown === false) {
            const pasted = toInput(sent, true).secret;
            if (pasted) stashSecret(saved.id, pasted);
            else stashSecretNotShown(saved.id);
          }
        }
      }
    },
    onError: () => guard.failed(),
  });
  // Rotate and Delete confirmed offline wait for the connection; Cancel, closing or leaving the page takes them back
  // (see lib/takeBack.ts). A rotation is recorded as in flight only once it is actually sent.
  const rotate = useDiscardableMutation({
    mutationFn: async (at: { userId: string; endpointId: string; flight?: number }) => {
      at.flight = beginRotation(at.endpointId);
      const r = await api.webhooks.rotateSecret(at.endpointId);
      // A 2xx without a usable secret means the rotation probably committed but its only copy was lost.
      if (typeof r?.secret !== "string" || !r.secret) throw new Error("The server answered without the new secret.");
      return r;
    },
    onSuccess: (r, at) => {
      if (at.flight === undefined) return;
      void client.invalidateQueries({ queryKey: qk.webhooks.detail(at.endpointId) });
      const here = live.current.mounted && live.current.userId === at.userId && live.current.endpointId === at.endpointId;
      const generation = endRotation(at.userId, at.endpointId, at.flight, here ? "shown" : "unseen");
      if (!here) return;
      setShown(generation === null ? null : { userId: at.userId, endpointId: at.endpointId, value: r.secret, generation });
      setSecretNotShown(false);
      setConfirm(null);
    },
    onError: (e, at) => {
      if (at.flight === undefined) return;
      // A definite refusal leaves the old secret in force. Otherwise the server may hold a secret nobody has seen.
      const unknown = rotateOutcome(e) === "unknown";
      if (unknown) void client.invalidateQueries({ queryKey: qk.webhooks.detail(at.endpointId) });
      endRotation(at.userId, at.endpointId, at.flight, unknown ? "unknown" : "refused");
    },
  });
  // The secret shown and used for signing: none while a rotate is in flight or after it may have replaced it.
  // Also none while any rotation of this endpoint from this tab is unanswered, even one started from an earlier visit.
  const usable =
    !!endpoint && !!shown && shown.userId === userId && shown.endpointId === endpoint.id && known.pending === 0 && !known.doubt && shown.generation === known.generation;
  const secret = usable ? shown.value : undefined;
  const { leaving, dialog } = useUnsavedChanges(
    !same(draft, base) || (rotate.isPending && !rotate.isPaused),
    rotate.isPending && !rotate.isPaused
      ? "The secret is still being rotated. If you leave now, the new secret can't be shown and you will have to rotate it again."
      : "Your unsaved endpoint changes will be lost.",
  );
  const remove = useDiscardableMutation({
    mutationFn: (_: void) => api.webhooks.remove(endpoint!.id),
    onSuccess: () => {
      client.removeQueries({ queryKey: qk.webhooks.detail(endpoint!.id) });
      client.setQueryData<List<PublicWebhookEndpoint>>(qk.webhooks.list, (list) => list && ({ ...list, items: list.items.filter((item) => item.id !== endpoint!.id) }));
      void client.invalidateQueries({ queryKey: qk.webhooks.list });
      toast.success(`Deleted “${endpoint!.name}”.`);
      // Only from the confirmation that is still on screen: someone who left meanwhile is not pulled back.
      if (!removeGuard.shown.current) return;
      leaving.current = true;
      void navigate({ to: "/webhooks" });
    },
    // While the confirmation is open the error is shown there.
    onError: (err) => {
      if (!removeGuard.shown.current) toast.error(`“${endpoint!.name}” was not deleted. ${errorMessage(err)}`);
    },
  });
  const closeConfirm = () => setConfirm(null);
  const rotateGuard = useTakeBack(confirm === "rotate", [rotate], closeConfirm);
  const removeGuard = useTakeBack(confirm === "delete", [remove], closeConfirm);
  const test = useMutation({
    mutationFn: async ({ secret }: { secret: string | undefined; signedAs?: { userId: string; endpointId: string; generation: number } }) => {
      const key = `test-${crypto.randomUUID()}`;
      const body = JSON.stringify({ id: key, event: "botyard.test", sentAt: new Date().toISOString() });
      // Standard Webhooks signs its webhook-id, which is then also the key.
      const headers = await signatureHeaders(endpoint!.signature, secret, body, undefined, key);
      const keyHeader = idempotencyHeader(endpoint!.signature, endpoint!.idempotency);
      if (keyHeader) headers[keyHeader] = key;
      return api.hooks.send(endpoint!.id, body, headers);
    },
    onSuccess: (ack) => {
      void client.invalidateQueries({ queryKey: qk.webhooks.deliveries(endpoint!.id) });
      toast.success(ack.status === "duplicate" ? "Sent. The server saw it as a duplicate." : "Test delivery accepted.");
    },
    onError: (e, sent) => {
      // Refused for its signature: the secret it was signed with is stale (rotated elsewhere, or by a rotate whose answer was lost).
      if (sent.signedAs && isSignatureRejected(e)) markSecretRejected(sent.signedAs.userId, sent.signedAs.endpointId, sent.signedAs.generation);
      toast.error(errorMessage(e));
    },
  });

  const submit = () => {
    setShowErrors(true);
    if (Object.keys(errors).length === 0) {
      const press = guard.press(creating);
      if (press === undefined) return;
      // A save that answers after the author left neither toasts nor pulls them back to the endpoint.
      save.mutate({ draft, press }, {
        onSuccess: (saved) => {
          if (guard.closed.current) return;
          if (endpoint) {
            toast.success("Endpoint saved.");
            return;
          }
          toast.success("Endpoint created.");
          leaving.current = true;
          void navigate({ to: "/webhooks/$endpointId", params: { endpointId: saved.id } });
        },
      });
    }
  };
  // New endpoints follow each sender's convention for the key until you pick one yourself.
  const chooseScheme = (s: Scheme) =>
    setDraft((d) => ({
      ...d,
      scheme: s,
      ...(creating && !keyTouched ? (s === "stripe" ? { keySource: "json-path" as const, jsonPath: "id" } : { keySource: "header" as const, jsonPath: "" }) : {}),
    }));
  const canTest = !!endpoint && endpoint.enabled && (endpoint.signature.scheme === "none" || !!secret);
  const openRotate = () => {
    if (!rotate.isPending) rotate.reset();
    setConfirm("rotate");
  };
  // Unsigned endpoints are admin-only (403 `forbidden_field`); a member keeps seeing "None" only on one an admin set up.
  const schemes = SCHEMES.filter((x) => x.key !== "none" || isAdmin || endpoint?.signature.scheme === "none");
  const routineList = routines.data?.items ?? [];

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-y-auto bg-ground">
      <PageHeader
        title={endpoint ? endpoint.name : "New webhook endpoint"}
        subtitle={endpoint ? <span className="font-mono">{endpoint.id} · created {formatDate(endpoint.createdAt, { style: "short" })}</span> : "Other services post to its URL"}
        leading={<BackToList to="/webhooks" label="All endpoints" />}
        actions={
          <>
            {endpoint && (
              <Pill tone={endpoint.enabled ? "ready" : "idle"} dot={endpoint.enabled ? true : "hollow"} className="max-shell:hidden">
                {endpoint.enabled ? "Receiving" : "Disabled"}
              </Pill>
            )}
            <ActionHint reason={!dirty && "No changes"}>
              <Button variant="primary" loading={save.isPending} disabled={!dirty} onClick={submit}>
                {endpoint ? "Save" : "Create"}
              </Button>
            </ActionHint>
          </>
        }
      />
      <div className="flex w-full max-w-[1120px] flex-col gap-5 p-4 shell:p-6">
        {endpoint && owner.othersItem && <OthersItemNote creator={owner.creator} kind="endpoint" />}
        {endpoint && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Button loading={test.isPending} disabled={!canTest} aria-describedby={canTest ? undefined : "test-delivery-hint"} onClick={() => test.mutate({ secret, signedAs: secret ? { userId, endpointId: shown!.endpointId, generation: shown!.generation } : undefined })}>
              Send test delivery
            </Button>
            {!canTest && (
              <span id="test-delivery-hint" className="text-[12px] text-subtle">
                {!endpoint.enabled
                  ? "Enable the endpoint to send a test delivery."
                  : known.pending > 0
                    ? "Wait for the secret rotation to finish."
                    : "Rotate the signing secret to sign a test delivery."}
              </span>
            )}
          </div>
        )}
        {secret && <SecretOnce secret={secret} onDismiss={() => setShown(null)} />}
        {secretNotShown && !secret && endpoint?.signature.scheme !== "none" && !rotate.isPending && known.pending === 0 && !known.doubt && <SecretNotShown onRotate={openRotate} />}
        {endpoint?.signature.scheme !== "none" && !rotate.isPending && (known.pending > 0 || known.doubt) && (
          <SecretNotCurrent reason={known.pending > 0 ? "pending" : known.doubt!} onRotate={openRotate} />
        )}
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
          className="flex flex-col gap-5"
        >
          <Panel title="Endpoint">
            <div className="grid grid-cols-1 gap-x-6 gap-y-5 min-[1000px]:grid-cols-2">
              <Field label="Name" error={err("name")}>
                {({ id, describedBy, invalid }) => (
                  <Input id={id} maxLength={80} placeholder="GitHub releases" aria-describedby={describedBy} aria-invalid={invalid || undefined} value={draft.name} onChange={(e) => set("name", e.target.value)} />
                )}
              </Field>
              {endpoint ? (
                <div className="flex flex-col gap-2">
                  <Field label="Endpoint URL">
                    {({ id }) => (
                      <span className="flex gap-2">
                        <Input id={id} readOnly className="font-mono text-[13px]" value={endpoint.url} onFocus={(e) => e.currentTarget.select()} />
                        <CopyButton value={endpoint.url} label="endpoint URL" className="h-9" />
                      </span>
                    )}
                  </Field>
                  <PublicUrlWarning url={endpoint.url} isAdmin={isAdmin} />
                </div>
              ) : (
                <Field label="Signing secret (optional)" error={err("secret")} hint="Paste the secret the sender shows you, or leave empty to have one generated.">
                  {({ id, describedBy, invalid }) => (
                    <Input id={id} type="password" autoComplete="new-password" className="font-mono" aria-describedby={describedBy} aria-invalid={invalid || undefined} value={draft.secret} onChange={(e) => set("secret", e.target.value)} />
                  )}
                </Field>
              )}

              <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
                <legend className="mb-1.5 p-0 text-[13px] font-medium">Signature scheme</legend>
                <Segmented name="scheme" value={draft.scheme} onChange={chooseScheme} options={schemes.map((s) => [s.key, s.label])} />
                <span className="text-[12px] text-subtle">{SCHEMES.find((s) => s.key === draft.scheme)?.help}</span>
                {draft.scheme === "none" && (
                  <p role="alert" className="m-0 flex items-start gap-2 rounded-control border border-danger bg-surface px-3 py-2.5 text-[13px]">
                    <Icon.Alert size={16} className="mt-0.5 shrink-0 text-danger" />
                    <span>
                      <strong className="font-semibold">Anyone who knows the URL can make the bot act.</strong> The request body goes straight into the bot's prompt, and
                      the bot runs with its tools and computer. Use a signature unless the sender cannot sign.
                    </span>
                  </p>
                )}
                {!isAdmin && <span className="text-[12px] text-subtle">Endpoints without a signature can only be set up by an admin.</span>}
                {draft.scheme === "hmac-sha256" && (
                  <Field label="Signature header" error={err("sigHeader")} hint="Leave empty for X-Signature.">
                    {({ id, describedBy, invalid }) => (
                      <Input id={id} className="font-mono" placeholder="X-Signature" aria-describedby={describedBy} aria-invalid={invalid || undefined} value={draft.sigHeader} onChange={(e) => set("sigHeader", e.target.value)} />
                    )}
                  </Field>
                )}
                {(draft.scheme === "stripe" || draft.scheme === "standard-webhooks") && (
                  <Field label="Timestamp tolerance" error={err("toleranceSeconds")} hint="Reject signatures older than this, so a captured request can't be replayed later.">
                    {({ id, describedBy, invalid }) => (
                      <DurationInput id={id} describedBy={describedBy} invalid={invalid} units={["seconds", "minutes"]} value={draft.toleranceSeconds} onChange={(v) => set("toleranceSeconds", v)} />
                    )}
                  </Field>
                )}
                {endpoint && endpoint.signature.scheme !== "none" && (
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[13px]">
                    <span className="text-subtle">{endpoint.hasSecret ? "Secret is set. It is shown only when created or rotated." : "No secret is set."}</span>
                    <Button size="sm" loading={rotate.isPending} onClick={openRotate}>
                      Rotate secret
                    </Button>
                  </div>
                )}
              </fieldset>

              <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
                <legend className="mb-1.5 p-0 text-[13px] font-medium">Target</legend>
                <Segmented
                  name="target"
                  value={draft.targetType}
                  onChange={(v) => set("targetType", v)}
                  options={[
                    ["routine", "A routine"],
                    ["bot", "A bot with a prompt"],
                  ]}
                />
                {draft.targetType === "routine" ? (
                  <Field label="Routine" error={err("routineId")}>
                    {({ id, describedBy, invalid }) => (
                      <Select id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} value={draft.routineId} onChange={(e) => set("routineId", e.target.value)}>
                        <option value="">{routineList.length ? "Pick a routine" : "No routines yet"}</option>
                        {routineList.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                ) : (
                  <>
                    <Field label="Bot" error={err("botId")}>
                      {({ id, describedBy, invalid }) => (
                        <Select id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} value={draft.botId} onChange={(e) => set("botId", e.target.value)}>
                          <option value="">Pick a bot</option>
                          {activeBots(bots, [base.botId, draft.botId]).map((b) => (
                            <option key={b.id} value={b.id}>
                              {b.name}
                              {b.archived ? " (archived)" : ""}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                    <Field
                      label="Prompt template"
                      error={err("promptTemplate")}
                      hint={
                        <>
                          <code className="font-mono">{"{{payload}}"}</code> is the request body; <code className="font-mono">{"{{payload.path}}"}</code> is one field of it.
                        </>
                      }
                    >
                      {({ id, describedBy, invalid }) => (
                        <Textarea id={id} rows={4} className="font-mono text-[13px]" aria-describedby={describedBy} aria-invalid={invalid || undefined} value={draft.promptTemplate} onChange={(e) => set("promptTemplate", e.target.value)} />
                      )}
                    </Field>
                    <Switch
                      label="Post results to the creator’s chat with this bot"
                      checked={draft.postToChat}
                      onChange={(v) => set("postToChat", v)}
                    />
                  </>
                )}
                {draft.targetType === "routine" && (
                  <Link to="/routines/new" className="self-start text-[13px]">
                    New routine
                  </Link>
                )}
              </fieldset>

              <Field label="Attempts" error={err("maxAttempts")} hint="If processing fails it is retried with growing delays, up to this many tries in total.">
                {({ id, describedBy, invalid }) => (
                  <Input
                    id={id}
                    inputMode="numeric"
                    className="!w-[120px] font-mono"
                    aria-describedby={describedBy}
                    aria-invalid={invalid || undefined}
                    value={Number.isNaN(draft.maxAttempts) ? "" : String(draft.maxAttempts)}
                    onChange={(e) => set("maxAttempts", /^\d+$/.test(e.target.value) ? Number(e.target.value) : NaN)}
                  />
                )}
              </Field>
              <div className="flex items-start justify-between gap-3 self-end">
                <span className="flex flex-col">
                  <span className="text-[13px] font-medium">Enabled</span>
                  <span className="text-[12px] text-subtle">A disabled endpoint answers 404 and stores nothing.</span>
                </span>
                <Switch aria-label="Enabled" checked={draft.enabled} onChange={(v) => set("enabled", v)} />
              </div>
            </div>
          </Panel>

          {/* Deliveries sit right under the endpoint (as in the design): they are what you come back to check. */}
          {endpoint && <Deliveries endpointId={endpoint.id} othersItem={owner.othersItem} />}
          <Panel title="Idempotency">
            <p className="m-0 max-w-[80ch] text-[13px]">
              Senders retry when they don't hear back in time, so the same event can arrive more than once. Each request carries a key that
              identifies the event. The first request with a key is stored and processed; any later request with the same key, within the
              time below, is answered with the first one's status and is <strong>not processed again</strong>, so the routine runs once per
              event. Those repeats are counted on the delivery as duplicates. On an endpoint signed with HMAC or GitHub, a body that was
              already accepted is also a duplicate within that time, whatever key it carries, so a copied request cannot be replayed.
            </p>
            <div className="grid grid-cols-1 gap-x-6 gap-y-5 min-[1000px]:grid-cols-2">
              <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
                <legend className="mb-1.5 p-0 text-[13px] font-medium">Key from</legend>
                <Segmented<KeySource>
                  name="keysource"
                  value={draft.keySource}
                  onChange={(v) => (setKeyTouched(true), set("keySource", v))}
                  options={[
                    ["header", "Header"],
                    ["json-path", "JSON path"],
                    ["body-hash", "Body hash"],
                  ]}
                />
                {draft.keySource === "header" && (
                  <Field label="Header name" error={err("keyHeader")} hint="If a request has no such header, the body hash is used.">
                    {({ id, describedBy, invalid }) => (
                      <Input
                        id={id}
                        className="font-mono"
                        placeholder={draft.scheme === "github" ? "X-GitHub-Delivery" : draft.scheme === "standard-webhooks" ? "webhook-id" : "Idempotency-Key"}
                        aria-describedby={describedBy}
                        aria-invalid={invalid || undefined}
                        value={draft.keyHeader}
                        onChange={(e) => set("keyHeader", e.target.value)}
                      />
                    )}
                  </Field>
                )}
                {draft.keySource === "json-path" && (
                  <Field label="Path in the JSON body" hint="Dotted, e.g. id or data.object.id. If it is missing, the body hash is used.">
                    {({ id, describedBy }) => <Input id={id} className="font-mono" placeholder="id" aria-describedby={describedBy} value={draft.jsonPath} onChange={(e) => set("jsonPath", e.target.value)} />}
                  </Field>
                )}
                {draft.keySource === "body-hash" && <span className="text-[12px] text-subtle">Byte-identical bodies count as the same event.</span>}
              </fieldset>
              <Field label="Remember keys for" error={err("ttlSeconds")} hint="A repeat after this is treated as a new event.">
                {({ id, describedBy, invalid }) => (
                  <DurationInput id={id} describedBy={describedBy} invalid={invalid} units={["minutes", "hours", "days"]} value={draft.ttlSeconds} onChange={(v) => set("ttlSeconds", v)} />
                )}
              </Field>
            </div>
          </Panel>

          <Panel title="Approvals">
            {draft.targetType === "routine" ? (
              <p className="m-0 max-w-[80ch] text-[13px] text-subtle">
                This endpoint triggers a routine, so approval timing and timeout behavior are controlled by the target routine&rsquo;s Approvals settings.
                Webhook-triggered routine runs automatically default to Guarded approval protection against untrusted payloads.
              </p>
            ) : (
              <>
                <p className="m-0 max-w-[80ch] text-[13px] text-subtle">
                  Webhook payloads come from outside Botyard. Guarded mode requires your approval before running shell commands,
                  messaging other bots, or using MCP tools — even when the bot allows them in interactive chats.
                </p>
                <div className="grid grid-cols-1 gap-x-6 gap-y-4 min-[1000px]:grid-cols-2">
                  <Field label="When a tool needs approval">
                    {({ id }) => (
                      <Select id={id} value={draft.approvalMode} onChange={(e) => set("approvalMode", e.target.value as ApprovalMode)}>
                        <option value="pause">Pause and notify me</option>
                        <option value="deny">Deny automatically</option>
                      </Select>
                    )}
                  </Field>
                  <Field label="Approval profile" hint="Defaults to the bot's settings (auto-approve unless rules require approval). Guarded and Strict add approval gates for external payloads.">
                    {({ id, describedBy }) => (
                      <Select id={id} aria-describedby={describedBy} value={draft.approvalProfile} onChange={(e) => set("approvalProfile", e.target.value as ApprovalProfile)}>
                        <option value="bot_default">Use bot defaults (auto-approve)</option>
                        <option value="guarded">Guarded (ask for shell, writes, bot messaging &amp; MCP)</option>
                        <option value="strict">Strict (ask for all side-effecting tools)</option>
                      </Select>
                    )}
                  </Field>
                  {draft.approvalMode === "pause" && (
                    <>
                      <Field label="Wait for approval up to" error={err("approvalTtlSeconds")}>
                        {({ id, describedBy, invalid }) => (
                          <DurationInput
                            id={id}
                            describedBy={describedBy}
                            invalid={invalid}
                            units={["minutes", "hours", "days"]}
                            value={draft.approvalTtlSeconds}
                            onChange={(v) => set("approvalTtlSeconds", v)}
                          />
                        )}
                      </Field>
                      <Field label="When approval expires">
                        {({ id }) => (
                          <Select id={id} value={draft.approvalTimeoutAction} onChange={(e) => set("approvalTimeoutAction", e.target.value as ApprovalTimeoutAction)}>
                            <option value="fail">Fail the delivery</option>
                            <option value="continue">Deny the tool and continue</option>
                          </Select>
                        )}
                      </Field>
                    </>
                  )}
                </div>
              </>
            )}
          </Panel>

          {(save.error || (showErrors && Object.keys(errors).length > 0)) && (
            <p role="alert" className="m-0 text-[13px] text-danger">
              {save.error ? errorMessage(save.error) : "Fix the highlighted fields to save."}
            </p>
          )}
        </form>

        {endpoint && (
          <Panel title="Test it">
            <CurlExample url={endpoint.url} signature={endpoint.signature} idempotency={endpoint.idempotency} secret={secret} />
          </Panel>
        )}
        {endpoint && (
          <div className="flex justify-end">
            <Button variant="danger" onClick={() => setConfirm("delete")}>
              Delete endpoint
            </Button>
          </div>
        )}
      </div>

      {endpoint && (
        <Dialog
          open={confirm === "rotate"}
          onClose={rotateGuard.close}
          title="Rotate the signing secret?"
          description="A new secret is made and shown once. Requests signed with the old one are rejected from now on, so update the sender right away."
          footer={
            <>
              <Button variant="ghost" disabled={rotateGuard.sending} onClick={rotateGuard.close}>
                Cancel
              </Button>
              <Button variant="danger" loading={rotate.isPending} onClick={() => rotateGuard.once(() => rotate.mutate({ userId, endpointId: endpoint.id }))}>
                {rotate.error && rotateOutcome(rotate.error) === "unknown" ? "Rotate again" : "Rotate"}
              </Button>
            </>
          }
        >
          {rotate.isPaused ? (
            <p role="status" className="m-0 text-[13px] text-subtle">
              You're offline. The secret will be rotated when you're back online. Cancel to keep the current one.
            </p>
          ) : !rotate.error ? (
            <p className="m-0 text-[13px]">The old secret stops working immediately.</p>
          ) : rotateOutcome(rotate.error) === "not-rotated" ? (
            <p role="alert" className="m-0 text-[13px] text-danger">
              {errorMessage(rotate.error)} The secret was not changed{known.doubt || known.pending > 0 ? " by this attempt." : ", so the current one keeps working."}
            </p>
          ) : (
            <p role="alert" className="m-0 text-[13px] text-danger">
              {errorMessage(rotate.error)} The secret may have been rotated before the answer was lost, so treat the old secret as no longer
              working. Rotate again to get a new secret you can see and use.
            </p>
          )}
        </Dialog>
      )}
      {endpoint && (
        <Dialog
          open={confirm === "delete"}
          onClose={removeGuard.close}
          title={`Delete “${endpoint.name}”?`}
          description="Its URL stops accepting requests and its delivery history is no longer shown."
          footer={
            <>
              <Button variant="ghost" disabled={removeGuard.sending} onClick={removeGuard.close}>
                Cancel
              </Button>
              <Button variant="danger" loading={remove.isPending} onClick={() => removeGuard.once(() => remove.mutate())}>
                Delete
              </Button>
            </>
          }
        >
          {remove.isPaused ? (
            <p role="status" className="m-0 text-[13px] text-subtle">
              You're offline. “{endpoint.name}” will be deleted when you're back online. Cancel to keep it.
            </p>
          ) : remove.error ? <p role="alert" className="m-0 text-[13px] text-danger">{errorMessage(remove.error)}</p> : <p className="m-0 text-[13px]">This can't be undone.</p>}
        </Dialog>
      )}
      {dialog}
    </main>
  );
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-4 rounded-panel border border-line bg-surface p-5 max-shell:p-4">
      <SectionLabel>{title}</SectionLabel>
      {children}
    </section>
  );
}

function Segmented<V extends string>({ name, value, onChange, options }: { name: string; value: V; onChange: (v: V) => void; options: [V, string][] }) {
  return (
    <div className="flex flex-wrap gap-2">
      {options.map(([v, label]) => (
        <label
          key={v}
          className={cn(
            "flex h-9 cursor-pointer items-center gap-2 rounded-control border px-3 text-[13px] touch-target",
            value === v ? "border-accent bg-sunken font-medium" : "border-line",
          )}
        >
          <input type="radio" name={name} className="accent-(--accent)" checked={value === v} onChange={() => onChange(v)} />
          {label}
        </label>
      ))}
    </div>
  );
}

/** Shown instead of a secret when the one this page knew may no longer be the endpoint's. */
function SecretNotCurrent({ reason, onRotate }: { reason: "pending" | "unknown" | "rejected"; onRotate: () => void }) {
  if (reason === "pending") {
    return (
      <section role="region" aria-label="Signing secret needs rotating" className="flex flex-col gap-2 rounded-panel border border-line bg-surface p-4">
        <div className="flex items-start gap-2">
          <Icon.Alert size={18} className="mt-0.5 shrink-0 text-subtle" />
          <div className="flex flex-col gap-0.5">
            <strong className="text-[14px] font-semibold">A secret rotation is still waiting for an answer</strong>
            <span className="text-[13px] text-subtle">
              It was started earlier from this tab. Until it answers, no secret on this page is used, because it may replace any secret shown before.
            </span>
          </div>
        </div>
      </section>
    );
  }
  return (
    <section role="region" aria-label="Signing secret needs rotating" className="flex flex-col gap-2 rounded-panel border border-danger bg-surface p-4">
      <div className="flex items-start gap-2">
        <Icon.Alert size={18} className="mt-0.5 shrink-0 text-danger" />
        <div className="flex flex-col gap-0.5">
          <strong className="text-[14px] font-semibold">{reason === "unknown" ? "The secret may have changed" : "The secret shown here is no longer current"}</strong>
          <span className="text-[13px] text-subtle">
            {reason === "unknown"
              ? "The last rotation's answer was lost, so the server may already hold a new secret that was never shown. Requests signed with an earlier secret may be rejected."
              : "A test signed with it was rejected, so the secret was probably rotated elsewhere."}{" "}
            Rotate again to get a secret you can see, then update the sender.
          </span>
        </div>
      </div>
      <Button size="sm" className="self-end" onClick={onRotate}>
        Rotate again
      </Button>
    </section>
  );
}

/** Shown on a new endpoint whose create was answered as a retry: its secret went only to the earlier, lost answer. */
function SecretNotShown({ onRotate }: { onRotate: () => void }) {
  return (
    <section role="region" aria-label="Signing secret not shown" className="flex flex-col gap-2 rounded-panel border border-danger bg-surface p-4">
      <div className="flex items-start gap-2">
        <Icon.Alert size={18} className="mt-0.5 shrink-0 text-danger" />
        <div className="flex flex-col gap-0.5">
          <strong className="text-[14px] font-semibold">The signing secret can't be shown</strong>
          <span className="text-[13px] text-subtle">
            An earlier attempt created this endpoint, but its answer was lost, and the secret is only ever shown in that answer. Rotate the
            secret to get one you can copy, then give it to the sender.
          </span>
        </div>
      </div>
      <Button size="sm" className="self-end" onClick={onRotate}>
        Rotate secret
      </Button>
    </section>
  );
}

/** The plain secret, shown once after create or rotate. */
export function SecretOnce({ secret, onDismiss }: { secret: string; onDismiss: () => void }) {
  return (
    <section role="region" aria-label="New signing secret" className="flex flex-col gap-2 rounded-panel border border-accent bg-surface p-4">
      <div className="flex items-start gap-2">
        <Icon.Shield size={18} className="mt-0.5 shrink-0 text-accent" />
        <div className="flex flex-col gap-0.5">
          <strong className="text-[14px] font-semibold">Copy the signing secret now</strong>
          <span className="text-[13px] text-subtle">It will not be shown again. If you lose it, rotate it to get a new one.</span>
        </div>
      </div>
      <div className="flex gap-2">
        <label htmlFor="secret-once" className="sr-only">
          Signing secret
        </label>
        <Input id="secret-once" readOnly className="font-mono" value={secret} onFocus={(e) => e.currentTarget.select()} />
        <CopyButton value={secret} label="signing secret" className="h-9" />
      </div>
      <Button size="sm" variant="ghost" className="self-end" onClick={onDismiss}>
        I've saved it
      </Button>
    </section>
  );
}
