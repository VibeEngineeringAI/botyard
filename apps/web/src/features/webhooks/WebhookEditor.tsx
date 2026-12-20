import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { PublicWebhookEndpoint } from "@botyard/core";
import { api, errorMessage, type List } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, Dialog, Field, Icon, Input, PageHeader, Pill, SectionLabel, Select, Switch, Textarea, useToast } from "../../ui/index.ts";
import { ActionHint } from "../settings/ActionHint.tsx";
import { useUnsavedChanges } from "../settings/useUnsavedChanges.tsx";
import { CopyButton } from "../../ui/CopyButton.tsx";
import { DurationInput } from "../../ui/DurationInput.tsx";
import { useBotMap } from "../computers/hooks.ts";
import { BackToList } from "../routines/AutomationColumn.tsx";
import { DetailQueryState } from "../routines/DetailQueryState.tsx";
import { keepNewerEdits, SaveCancelled, SaveSuperseded, useEditorClosed, withUnsaved } from "../routines/saveGuard.ts";
import { CurlExample } from "./CurlExample.tsx";
import { Deliveries } from "./Deliveries.tsx";
import { SCHEMES, draftFrom, forgetSecret, peekSecret, stashSecret, toInput, unsavedFields, validateEndpoint, type EndpointDraft, type KeySource, type Scheme } from "./model.ts";
import { idempotencyHeader, signatureHeaders } from "./signing.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { OthersItemNote, useOwnership } from "../routines/ownership.tsx";
import { activeBots } from "../bots/archive.tsx";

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

/** /webhooks/new */
export function NewWebhookPage() {
  return <WebhookEditor />;
}

const same = (a: EndpointDraft, b: EndpointDraft) => JSON.stringify(a) === JSON.stringify(b);

