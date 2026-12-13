import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Navigate, useRouter } from "@tanstack/react-router";
import { useState, type FormEvent } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { Button, ErrorState, Field, Input, ListSkeleton } from "../../ui/index.ts";
import { AuthLayout, FormNotice } from "./AuthLayout.tsx";
import { ServerAddress } from "./ServerAddress.tsx";
import { OriginNotice } from "./OriginNotice.tsx";
import { isForbiddenOrigin } from "../../lib/publicAddress.ts";
import { withinSession } from "../../lib/session.ts";
import { completeSignIn, signInError } from "./session.ts";
import { useAuthConfig } from "./SignInPage.tsx";

export const MIN_PASSWORD = 10;

/** /setup: creates the first admin with the one-time code the server printed in its log. */
export function SetupPage() {
  const config = useAuthConfig();
  const client = useQueryClient();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const setup = useMutation({
    mutationFn: (input: Parameters<typeof api.auth.setup>[0]) => withinSession(() => api.auth.setup(input)),
    onSuccess: (result) => {
      completeSignIn(client, result);
      router.history.replace("/chats");
    },
    onError: (err) => setError(signInError(err, "That setup code isn't right. Copy it again from the server log.")),
  });

  if (config.isPending) {
    return (
      <AuthLayout title="Set up Botyard">
        <ListSkeleton rows={3} label="Loading" />
      </AuthLayout>
    );
  }
  if (config.error) {
    return (
      <AuthLayout title="Set up Botyard" footer={<ServerAddress />}>
        <ErrorState title="Couldn't reach the server" message={errorMessage(config.error)} onRetry={() => void config.refetch()} />
      </AuthLayout>
    );
  }
  if (!config.data.setupRequired && !setup.isPending && !setup.isSuccess) return <Navigate to="/sign-in" replace />;

  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const password = String(data.get("password") ?? "");
    const passwordInput = form.elements.namedItem("password") as HTMLInputElement | null;
    setError(null);
    if (password.length < MIN_PASSWORD) {
      setPasswordError(`Use at least ${MIN_PASSWORD} characters.`);
      passwordInput?.focus();
      return;
    }
    setPasswordError(null);
    setup.mutate(
      {
        code: String(data.get("code") ?? "").trim(),
        email: String(data.get("email") ?? "").trim(),
        name: String(data.get("name") ?? "").trim(),
        password,
      },
      { onSettled: () => passwordInput && (passwordInput.value = "") },
    );
  };

  return (
    <AuthLayout
      title="Set up Botyard"
      subtitle="Create the first admin account. Admins manage models, people and the server."
      footer={<ServerAddress />}
    >
      <OriginNotice config={config.data} error={setup.error} />
      {error && !isForbiddenOrigin(setup.error) && <FormNotice tone="error">{error}</FormNotice>}
      <form className="flex flex-col gap-4" onSubmit={onSubmit} aria-label="Create the first admin">
        <Field label="Setup code" hint="The server printed a one-time code in its log when it first started.">
          {({ id, describedBy }) => (
            <Input id={id} aria-describedby={describedBy} name="code" className="font-mono" autoComplete="one-time-code" spellCheck={false} required autoFocus />
          )}
        </Field>
        <Field label="Your name">
          {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} name="name" autoComplete="name" maxLength={80} required />}
        </Field>
        <Field label="Email">
          {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} name="email" type="email" autoComplete="username" required />}
        </Field>
        <Field label="Password" hint={`At least ${MIN_PASSWORD} characters.`} error={passwordError}>
          {({ id, describedBy, invalid }) => (
            <Input id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} name="password" type="password" autoComplete="new-password" required />
          )}
        </Field>
        <Button type="submit" variant="primary" className="w-full" loading={setup.isPending}>
          Create admin account
        </Button>
      </form>
    </AuthLayout>
  );
}
