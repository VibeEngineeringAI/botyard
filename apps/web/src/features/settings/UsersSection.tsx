import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useState } from "react";
import type { AuthConfig, PublicUser, Role, UserInput, UserPatch } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { shortWhen } from "../../lib/format.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { Button, Card, Dialog, Field, Icon, IconButton, Input, ListSkeleton, Menu, Pill, QueryState, Select, useToast, type MenuItem } from "../../ui/index.ts";
import { PersonAvatar } from "../account/PersonAvatar.tsx";
import { SignInCheck, signInOf, type SignIn } from "../account/signIn.tsx";
import { useAuthConfig } from "../auth/SignInPage.tsx";
import { SettingsSection } from "./SettingsSection.tsx";

const MIN_PASSWORD = 10;

export function usersQuery() {
  return { queryKey: qk.users.list, queryFn: api.users.list };
}

/** [admin] People in the workspace: add, change role, disable, reset password, remove. */
export function UsersSection() {
  const users = useQuery(usersQuery());
  const config = useAuthConfig();
  const signIn = signInOf(config.data);
  const [adding, setAdding] = useState(false);
  const [resetting, setResetting] = useState<PublicUser | null>(null);
  const [removing, setRemoving] = useState<PublicUser | null>(null);
  return (
    <SettingsSection
      id="users"
      title="Users"
      description="Admins manage models, people and the server. Members use everything else and never see which models are configured."
      action={
        <Button icon={<Icon.Plus size={14} />} onClick={() => setAdding(true)}>
          Add person
        </Button>
      }
    >
      {config.isError && (
        <Card className="p-4">
          <SignInCheck config={config} />
        </Card>
      )}
      <QueryState query={users} loading={<ListSkeleton rows={3} label="Loading people" />} errorTitle="Couldn't load people">
        {(data) => (
          <Card className="overflow-hidden p-0">
            <ul className="m-0 list-none p-0" aria-label="People">
              {[...data.items]
                .sort((a, b) => a.name.localeCompare(b.name))
                .map((u) => (
                  <UserRow key={u.id} user={u} signIn={signIn} onReset={() => setResetting(u)} onRemove={() => setRemoving(u)} />
                ))}
            </ul>
          </Card>
        )}
      </QueryState>
      {adding && <AddPersonDialog config={config} signIn={signIn} onClose={() => setAdding(false)} />}
      {resetting && <ResetPasswordDialog config={config} signIn={signIn} user={resetting} onClose={() => setResetting(null)} />}
      {removing && <RemovePersonDialog user={removing} onClose={() => setRemoving(null)} />}
    </SettingsSection>
  );
}

function useUpdateUser() {
  const client = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: UserPatch; done: string }) => api.users.update(id, patch),
    onSuccess: (_u, vars) => {
      toast.success(vars.done);
      void client.invalidateQueries({ queryKey: qk.users.all });
    },
    // The server's guard messages ("the last admin cannot be removed") are already plain sentences.
    onError: (err) => toast.error(errorMessage(err)),
  });
}

function UserRow({ user, signIn, onReset, onRemove }: { user: PublicUser; signIn: SignIn | null; onReset: () => void; onRemove: () => void }) {
  const { user: me } = useViewer();
  const update = useUpdateUser();
  const isMe = user.id === me.id;
  const items: MenuItem[] = [
    user.role === "admin"
      ? { label: "Make member", onSelect: () => update.mutate({ id: user.id, patch: { role: "member" }, done: `${user.name} is now a member.` }) }
      : { label: "Make admin", onSelect: () => update.mutate({ id: user.id, patch: { role: "admin" }, done: `${user.name} is now an admin.` }) },
    // A password is only worth setting once the server is known to accept password sign-in.
    ...(!signIn?.password ? [] : [{ label: user.hasPassword ? "Reset password" : "Set password", onSelect: onReset }]),
    user.disabled
      ? { label: "Enable", onSelect: () => update.mutate({ id: user.id, patch: { disabled: false }, done: `${user.name} can sign in again.` }) }
      : { label: "Disable", onSelect: () => update.mutate({ id: user.id, patch: { disabled: true }, done: `${user.name} can no longer sign in. Their routines and webhooks are turned off and stay off if you enable them again.` }), danger: true },
    { label: "Remove", onSelect: onRemove, danger: true },
  ];
  // No password and no single sign-on on this server: the account exists but nobody can sign in to it.
  const stranded = signIn !== null && !user.hasPassword && signIn.sso === null;
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-4 py-3 last:border-b-0">
      <PersonAvatar user={user} own={isMe} cachedOnly />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-center gap-2">
          <strong className="truncate font-semibold">{user.name}</strong>
          {isMe && <span className="text-[12px] text-subtle">(you)</span>}
        </span>
        <span className="truncate text-[13px] text-subtle">{user.email}</span>
        {stranded && !user.disabled && signIn.password && (
          <span className="text-[12px] text-danger">No password, and this server has no single sign-on. Set a password so they can sign in.</span>
        )}
      </div>
      <div className="flex items-center gap-2">
        {user.disabled && (
          <Pill tone="danger" dot>
            Disabled
          </Pill>
        )}
        {stranded && !user.disabled && (
          <Pill tone="danger" dot>
            Can't sign in
          </Pill>
        )}
        <Pill tone={user.role === "admin" ? "accent" : "neutral"}>{user.role === "admin" ? "Admin" : "Member"}</Pill>
        <span className="hidden w-28 text-right text-[12px] text-subtle shell:inline">
          {user.lastLoginAt ? `Signed in ${shortWhen(user.lastLoginAt)}` : "Never signed in"}
        </span>
        {update.isPending && <span role="status" className="text-[12px] text-subtle">Updating…</span>}
        <Menu
          trigger={
            <IconButton label={`Actions for ${user.name}`} size="sm" disabled={update.isPending}>
              <Icon.More size={16} />
            </IconButton>
          }
          items={items}
        />
      </div>
    </li>
  );
}

