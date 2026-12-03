import { useMutation, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useRef, useState, type FormEvent } from "react";
import { DEFAULT_TIME_FORMAT, type AuthConfig, type PublicUser, type TimeFormat } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { assertCurrentSession, beginSignOut, captureSession, endSession, isCurrentSession, isSessionChanged, SessionChangedError, withinSession } from "../../lib/session.ts";
import { clearDrafts } from "../auth/session.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { useAuthConfig } from "../auth/SignInPage.tsx";
import { Button, Card, Field, Icon, Input, PageHeader, Pill, SectionLabel, Select, useToast } from "../../ui/index.ts";
import { formatDate, formatDateTime, formatTime, localTimeZone, setTimeFormat, useTime } from "../../lib/time.ts";
import { DeviceSettings } from "../settings/DeviceSettings.tsx";
import { endDevicePush } from "./devicePush.ts";
import { PersonAvatar } from "./PersonAvatar.tsx";
import { NotificationChannelsCard } from "./NotificationChannelsCard.tsx";
import { PICTURE_ACCEPT, preparePicture } from "./picture.ts";
import { accountSignIn, SignInCheck, signInOf, type SignIn } from "./signIn.tsx";

const MIN_PASSWORD = 10;

/** What each role may do, as the server enforces it. */
const ROLES: Record<PublicUser["role"], { label: string; summary: string; can: string[]; cannot?: string }> = {
  admin: {
    label: "Admin",
    summary: "You manage this workspace.",
    can: [
      "Add and remove people and change their roles.",
      "Set up model providers, models and the rules that pick a model for each task.",
      "See how every turn was routed and what it cost, but not the text of other people's chats.",
      "Change, stop or remove any bot, routine, webhook or install.",
    ],
  },
  member: {
    label: "Member",
    summary: "You can use everything in Botyard. Admins manage the workspace.",
    can: [
      "Chat with every bot, on your own or in group chats.",
      "Create bots, routines, webhooks and installs, and manage the ones you created.",
      "Use the bots' computers.",
    ],
    cannot: "Only admins choose the models bots use, manage people, and turn on unsigned webhooks or tools that run on the server.",
  },
};

const longDate = (ts: number) => formatDate(ts, { style: "long" });
const dateAndTime = (ts: number) => formatDateTime(ts, { year: true });

/** /account. The signed-in person's own page: who they are, what their role allows, their name, password and sessions. */
export function AccountPage() {
  const { user } = useViewer();
  const config = useAuthConfig();
  const signIn = signInOf(config.data);
  return (
    <main className="flex min-w-0 flex-1 flex-col bg-ground">
      <PageHeader title="Account" subtitle="Only you and admins see this." />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* Keyed by person so nothing typed or pending for one account carries over to the next. */}
        <div key={user.id} className="mx-auto flex w-full max-w-[880px] flex-col gap-4 p-4 pb-10 shell:p-6">
          <ProfileCard user={user} />
          <AccessCard user={user} signIn={signIn} checking={config.isPending} />
          <NotificationChannelsCard email={user.email} />
          <PreferencesCard user={user} />
          <section id="device" aria-label="This device" className="scroll-mt-4">
            <DeviceSettings />
          </section>
          <div className="grid gap-4 wide:grid-cols-2">
            <NameCard user={user} />
            <PasswordCard user={user} config={config} signIn={signIn} />
          </div>
          <SignOutCard user={user} />
        </div>
      </div>
    </main>
  );
}

function RolePill({ role }: { role: PublicUser["role"] }) {
  return <Pill tone={role === "admin" ? "accent" : "neutral"}>{ROLES[role].label}</Pill>;
}

