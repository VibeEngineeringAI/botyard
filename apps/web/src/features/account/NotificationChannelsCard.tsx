import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState, type FormEvent } from "react";
import type { NotificationChannelInput, NotificationWebhookFormat, PublicNotificationChannel } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { getApiBaseUrl } from "../../lib/connection.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { Button, Card, Field, Input, Pill, SectionLabel, Select, Switch, useToast } from "../../ui/index.ts";
import {
  classifyWebPushSupport,
  getDevicePushChannelId,
  readWebPushEnvironment,
  setDevicePushChannelId,
  useDevicePushChannelId,
} from "./webPush.ts";

type NewKind = "webhook" | "email" | "web-push";

const DEFAULT_GRACE_DELAY: Record<NewKind, number> = {
  webhook: 15,
  "web-push": 15,
  email: 60,
};

const WEBHOOK_URL_PLACEHOLDERS: Record<NotificationWebhookFormat, string> = {
  slack: "https://hooks.slack.com/services/T00/B00/XXX",
  discord: "https://discord.com/api/webhooks/123456/token",
  ntfy: "https://ntfy.sh/my-botyard-alerts",
  generic: "https://alerts.example.com/botyard",
};

function validateHttpsUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return "Enter an HTTPS URL.";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return "Webhook URL must start with https://.";
    if (!parsed.hostname) return "Enter a valid HTTPS URL.";
    return undefined;
  } catch {
    return "Enter a valid HTTPS URL.";
  }
}

function parseGraceDelay(raw: string): { value?: number; error?: string } {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { error: "Enter a whole number from 0 to 300 seconds." };
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 0 || value > 300) {
    return { error: "Enter a whole number from 0 to 300 seconds." };
  }
  return { value };
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const output = new Uint8Array(new ArrayBuffer(rawData.length));
  for (let i = 0; i < rawData.length; i++) output[i] = rawData.charCodeAt(i);
  return output;
}