export function WebhookEditor({ endpoint }: { endpoint?: PublicWebhookEndpoint }) {
  const client = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const { bots } = useBotMap();
  const routines = useQuery({ queryKey: qk.routines.list, queryFn: api.routines.list });
  const [draft, setDraft] = useState(() => draftFrom(endpoint));
  const [base, setBase] = useState(() => draftFrom(endpoint));
  const [showErrors, setShowErrors] = useState(false);
  // The plain secret, only right after create or rotate. Never stored anywhere else.
  const [secret, setSecret] = useState<string | undefined>(() => (endpoint ? peekSecret(endpoint.id) : undefined));
  const [confirm, setConfirm] = useState<"rotate" | "delete" | null>(null);
  const [keyTouched, setKeyTouched] = useState(false);
  const { isAdmin } = useViewer();
  const owner = useOwnership(endpoint?.createdBy, !!endpoint);
  useEffect(() => {
    if (endpoint) forgetSecret(endpoint.id);
  }, [endpoint]);
  // A newer copy of the endpoint arrived (someone else's change, or this form's own save reaching the
  // cache): take its values for every field this form has not edited. Only a new copy triggers this, not a
  // `base` change, so a save's answer is never undone by the copy still showing.
  const merged = useRef(endpoint);
  useEffect(() => {
    if (!endpoint || endpoint === merged.current) return;
    merged.current = endpoint;
    const next = draftFrom(endpoint);
    const unsaved = unsavedFields(endpoint);
    setDraft((d) => keepNewerEdits(d, base, next, unsaved));
    setBase(withUnsaved(next, base, unsaved));
  }, [endpoint, base]);

  const creating = !endpoint;
  const errors = validateEndpoint(draft, creating);
  const dirty = creating || !same(draft, base);
  const { leaving, dialog } = useUnsavedChanges(!same(draft, base), "Your unsaved endpoint changes will be lost.");
  const set = <K extends keyof EndpointDraft>(k: K, v: EndpointDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const err = (k: keyof EndpointDraft) => (showErrors ? errors[k] : undefined);

  const closed = useEditorClosed();
  const lastSubmit = useRef(0);
  const formId = useId();
  const save = useMutation({
    // Sent now or failed now, never paused for the network: a held save would replay on reconnect over
    // edits made since, or after the author discarded the draft and left.
    networkMode: "always",
    // One save of an endpoint at a time, in the order pressed, so an earlier save can't land after a later one.
    // A new endpoint's form has its own scope, so a create discarded while on the wire holds up no other form.
    scope: { id: endpoint ? `webhook-save:${endpoint.id}` : `webhook-create:${formId}` },
    mutationFn: async ({ draft: sent, submit: n }: { draft: EndpointDraft; submit: number }) => {
      if (closed.current) throw new SaveCancelled();
      // Still waiting its turn when a newer save was pressed: that one carries the latest draft.
      if (n !== lastSubmit.current) throw new SaveSuperseded();
      const input = toInput(sent, !endpoint);
      return endpoint ? api.webhooks.update(endpoint.id, input) : api.webhooks.create(input);
    },
    onSuccess: (saved, { draft: sent }) => {
      void client.invalidateQueries({ queryKey: qk.webhooks.list });
      setShowErrors(false);
      if (endpoint) {
        // Before the cache update, so the "changed elsewhere" effect already sees the saved base.
        const d = draftFrom(saved);
        const unsaved = unsavedFields(saved);
        setBase(withUnsaved(d, sent, unsaved));
        setDraft((current) => keepNewerEdits(current, sent, d, unsaved));
        client.setQueryData(qk.webhooks.detail(saved.id), saved);
      } else {
        // Kept even if the author has left: the endpoint exists, and this is the only time its secret is shown.
        const { secret: plain, ...view } = saved as typeof saved & { secret?: string };
        client.setQueryData(qk.webhooks.detail(saved.id), view);
        if (plain) stashSecret(saved.id, plain);
      }
    },
  });
  const rotate = useMutation({
    mutationFn: () => api.webhooks.rotateSecret(endpoint!.id),
    onSuccess: (r) => {
      setSecret(r.secret);
      setConfirm(null);
      void client.invalidateQueries({ queryKey: qk.webhooks.detail(endpoint!.id) });
    },
  });
  const remove = useMutation({
    mutationFn: () => api.webhooks.remove(endpoint!.id),
    onSuccess: () => {
      client.removeQueries({ queryKey: qk.webhooks.detail(endpoint!.id) });
      client.setQueryData<List<PublicWebhookEndpoint>>(qk.webhooks.list, (list) => list && ({ ...list, items: list.items.filter((item) => item.id !== endpoint!.id) }));
      void client.invalidateQueries({ queryKey: qk.webhooks.list });
      toast.success(`Deleted “${endpoint!.name}”.`);
      leaving.current = true;
      void navigate({ to: "/webhooks" });
    },
  });
  const test = useMutation({
    mutationFn: async () => {
      const key = `test-${crypto.randomUUID()}`;
      const body = JSON.stringify({ id: key, event: "botyard.test", sentAt: new Date().toISOString() });
      const headers = await signatureHeaders(endpoint!.signature, secret, body);
      const keyHeader = idempotencyHeader(endpoint!.signature, endpoint!.idempotency);
      if (keyHeader) headers[keyHeader] = key;
      return api.hooks.send(endpoint!.id, body, headers);
    },
    onSuccess: (ack) => {
      void client.invalidateQueries({ queryKey: qk.webhooks.deliveries(endpoint!.id) });
      toast.success(ack.status === "duplicate" ? "Sent. The server saw it as a duplicate." : "Test delivery accepted.");
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const created = !endpoint && (save.isPending || save.isSuccess);
  const submit = () => {
    setShowErrors(true);
    // A second Create while the first is on its way, or after it answered and before the endpoint's page
    // opens, would make a second endpoint.
    if (created) return;
    if (Object.keys(errors).length === 0) {
      // A save that answers after the author left neither toasts nor pulls them back to the endpoint.
      save.mutate({ draft, submit: ++lastSubmit.current }, {
        onSuccess: (saved) => {
          if (closed.current) return;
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
  // Unsigned endpoints are admin-only (403 `forbidden_field`); a member keeps seeing "None" only on one an admin set up.
  const schemes = SCHEMES.filter((x) => x.key !== "none" || isAdmin || endpoint?.signature.scheme === "none");
  const routineList = routines.data?.items ?? [];

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-y-auto bg-ground">
      <PageHeader
        title={endpoint ? endpoint.name : "New webhook endpoint"}
        subtitle={endpoint ? <span className="font-mono">{endpoint.id} · created {new Date(endpoint.createdAt).toLocaleDateString(undefined, { day: "numeric", month: "short" })}</span> : "Other services post to its URL"}
        leading={<BackToList to="/webhooks" label="All endpoints" />}
        actions={
          <>
            {endpoint && (
              <Pill tone={endpoint.enabled ? "ready" : "idle"} dot={endpoint.enabled ? true : "hollow"} className="max-shell:hidden">
                {endpoint.enabled ? "Receiving" : "Disabled"}
              </Pill>
            )}
            <ActionHint reason={!dirty && "No changes"}>
              <Button variant="primary" loading={save.isPending || created} disabled={!dirty} onClick={submit}>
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
            <Button loading={test.isPending} disabled={!canTest} aria-describedby={canTest ? undefined : "test-delivery-hint"} onClick={() => test.mutate()}>
              Send test delivery
            </Button>
            {!canTest && (
              <span id="test-delivery-hint" className="text-[12px] text-subtle">
                {endpoint.enabled ? "Rotate the signing secret to sign a test delivery." : "Enable the endpoint to send a test delivery."}
              </span>
            )}
          </div>
        )}
        {secret && <SecretOnce secret={secret} onDismiss={() => setSecret(undefined)} />}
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
                <Field label="Endpoint URL">
                  {({ id }) => (
                    <span className="flex gap-2">
                      <Input id={id} readOnly className="font-mono text-[13px]" value={endpoint.url} onFocus={(e) => e.currentTarget.select()} />
                      <CopyButton value={endpoint.url} label="endpoint URL" className="h-9" />
                    </span>
                  )}
                </Field>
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
                {draft.scheme === "stripe" && (
                  <Field label="Timestamp tolerance" error={err("toleranceSeconds")} hint="Reject signatures older than this, so a captured request can't be replayed later.">
                    {({ id, describedBy, invalid }) => (
                      <DurationInput id={id} describedBy={describedBy} invalid={invalid} units={["seconds", "minutes"]} value={draft.toleranceSeconds} onChange={(v) => set("toleranceSeconds", v)} />
                    )}
                  </Field>
                )}
                {endpoint && endpoint.signature.scheme !== "none" && (
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[13px]">
                    <span className="text-subtle">{endpoint.hasSecret ? "Secret is set. It is shown only when created or rotated." : "No secret is set."}</span>
                    <Button size="sm" onClick={() => setConfirm("rotate")}>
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
                        placeholder={draft.scheme === "github" ? "X-GitHub-Delivery" : "Idempotency-Key"}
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
          onClose={() => setConfirm(null)}
          title="Rotate the signing secret?"
          description="A new secret is made and shown once. Requests signed with the old one are rejected from now on, so update the sender right away."
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirm(null)}>
                Cancel
              </Button>
              <Button variant="danger" loading={rotate.isPending} onClick={() => rotate.mutate()}>
                Rotate
              </Button>
            </>
          }
        >
          {rotate.error ? <p role="alert" className="m-0 text-[13px] text-danger">{errorMessage(rotate.error)}</p> : <p className="m-0 text-[13px]">The old secret stops working immediately.</p>}
        </Dialog>
      )}
      {endpoint && (
        <Dialog
          open={confirm === "delete"}
          onClose={() => setConfirm(null)}
          title={`Delete “${endpoint.name}”?`}
          description="Its URL stops accepting requests and its delivery history is no longer shown."
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirm(null)}>
                Cancel
              </Button>
              <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate()}>
                Delete
              </Button>
            </>
          }
        >
          {remove.error ? <p role="alert" className="m-0 text-[13px] text-danger">{errorMessage(remove.error)}</p> : <p className="m-0 text-[13px]">This can't be undone.</p>}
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