function ProfileCard({ user }: { user: PublicUser }) {
  const toast = useToast();
  const setMe = useSetMe();
  const input = useRef<HTMLInputElement>(null);
  const upload = useMutation({
    mutationFn: (file: File) =>
      withinSession(async (session) => {
        const image = await preparePicture(file, session.signal);
        // Never upload one person's pick to whoever signed in while it was being prepared.
        assertCurrentSession(session);
        return api.auth.setPicture(image);
      }),
    onSuccess: (u) => {
      setMe(u);
      toast.success("Picture saved.");
    },
    onError: (err) => isSessionChanged(err) || toast.error(errorMessage(err)),
  });
  const remove = useMutation({
    mutationFn: () => withinSession(() => api.auth.removePicture()),
    onSuccess: (u) => {
      setMe(u);
      toast.success("Picture removed.");
    },
    onError: (err) => isSessionChanged(err) || toast.error(errorMessage(err)),
  });
  return (
    <Card className="flex flex-wrap items-center gap-4 p-4 shell:p-5">
      <PersonAvatar user={user} own size="xl" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="m-0 truncate font-display text-[20px] font-semibold leading-tight">{user.name}</h2>
          <RolePill role={user.role} />
        </div>
        <span className="truncate text-[13px] text-subtle">{user.email}</span>
      </div>
      <div className="flex basis-full flex-wrap items-center gap-2 sm:basis-auto">
        <input
          ref={input}
          type="file"
          accept={PICTURE_ACCEPT}
          aria-label="Picture file"
          className="sr-only"
          tabIndex={-1}
          onChange={(e) => {
            const file = e.target.files?.[0];
            // Clear the field so picking the same file again still counts as a change.
            e.target.value = "";
            if (file) upload.mutate(file);
          }}
        />
        <Button loading={upload.isPending} disabled={remove.isPending} onClick={() => input.current?.click()}>
          {user.picture ? "Change picture" : "Add a picture"}
        </Button>
        {user.picture && (
          <Button variant="ghost" loading={remove.isPending} disabled={upload.isPending} onClick={() => remove.mutate()}>
            Remove
          </Button>
        )}
      </div>
    </Card>
  );
}

function waysToSignIn(user: PublicUser, signIn: SignIn | null, checking: boolean): string {
  if (signIn) return accountSignIn(user, signIn).ways;
  if (checking) return "Checking…";
  // The server's options are unknown: say what the account itself has.
  return [user.hasPassword ? "Password" : null, user.oidc ? "Single sign-on" : null].filter(Boolean).join(" and ") || "Not set up yet";
}

