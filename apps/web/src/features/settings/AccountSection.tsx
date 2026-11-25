import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import type { PublicUser } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { endSession } from "../../lib/session.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { Button, Card, Field, Input, Pill, SectionLabel, useToast } from "../../ui/index.ts";
import { SettingsSection } from "./SettingsSection.tsx";

const MIN_PASSWORD = 10;

/** The signed-in person's own account: name, password, sign out. */
export function AccountSection() {
  const { user } = useViewer();
  return (
    <SettingsSection id="account" title="Account" description={<>Signed in as <span className="text-ink">{user.email}</span>.</>}>
      <div className="grid gap-4 wide:grid-cols-2">
        <NameCard user={user} />
        <PasswordCard user={user} />
      </div>
      <SignOutCard />
    </SettingsSection>
  );
}

function useSetMe() {
  const client = useQueryClient();
  return (user: PublicUser) => client.setQueryData(qk.auth.me, user);
}

function NameCard({ user }: { user: PublicUser }) {
  const toast = useToast();
  const setMe = useSetMe();
  const [name, setName] = useState(user.name);
  const save = useMutation({
    mutationFn: (value: string) => api.auth.updateMe({ name: value }),
    onSuccess: (u) => {
      setMe(u);
      toast.success("Name saved.");
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
  const trimmed = name.trim();
  return (
    <Card className="flex flex-col gap-4 p-4">
      <div className="flex items-center justify-between gap-2">
        <SectionLabel as="h3">Profile</SectionLabel>
        <Pill tone={user.role === "admin" ? "accent" : "neutral"}>{user.role === "admin" ? "Admin" : "Member"}</Pill>
      </div>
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
        <Field label="Email" hint="Ask an admin to change it.">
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

function PasswordCard({ user }: { user: PublicUser }) {
  const toast = useToast();
  const setMe = useSetMe();
  const [error, setError] = useState<string | null>(null);
  const change = useMutation({
    mutationFn: (input: { currentPassword?: string; newPassword: string }) => api.auth.updateMe(input),
    onSuccess: (u) => {
      setMe(u);
      toast.success(user.hasPassword ? "Password changed." : "Password set.");
    },
    onError: (err) => setError(errorMessage(err)),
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
    change.mutate(user.hasPassword ? { currentPassword, newPassword } : { newPassword }, { onSuccess: () => form.reset() });
  };

  return (
    <Card className="flex flex-col gap-4 p-4">
      <SectionLabel as="h3">Password</SectionLabel>
      {!user.hasPassword && <p className="m-0 text-[13px] text-subtle">You sign in with single sign-on. You can also set a password here.</p>}
      <form className="flex flex-col gap-4" onSubmit={onSubmit} aria-label={user.hasPassword ? "Change password" : "Set a password"}>
        {error && (
          <p role="alert" className="m-0 text-[13px] text-danger">
            {error}
          </p>
        )}
        {user.hasPassword && (
          <Field label="Current password">
            {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} name="currentPassword" type="password" autoComplete="current-password" required />}
          </Field>
        )}
        <Field label="New password" hint={`At least ${MIN_PASSWORD} characters.`}>
          {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} name="newPassword" type="password" autoComplete="new-password" required />}
        </Field>
        <Field label="Repeat new password">
          {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} name="confirmPassword" type="password" autoComplete="new-password" required />}
        </Field>
        <div>
          <Button type="submit" variant="primary" loading={change.isPending}>
            {user.hasPassword ? "Change password" : "Set password"}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function SignOutCard() {
  const toast = useToast();
  const signOut = useMutation({
    mutationFn: api.auth.logout,
    onSuccess: () => endSession("signed-out"),
    onError: (err) => toast.error(`Couldn't sign out: ${errorMessage(err)}`),
  });
  return (
    <Card className="flex flex-wrap items-center justify-between gap-3 p-4">
      <p className="m-0 text-[13px] text-subtle">Signing out ends your session on this device.</p>
      <Button variant="danger" loading={signOut.isPending} onClick={() => signOut.mutate()}>
        Sign out
      </Button>
    </Card>
  );
}