/**
 * Each dialog below takes back what it started offline when it is cancelled, closed or left (see lib/takeBack.ts). Each
 * is rendered only while open and sends the values as confirmed, so an action already sent from an earlier opening
 * never closes a later one.
 */
function AddPersonDialog({ config, signIn, onClose }: { config: UseQueryResult<AuthConfig>; signIn: SignIn | null; onClose: () => void }) {
  const client = useQueryClient();
  const toast = useToast();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const create = useDiscardableMutation({
    mutationFn: (input: UserInput) => api.users.create(input),
    onSuccess: (u: PublicUser) => {
      toast.success(`${u.name} added.`);
      void client.invalidateQueries({ queryKey: qk.users.all });
      if (guard.shown.current) onClose();
    },
    onError: (err, input) => {
      if (guard.shown.current) setError(errorMessage(err));
      else toast.error(`${input.name} was not added. ${errorMessage(err)}`);
    },
  });
  const guard = useTakeBack(true, [create], onClose);
  // The server creates an account without a password whenever asked; without single sign-on that
  // account could never sign in, so a password is required here. Without password sign-in, one is
  // useless. Until the server's options are known nothing is submitted, since either could be true.
  const askPassword = signIn?.password === true;
  const needPassword = askPassword && signIn.sso === null;
  // A password typed before password sign-in was turned off is hidden now, and must not count.
  const sent = askPassword ? password : "";
  const submit = () => {
    setError(null);
    if (!signIn) return;
    if (!email.trim() || !name.trim()) return setError("Enter an email and a name.");
    if (needPassword && !sent) return setError(`Enter a password of at least ${MIN_PASSWORD} characters. This server has no single sign-on, so it's the only way they can sign in.`);
    if (sent && sent.length < MIN_PASSWORD) {
      return setError(needPassword ? `Use at least ${MIN_PASSWORD} characters for the password.` : `Use at least ${MIN_PASSWORD} characters for the password, or leave it empty.`);
    }
    guard.once(() => create.mutate({ email: email.trim(), name: name.trim(), role, ...(sent ? { password: sent } : {}) }));
  };
  const description = !signIn
    ? "They sign in with this email address. It can't be changed later."
    : !askPassword
      ? `They sign in with ${signIn.sso ?? "single sign-on"}, using this email address. It can't be changed later.`
      : needPassword
        ? "They sign in with this email and the password you set. The email can't be changed later."
        : `They sign in with this email. Leave the password empty if they will only use ${signIn.sso}, which must share this same, verified email address. The email can't be changed later.`;
  return (
    <Dialog
      open
      onClose={guard.close}
      title="Add person"
      description={description}
      onSubmit={submit}
      footer={
        <>
          <Button disabled={guard.sending} onClick={guard.close}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={create.isPending} disabled={!signIn}>
            Add person
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <SignInCheck config={config} />
        {create.isPaused && (
          <p role="status" className="m-0 text-[13px] text-subtle">
            You're offline. {create.variables?.name} will be added when you're back online. Cancel to not add them.
          </p>
        )}
        {error && (
          <p role="alert" className="m-0 text-[13px] text-danger">
            {error}
          </p>
        )}
        {/* What was confirmed is what is sent: the fields are locked while it waits or is on its way. */}
        <fieldset disabled={create.isPending} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
          <Field label="Email">
            {({ id }) => <Input id={id} type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />}
          </Field>
          <Field label="Name">
            {({ id }) => <Input id={id} maxLength={80} autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />}
          </Field>
          <Field label="Role" hint={role === "admin" ? "Can manage models, people and the server." : "Uses chats, bots, computers and routines. Never sees model settings."}>
            {({ id, describedBy }) => (
              <Select id={id} aria-describedby={describedBy} value={role} onChange={(e) => setRole(e.target.value as Role)}>
                <option value="member">Member</option>
                <option value="admin">Admin</option>
              </Select>
            )}
          </Field>
          {askPassword && (
            <Field label={needPassword ? "Password" : "Password (optional)"} hint={`At least ${MIN_PASSWORD} characters. Share it with them privately.`}>
              {({ id, describedBy }) => (
                <Input id={id} aria-describedby={describedBy} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
              )}
            </Field>
          )}
        </fieldset>
      </div>
    </Dialog>
  );
}

function ResetPasswordDialog({ config, signIn, user, onClose }: { config: UseQueryResult<AuthConfig>; signIn: SignIn | null; user: PublicUser; onClose: () => void }) {
  // The dialog stays open while the server's options are refetched; it follows what they say now.
  const allowed = signIn?.password === true;
  const client = useQueryClient();
  const toast = useToast();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const reset = useDiscardableMutation({
    mutationFn: (pw: string) => api.users.update(user.id, { password: pw }),
    onSuccess: () => {
      toast.success(`Password for ${user.name} changed.`);
      void client.invalidateQueries({ queryKey: qk.users.all });
      if (guard.shown.current) onClose();
    },
    onError: (err) => {
      if (guard.shown.current) setError(errorMessage(err));
      else toast.error(`The password for ${user.name} was not changed. ${errorMessage(err)}`);
    },
  });
  const guard = useTakeBack(true, [reset], onClose);
  return (
    <Dialog
      open
      onClose={guard.close}
      title={user.hasPassword ? `Reset password for ${user.name}` : `Set a password for ${user.name}`}
      description={allowed || !signIn ? "Share the new password with them privately." : `This server no longer allows signing in with a password. ${user.name} signs in with ${signIn.sso ?? "single sign-on"}.`}
      onSubmit={() => {
        setError(null);
        if (!allowed) return;
        if (password.length < MIN_PASSWORD) return setError(`Use at least ${MIN_PASSWORD} characters.`);
        guard.once(() => reset.mutate(password));
      }}
      footer={
        <>
          <Button disabled={guard.sending} onClick={guard.close}>
            Cancel
          </Button>
          {(allowed || !signIn) && (
            <Button type="submit" variant="primary" loading={reset.isPending} disabled={!allowed}>
              Save password
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {reset.isPaused && (
          <p role="status" className="m-0 text-[13px] text-subtle">
            You're offline. {user.name}'s password will be changed when you're back online. Cancel to leave it as it is.
          </p>
        )}
        {error && (
          <p role="alert" className="m-0 text-[13px] text-danger">
            {error}
          </p>
        )}
        <SignInCheck config={config} />
        {allowed && (
          <fieldset disabled={reset.isPending} className="m-0 flex min-w-0 flex-col border-0 p-0">
            <Field label="New password" hint={`At least ${MIN_PASSWORD} characters.`}>
              {({ id, describedBy }) => (
                <Input id={id} aria-describedby={describedBy} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
              )}
            </Field>
          </fieldset>
        )}
      </div>
    </Dialog>
  );
}

function RemovePersonDialog({ user, onClose }: { user: PublicUser; onClose: () => void }) {
  const client = useQueryClient();
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const remove = useDiscardableMutation({
    mutationFn: (_: void) => api.users.remove(user.id),
    onSuccess: () => {
      toast.success(`${user.name} removed.`);
      void client.invalidateQueries({ queryKey: qk.users.all });
      if (guard.shown.current) onClose();
    },
    onError: (err) => {
      if (guard.shown.current) setError(errorMessage(err));
      else toast.error(`${user.name} was not removed. ${errorMessage(err)}`);
    },
  });
  const guard = useTakeBack(true, [remove], onClose);
  return (
    <Dialog
      open
      onClose={guard.close}
      title={`Remove ${user.name}?`}
      description="This deletes their account. To keep the account but block sign-in, disable it instead."
      footer={
        <>
          <Button disabled={guard.sending} onClick={guard.close}>
            Cancel
          </Button>
          <Button variant="danger" loading={remove.isPending} onClick={() => guard.once(() => remove.mutate())}>
            Remove
          </Button>
        </>
      }
    >
      {error ? (
        <p role="alert" className="m-0 text-[13px] text-danger">
          {error}
        </p>
      ) : (
        <p className="m-0 text-[13px]">{user.email}</p>
      )}
      {remove.isPaused && (
        <p role="status" className="m-0 mt-3 text-[13px] text-subtle">
          You're offline. {user.name} will be removed when you're back online. Cancel to keep them.
        </p>
      )}
    </Dialog>
  );
}