function AccessCard({ user, signIn, checking }: { user: PublicUser; signIn: SignIn | null; checking: boolean }) {
  useTime(); // the dates below follow the time-format preference
  const role = ROLES[user.role];
  const facts: [string, string][] = [
    ["Signs in with", waysToSignIn(user, signIn, checking)],
    ["Joined", longDate(user.createdAt)],
    ["Last signed in", user.lastLoginAt ? dateAndTime(user.lastLoginAt) : "Never"],
  ];
  return (
    <Card className="grid gap-5 p-4 shell:p-5 wide:grid-cols-[minmax(0,1fr)_260px]">
      <section aria-labelledby="account-role" className="flex flex-col gap-3">
        <SectionLabel as="h3">
          <span id="account-role">Your role</span>
        </SectionLabel>
        <p className="m-0 text-[14px]">
          <strong className="font-semibold">{role.label}.</strong> {role.summary}
        </p>
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-[13px]">
          {role.can.map((line) => (
            <li key={line} className="flex items-start gap-2">
              <Icon.Check size={14} className="mt-[3px] shrink-0 text-subtle" />
              <span>{line}</span>
            </li>
          ))}
        </ul>
        {role.cannot && <p className="m-0 text-[13px] text-subtle">{role.cannot}</p>}
        <p className="m-0 text-[12px] text-subtle">{user.role === "admin" ? "Roles are changed in Admin → Workspace, under Users." : "An admin can change your role."}</p>
      </section>
      <dl className="m-0 flex flex-col gap-3 border-t border-line pt-4 text-[13px] wide:border-l wide:border-t-0 wide:pl-5 wide:pt-0">
        {facts.map(([label, value]) => (
          <div key={label} className="flex flex-col gap-0.5">
            <dt className="text-subtle">{label}</dt>
            <dd className="m-0">{value}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

/** Stores an answer about the signed-in person, unless someone else is signed in by now. */
function useSetMe() {
  const client = useQueryClient();
  return (user: PublicUser) => client.setQueryData<PublicUser>(qk.auth.me, (current) => (current && current.id !== user.id ? current : user));
}

/** 3:45 PM on an arbitrary day, to show what each choice looks like. */
const SAMPLE = new Date(2026, 11, 1, 15, 45).getTime();
const TIME_FORMAT_CHOICES: { value: TimeFormat; label: string }[] = [
  { value: "12h", label: `12-hour (default), ${formatTime(SAMPLE, { format: "12h" })}` },
  { value: "24h", label: `24-hour, ${formatTime(SAMPLE, { format: "24h" })}` },
  { value: "auto", label: `Follow this browser's language, ${formatTime(SAMPLE, { format: "auto" })}` },
];

/** Display preferences stored with the account, so they follow the person to every device. */
function PreferencesCard({ user }: { user: PublicUser }) {
  const toast = useToast();
  const setMe = useSetMe();
  const saved = user.preferences?.timeFormat ?? DEFAULT_TIME_FORMAT;
  const save = useMutation({
    mutationFn: (timeFormat: TimeFormat) => withinSession(() => api.auth.updateMe({ preferences: { timeFormat } })),
    // Shown at once; put back if the server refuses it.
    onMutate: (timeFormat) => setTimeFormat(timeFormat),
    onSuccess: (u) => {
      setMe(u);
      toast.success("Time format saved.");
    },
    onError: (err) => {
      setTimeFormat(saved);
      if (!isSessionChanged(err)) toast.error(errorMessage(err));
    },
  });
  const shown = save.isPending && save.variables ? save.variables : saved;
  return (
    <Card className="flex flex-col gap-4 p-4">
      <SectionLabel as="h3">Preferences</SectionLabel>
      <Field label="Time format" hint={`Times are shown in your time zone, ${localTimeZone()}. This is saved with your account, so it applies on every device.`}>
        {({ id, describedBy }) => (
          <Select id={id} aria-describedby={describedBy} value={shown} disabled={save.isPending} onChange={(e) => save.mutate(e.target.value as TimeFormat)}>
            {TIME_FORMAT_CHOICES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </Select>
        )}
      </Field>
    </Card>
  );
}

function NameCard({ user }: { user: PublicUser }) {
  const toast = useToast();
  const setMe = useSetMe();
  const [name, setName] = useState(user.name);
  const save = useMutation({
    mutationFn: (value: string) => withinSession(() => api.auth.updateMe({ name: value })),
    onSuccess: (u) => {
      setMe(u);
      toast.success("Name saved.");
    },
    onError: (err) => isSessionChanged(err) || toast.error(errorMessage(err)),
  });
  const trimmed = name.trim();
  return (
    <Card className="flex flex-col gap-4 p-4">
      <SectionLabel as="h3">Name</SectionLabel>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (trimmed) save.mutate(trimmed);
        }}
      >
        <Field label="Name" hint="How you appear to bots and other people in group chats.">
          {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} value={name} maxLength={80} autoComplete="name" onChange={(e) => setName(e.target.value)} />}
        </Field>
        <Field label="Email" hint="The address you sign in with. It can't be changed.">
          {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} value={user.email} readOnly className="text-subtle" />}
        </Field>
        <div>
          <Button type="submit" variant="primary" loading={save.isPending} disabled={!trimmed || trimmed === user.name}>
            Save name
          </Button>
        </div>
      </form>
    </Card>
  );
}

function PasswordCard({ user, config, signIn }: { user: PublicUser; config: UseQueryResult<AuthConfig>; signIn: SignIn | null }) {
  if (!signIn) {
    return (
      <Card className="flex flex-col gap-3 p-4">
        <SectionLabel as="h3">Password</SectionLabel>
        <SignInCheck config={config} />
      </Card>
    );
  }
  if (!user.hasPassword) {
    // The server refuses to let an account without a password give itself one (PATCH /api/auth/me
    // answers no_password); only an admin can set it, and only password sign-in would use it.
    const { status, action } = accountSignIn(user, signIn).noPassword;
    return (
      <Card className="flex flex-col gap-3 p-4">
        <SectionLabel as="h3">Password</SectionLabel>
        <p className="m-0 text-[13px]">{status}</p>
        <p className="m-0 text-[13px] text-subtle">{action}</p>
      </Card>
    );
  }
  const sso = signIn.sso ?? "single sign-on";
  return <ChangePasswordCard localOff={!signIn.password} sso={sso} />;
}

function ChangePasswordCard({ localOff, sso }: { localOff: boolean; sso: string }) {
  const toast = useToast();
  const setMe = useSetMe();
  const [error, setError] = useState<string | null>(null);
  const change = useMutation({
    mutationFn: (input: { currentPassword?: string; newPassword: string }) => withinSession(() => api.auth.updateMe(input)),
    onSuccess: (u) => {
      setMe(u);
      toast.success("Password changed. Your other sessions were signed out.");
    },
    onError: (err) => isSessionChanged(err) || setError(errorMessage(err)),
  });

  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const currentPassword = String(data.get("currentPassword") ?? "");
    const newPassword = String(data.get("newPassword") ?? "");
    const confirm = String(data.get("confirmPassword") ?? "");
    setError(null);
    if (newPassword.length < MIN_PASSWORD) return setError(`Use at least ${MIN_PASSWORD} characters for the new password.`);
    if (newPassword !== confirm) return setError("The new passwords don't match.");
    // Passwords stay in the fields and this one request, never in React state.
    change.mutate({ currentPassword, newPassword }, { onSuccess: () => form.reset() });
  };

  return (
    <Card className="flex flex-col gap-4 p-4">
      <SectionLabel as="h3">Password</SectionLabel>
      {localOff && <p className="m-0 text-[13px] text-subtle">This server only allows signing in with {sso} right now, so your password isn't used to sign in.</p>}
      <form className="flex flex-col gap-4" onSubmit={onSubmit} aria-label="Change password">
        {error && (
          <p role="alert" className="m-0 text-[13px] text-danger">
            {error}
          </p>
        )}
        <Field label="Current password">
          {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} name="currentPassword" type="password" autoComplete="current-password" required />}
        </Field>
        <Field label="New password" hint={`At least ${MIN_PASSWORD} characters.`}>
          {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} name="newPassword" type="password" autoComplete="new-password" required />}
        </Field>
        <Field label="Repeat new password">
          {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} name="confirmPassword" type="password" autoComplete="new-password" required />}
        </Field>
        <div>
          <Button type="submit" variant="primary" loading={change.isPending}>
            Change password
          </Button>
        </div>
      </form>
    </Card>
  );
}