/** /account notification destinations for pending approvals and human takeovers. */
export function NotificationChannelsCard({ email }: { email: string }) {
  const client = useQueryClient();
  const toast = useToast();
  const { user } = useViewer();
  const server = getApiBaseUrl();
  const deviceScope = useMemo(() => ({ server, userId: user.id }), [server, user.id]);
  const thisDeviceChannelId = useDevicePushChannelId(deviceScope);

  const channels = useQuery({
    queryKey: qk.notifications.channels,
    queryFn: api.notifications.channels,
  });

  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<NewKind>("webhook");
  const [name, setName] = useState("");
  const [webhookFormat, setWebhookFormat] = useState<NotificationWebhookFormat>("generic");
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [graceDelay, setGraceDelay] = useState(String(DEFAULT_GRACE_DELAY.webhook));
  const [urlError, setUrlError] = useState<string | null>(null);
  const [graceError, setGraceError] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; message: string }>>({});
  const [, setSupportVersion] = useState(0);

  const resetForm = (nextKind: NewKind = kind) => {
    setName("");
    setUrl("");
    setSecret("");
    setGraceDelay(String(DEFAULT_GRACE_DELAY[nextKind]));
    setUrlError(null);
    setGraceError(null);
  };

  const handleKindChange = (nextKind: NewKind) => {
    const prevDefault = String(DEFAULT_GRACE_DELAY[kind]);
    setKind(nextKind);
    setUrlError(null);
    setGraceError(null);
    if (graceDelay.trim() === "" || graceDelay.trim() === prevDefault) {
      setGraceDelay(String(DEFAULT_GRACE_DELAY[nextKind]));
    }
  };

  const create = useMutation({
    mutationFn: (input: NotificationChannelInput) => api.notifications.createChannel(input),
    onSuccess: () => {
      toast.success("Notification channel added.");
      setAdding(false);
      resetForm();
      void client.invalidateQueries({ queryKey: qk.notifications.channels });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const subscribePush = useMutation({
    mutationFn: async ({
      graceDelaySeconds,
      name: channelName,
      permissionPromise,
    }: {
      graceDelaySeconds: number;
      name: string;
      permissionPromise: Promise<NotificationPermission>;
    }) => {
      const permission = await permissionPromise;
      setSupportVersion((n) => n + 1);
      if (permission !== "granted") {
        throw new Error(
          permission === "denied"
            ? "Notifications are blocked for this site. Allow them in your browser's site settings, then try again."
            : "Notification permission was not granted.",
        );
      }
      const { publicKey } = await api.notifications.vapidKey();
      const expectedKey = urlBase64ToUint8Array(publicKey);
      const existingReg = await navigator.serviceWorker.getRegistration("/");
      if (!existingReg) {
        await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      }
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (sub) {
        const currentKeyBuf = sub.options?.applicationServerKey;
        const currentKey = currentKeyBuf ? new Uint8Array(currentKeyBuf) : null;
        const sameKey =
          currentKey !== null &&
          currentKey.length === expectedKey.length &&
          currentKey.every((byte, i) => byte === expectedKey[i]);
        if (!sameKey) {
          await sub.unsubscribe();
          sub = null;
        }
      }
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: expectedKey,
        });
      }
      const json = sub.toJSON();
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
        throw new Error("Could not read the browser push subscription keys.");
      }
      return api.notifications.createChannel({
        name: channelName,
        kind: "web-push",
        pushSubscription: {
          endpoint: json.endpoint,
          keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
        },
        graceDelaySeconds,
        enabled: true,
      });
    },
    onSuccess: (channel) => {
      // Remembered under the account the server saved it for: after a sign-in in another tab
      // that is not the account this page was opened with.
      setDevicePushChannelId({ server, userId: channel.userId }, channel.id);
      if (channel.userId === user.id) {
        client.setQueryData<{ items: PublicNotificationChannel[] }>(qk.notifications.channels, (prev) => {
          if (!prev) return { items: [channel] };
          const exists = prev.items.some((item) => item.id === channel.id);
          return {
            items: exists ? prev.items.map((item) => (item.id === channel.id ? channel : item)) : [...prev.items, channel],
          };
        });
      }
      toast.success("Browser push notifications enabled.");
      setAdding(false);
      resetForm();
      void client.invalidateQueries({ queryKey: qk.notifications.channels });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => api.notifications.updateChannel(id, { enabled }),
    onSuccess: () => void client.invalidateQueries({ queryKey: qk.notifications.channels }),
    onError: (e) => toast.error(errorMessage(e)),
  });

  const test = useMutation({
    mutationFn: (id: string) => api.notifications.testChannel(id),
    onSuccess: (res, id) => {
      const message = res.ok ? res.message || "Test notification delivered." : res.message || "Test notification failed.";
      setTestResults((prev) => ({ ...prev, [id]: { ok: res.ok, message } }));
      if (res.ok) {
        toast.success(message);
      } else {
        toast.error(message);
        void client.invalidateQueries({ queryKey: qk.notifications.channels });
      }
    },
    onError: (e, id) => {
      const message = errorMessage(e);
      setTestResults((prev) => ({ ...prev, [id]: { ok: false, message } }));
      toast.error(message);
      void client.invalidateQueries({ queryKey: qk.notifications.channels });
    },
  });

  const remove = useMutation({
    mutationFn: async (id: string) => {
      await api.notifications.removeChannel(id);
      // The browser stays subscribed: another account signed in on this browser shares the same
      // subscription, and without a channel nothing is sent to it.
      if (id === getDevicePushChannelId(deviceScope)) setDevicePushChannelId(deviceScope, null);
    },
    onSuccess: (_res, id) => {
      setTestResults((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      toast.success("Notification channel removed.");
      void client.invalidateQueries({ queryKey: qk.notifications.channels });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const supportsSecret = webhookFormat === "generic" || webhookFormat === "ntfy";
  const pushSupport = kind === "web-push" ? classifyWebPushSupport(readWebPushEnvironment()) : null;

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const parsedGrace = parseGraceDelay(graceDelay);
    const nextUrlError = kind === "webhook" ? validateHttpsUrl(url) : undefined;
    setGraceError(parsedGrace.error ?? null);
    setUrlError(nextUrlError ?? null);
    if (parsedGrace.error || nextUrlError || parsedGrace.value === undefined) return;

    if (kind === "web-push") {
      const support = classifyWebPushSupport(readWebPushEnvironment());
      if (!support.supported) {
        setSupportVersion((n) => n + 1);
        toast.error(support.message);
        return;
      }
      // Request permission synchronously inside the tap/submit gesture for iOS Safari.
      let permissionPromise: Promise<NotificationPermission>;
      try {
        permissionPromise = Promise.resolve(window.Notification.requestPermission());
        void permissionPromise.catch(() => {});
      } catch (err) {
        toast.error(errorMessage(err));
        return;
      }
      subscribePush.mutate({
        graceDelaySeconds: parsedGrace.value,
        name: name.trim() || "This browser",
        permissionPromise,
      });
      return;
    }
    if (kind === "email") {
      create.mutate({
        name: name.trim() || "Account email",
        kind: "email",
        graceDelaySeconds: parsedGrace.value,
        enabled: true,
      });
      return;
    }
    create.mutate({
      name: name.trim() || `${webhookFormat} webhook`,
      kind: "webhook",
      webhookFormat,
      url: url.trim(),
      ...(supportsSecret && secret.trim() ? { secret: secret.trim() } : {}),
      graceDelaySeconds: parsedGrace.value,
      enabled: true,
    });
  };

  const items = channels.data?.items ?? [];

  return (
    <Card className="flex flex-col gap-4 p-4 shell:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <SectionLabel as="h3">Approval notifications</SectionLabel>
          <p className="m-0 text-[13px] text-subtle">
            Get notified when a background routine, webhook, or bot pauses for your approval or needs takeover. Notifications link to Botyard and never include raw tool arguments or one-click approve links.
          </p>
        </div>
        {!adding && (
          <Button size="sm" variant="secondary" onClick={() => setAdding(true)}>
            Add channel
          </Button>
        )}
      </div>

      {adding && (
        <form
          noValidate
          onSubmit={handleSubmit}
          className="flex flex-col gap-3 rounded-control border border-line bg-sunken p-3.5"
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Channel type">
              {({ id }) => (
                <Select id={id} value={kind} onChange={(e) => handleKindChange(e.target.value as NewKind)}>
                  <option value="webhook">Webhook (Slack, Discord, ntfy, generic)</option>
                  <option value="email">Email ({email})</option>
                  <option value="web-push">Browser push (this device)</option>
                </Select>
              )}
            </Field>
            <Field label="Name">
              {({ id }) => (
                <Input
                  id={id}
                  maxLength={80}
                  placeholder={kind === "email" ? "Work email" : kind === "web-push" ? "Laptop browser" : "Ops Slack"}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              )}
            </Field>
          </div>

          {kind === "webhook" && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Format">
                {({ id }) => (
                  <Select
                    id={id}
                    value={webhookFormat}
                    onChange={(e) => {
                      setWebhookFormat(e.target.value as NotificationWebhookFormat);
                      setUrlError(null);
                    }}
                  >
                    <option value="generic">Generic JSON</option>
                    <option value="slack">Slack incoming webhook</option>
                    <option value="discord">Discord webhook</option>
                    <option value="ntfy">ntfy</option>
                  </Select>
                )}
              </Field>
              <Field label="HTTPS URL" error={urlError ?? undefined}>
                {({ id, describedBy, invalid }) => (
                  <Input
                    id={id}
                    type="url"
                    aria-describedby={describedBy}
                    aria-invalid={invalid || undefined}
                    placeholder={WEBHOOK_URL_PLACEHOLDERS[webhookFormat]}
                    value={url}
                    onChange={(e) => {
                      setUrl(e.target.value);
                      if (urlError) setUrlError(validateHttpsUrl(e.target.value) ?? null);
                    }}
                  />
                )}
              </Field>
              {supportsSecret && (
                <Field
                  label="Signing secret or token (optional)"
                  hint={
                    webhookFormat === "ntfy"
                      ? "Sent as Bearer authorization header."
                      : "Sent as X-Botyard-Signature-256 HMAC signature."
                  }
                >
                  {({ id, describedBy }) => (
                    <Input
                      id={id}
                      type="password"
                      autoComplete="new-password"
                      aria-describedby={describedBy}
                      value={secret}
                      onChange={(e) => setSecret(e.target.value)}
                    />
                  )}
                </Field>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field
              label="Grace delay (seconds)"
              hint="Wait 0–300 seconds before sending so you can answer in Botyard first."
              error={graceError ?? undefined}
            >
              {({ id, describedBy, invalid }) => (
                <Input
                  id={id}
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={300}
                  step={1}
                  className="font-mono"
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                  value={graceDelay}
                  onChange={(e) => {
                    setGraceDelay(e.target.value);
                    if (graceError) setGraceError(parseGraceDelay(e.target.value).error ?? null);
                  }}
                />
              )}
            </Field>
          </div>

          {kind === "email" && (
            <p className="m-0 text-[12.5px] text-subtle">
              Delivers to your account email (<span className="font-mono">{email}</span>) when SMTP is configured on the server.
            </p>
          )}

          {kind === "web-push" &&
            pushSupport &&
            (pushSupport.supported ? (
              <p className="m-0 text-[12.5px] text-subtle">{pushSupport.message}</p>
            ) : (
              <p
                role={
                  pushSupport.status === "insecure-context" || pushSupport.status === "permission-denied"
                    ? "alert"
                    : "status"
                }
                className={cn(
                  "m-0 rounded-control border px-3 py-2 text-[12.5px]",
                  pushSupport.status === "insecure-context" || pushSupport.status === "permission-denied"
                    ? "border-danger/40 bg-danger/10 text-danger"
                    : "border-line bg-surface text-ink",
                )}
              >
                {pushSupport.message}
              </p>
            ))}

          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              size="sm"
              variant="primary"
              disabled={kind === "web-push" && !pushSupport?.supported}
              loading={create.isPending || subscribePush.isPending}
            >
              {kind === "web-push" ? "Enable push on this device" : "Save channel"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setAdding(false);
                resetForm();
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}

      {channels.isError && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2.5 rounded-control border border-danger/40 bg-danger/10 px-3 py-2 text-[13px] text-danger"
        >
          <span className="min-w-0 flex-1">{errorMessage(channels.error)}</span>
          <Button size="sm" variant="secondary" onClick={() => void channels.refetch()}>
            Retry
          </Button>
        </div>
      )}

      {channels.isPending ? (
        <p className="m-0 text-[13px] text-subtle">Loading notification channels…</p>
      ) : items.length === 0 && !channels.isError ? (
        <p className="m-0 text-[13px] text-subtle">No notification channels configured yet.</p>
      ) : items.length > 0 ? (
        <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
          {items.map((ch) => (
            <ChannelRow
              key={ch.id}
              channel={ch}
              isThisDevice={ch.kind === "web-push" && ch.id === thisDeviceChannelId}
              onToggle={(enabled) => toggle.mutate({ id: ch.id, enabled })}
              onTest={() => test.mutate(ch.id)}
              onRemove={() => remove.mutate(ch.id)}
              toggling={toggle.isPending}
              testing={test.isPending && test.variables === ch.id}
              removing={remove.isPending && remove.variables === ch.id}
              testResult={testResults[ch.id]}
            />
          ))}
        </ul>
      ) : null}
    </Card>
  );
}

function ChannelRow({
  channel,
  isThisDevice,
  onToggle,
  onTest,
  onRemove,
  toggling,
  testing,
  removing,
  testResult,
}: {
  channel: PublicNotificationChannel;
  isThisDevice: boolean;
  onToggle: (enabled: boolean) => void;
  onTest: () => void;
  onRemove: () => void;
  toggling: boolean;
  testing: boolean;
  removing: boolean;
  testResult?: { ok: boolean; message: string };
}) {
  const kindLabel =
    channel.kind === "webhook"
      ? `Webhook (${channel.webhookFormat ?? "generic"})`
      : channel.kind === "web-push"
        ? "Browser push"
        : "Email";
  const delayLabel = channel.graceDelaySeconds === 0 ? "0s delay" : `${channel.graceDelaySeconds}s delay`;
  return (
    <li className="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex min-w-[200px] max-w-full flex-1 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <strong className="truncate text-[14px] font-medium">{channel.name}</strong>
            <Pill tone="neutral">{kindLabel}</Pill>
            {isThisDevice && <Pill tone="accent">This device</Pill>}
          </div>
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] text-subtle">
            <span className="shrink-0 font-mono">{delayLabel}</span>
            {channel.urlHost && (
              <>
                <span aria-hidden="true">·</span>
                <span className="min-w-0 break-all font-mono">{channel.urlHost}</span>
              </>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Switch aria-label={`Enable ${channel.name}`} checked={channel.enabled} disabled={toggling} onChange={onToggle} />
          <Button size="sm" variant="secondary" aria-label={`Test ${channel.name}`} loading={testing} onClick={onTest}>
            Test
          </Button>
          <Button size="sm" variant="ghost" aria-label={`Remove ${channel.name}`} loading={removing} onClick={onRemove}>
            Remove
          </Button>
        </div>
      </div>
      {testResult && (
        <p
          role={testResult.ok ? "status" : "alert"}
          className={cn("m-0 text-[12px]", testResult.ok ? "text-ready" : "text-danger")}
        >
          {testResult.message}
        </p>
      )}
    </li>
  );
}
