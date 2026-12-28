import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, useRouter } from "@tanstack/react-router";
import { useEffect, useState, type FormEvent } from "react";
import { api, ApiError, errorMessage } from "../../lib/api.ts";
import { Button, ErrorState, Field, Input, ListSkeleton } from "../../ui/index.ts";
import { AuthLayout, FormNotice } from "./AuthLayout.tsx";
import { ServerAddress } from "./ServerAddress.tsx";
import { OriginNotice } from "./OriginNotice.tsx";
import { isForbiddenOrigin } from "../../lib/publicAddress.ts";
import { qk } from "../../lib/queryKeys.ts";
import { withinSession } from "../../lib/session.ts";
import { completeSignIn, signInError } from "./session.ts";
import { useAuthConfig } from "./SignInPage.tsx";

export const MIN_PASSWORD = 10;

/**
 * The setup code from a `#code=…` fragment, as in the link the server prints
 * next to the code. A fragment never reaches a server or proxy. Anything that
 * does not look like a code is ignored.
 */
function codeFromFragment(hash: string): string {
  const code = new URLSearchParams(hash.replace(/^#/, "")).get("code")?.trim() ?? "";
  return /^[A-Za-z0-9-]{1,64}$/.test(code) ? code : "";
}

/** /setup: creates the first admin with the one-time code the server printed in its log. */
export function SetupPage() {
  const config = useAuthConfig();
  const client = useQueryClient();
  const router = useRouter();
  const [prefilledCode] = useState(() => codeFromFragment(router.state.location.hash));
  const [alreadySetUp, setAlreadySetUp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const setup = useMutation({
    mutationFn: (input: Parameters<typeof api.auth.setup>[0]) => withinSession(() => api.auth.setup(input)),
    onSuccess: (result) => {
      completeSignIn(client, result);
      router.history.replace("/chats");
    },
    onError: (err) => {
      const done = err instanceof ApiError && err.code === "setup_done";
      setAlreadySetUp(done);
      setError(done ? null : signInError(err, "That setup code isn't right. Copy it again from the server log."));
      // So sign-in no longer sends this tab back here.
      if (done) void client.invalidateQueries({ queryKey: qk.auth.config });
    },
  });

  // Take the code out of the address bar, so it is not left in history or shared by accident.
  useEffect(() => {
    const { hash, pathname, searchStr } = router.state.location;
    if (hash) router.history.replace(pathname + searchStr, router.history.location.state);
  }, [router]);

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
  // Stays to say why when setup turned out to be done already.
  if (!config.data.setupRequired && !setup.isPending && !setup.isSuccess && !alreadySetUp) return <Navigate to="/sign-in" replace />;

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
      {alreadySetUp && <AlreadySetUp />}
      <form className="flex flex-col gap-4" onSubmit={onSubmit} aria-label="Create the first admin">
        <div className="flex flex-col gap-2">
          <Field
            label="Setup code"
            hint={
              prefilledCode
                ? "Filled in from the link in the server log."
                : "The server prints a new code in its log each time it starts. Codes from its last few starts work."
            }
          >
            {({ id, describedBy }) => (
              <Input
                id={id}
                aria-describedby={describedBy}
                name="code"
                className="font-mono"
                autoComplete="one-time-code"
                spellCheck={false}
                defaultValue={prefilledCode}
                required
                autoFocus={!prefilledCode}
              />
            )}
          </Field>
          <FindCodeHelp />
        </div>
        <Field label="Your name">
          {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} name="name" autoComplete="name" maxLength={80} required autoFocus={Boolean(prefilledCode)} />}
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

/** Shown when someone else finished setup first, or this tab was opened before setup was done. */
function AlreadySetUp() {
  return (
    <div role="alert" className="flex flex-col gap-2 rounded-control border border-line bg-sunken px-3 py-2 text-[13px] text-ink">
      <p className="m-0">This workspace is already set up. Sign in with your account.</p>
      <Link to="/sign-in" className="self-start font-medium">
        Sign in
      </Link>
    </div>
  );
}

const commandClass = "block overflow-x-auto whitespace-pre rounded-control bg-sunken px-2 py-1 font-mono text-[12px] text-ink";

/** How to read the code from the server's log, for each way of running it. */
function FindCodeHelp() {
  return (
    <details className="text-[12px] text-subtle">
      <summary className="cursor-pointer">Where do I find it?</summary>
      <div className="mt-2 flex flex-col gap-2">
        <p className="m-0">
          Look in the server's log for "setup code". Next to the code is a link that fills it in for you. Restarting the server prints a new code.
        </p>
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          <li className="flex flex-col gap-1">
            Docker Compose:
            <code className={commandClass}>docker compose logs botyard | grep -i "setup code"</code>
          </li>
          <li className="flex flex-col gap-1">
            Kubernetes:
            <code className={commandClass}>kubectl -n &lt;ns&gt; logs deploy/botyard-server | grep -i "setup code"</code>
          </li>
          <li>
            From source: the terminal running <code className="font-mono text-ink">pnpm dev</code>.
          </li>
        </ul>
      </div>
    </details>
  );
}