function SignOutCard({ user }: { user: PublicUser }) {
  const toast = useToast();
  const signOut = useMutation({
    mutationFn: async (everywhere: boolean) => {
      const session = captureSession();
      const done = beginSignOut();
      try {
        // While still signed in: this browser stops receiving this person's approvals. Signing out goes ahead
        // whether or not that worked; the next person to sign in here drops the subscription too (AuthGate).
        await endDevicePush({ server: session.server, userId: user.id }, () => isCurrentSession(session)).catch(() => undefined);
        // That took a moment: if someone else signed in meanwhile, the sign-out below would be theirs.
        assertCurrentSession(session);
        try {
          await (everywhere ? api.auth.logoutAll() : api.auth.logout());
        } catch (err) {
          throw isCurrentSession(session) ? err : new SessionChangedError();
        }
        // This account's drafts on this server, even when the answer comes after someone else signed in.
        clearDrafts({ server: session.server, userId: user.id });
        // Ends this session only if it is still the one here (the event stream may have ended it first).
        endSession("signed-out", session);
      } finally {
        done();
      }
    },
    onError: (err) => isSessionChanged(err) || toast.error(`Couldn't sign out: ${errorMessage(err)}`),
  });
  const pending = signOut.isPending ? signOut.variables : undefined;
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="m-0 text-[13px] text-subtle">Signing out ends your session on this device.</p>
        <Button variant="danger" loading={pending === false} disabled={signOut.isPending} onClick={() => signOut.mutate(false)}>
          Sign out
        </Button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
        <p className="m-0 text-[13px] text-subtle">Lost a phone or signed in somewhere you shouldn't have? This ends every session of your account, on every device, including this one.</p>
        <Button variant="secondary" loading={pending === true} disabled={signOut.isPending} onClick={() => signOut.mutate(true)}>
          Sign out everywhere
        </Button>
      </div>
    </Card>
  );
}
