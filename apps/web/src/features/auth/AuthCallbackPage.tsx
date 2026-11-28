import { useQueryClient } from "@tanstack/react-query";
import { Link, useRouter, useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import type { LoginResult, PublicUser } from "@botyard/core";
import { api, ApiError } from "../../lib/api.ts";
import { captureSession, isCurrentSession, nextSessionGeneration, setSessionToken } from "../../lib/connection.ts";
import { onSignedOut, SessionChangedError, type SessionTicket } from "../../lib/session.ts";
import { qk } from "../../lib/queryKeys.ts";
import { clearSsoFlow, hasPendingSsoFlow, parseAuthError, takeSsoFlow } from "../../lib/sso.ts";
import { Button, ListSkeleton } from "../../ui/index.ts";
import { AuthLayout, FormNotice } from "./AuthLayout.tsx";
import { clearDrafts, completeSignIn, dropSessionData, signInError } from "./session.ts";
import { ssoFailureSearch } from "./ssoReturn.ts";

export const NOT_STARTED_HERE = "This sign-in link was not started from this device.";

interface Exchange {
  /** The session the exchange was sent from. Its answer belongs to that session only. */
  session: SessionTicket;
  answer: Promise<{ result: LoginResult; redirect: string }>;
}

/**
 * One exchange per code, even if the screen mounts twice (a code is spent
 * after one try, so a repeat only ever replays this tab's own result). The flow's verifier
 * is taken (and forgotten) before the request goes out, so it is used once.
 */
const exchanges = new Map<string, Exchange>();
function exchangeOnce(code: string): Exchange {
  let entry = exchanges.get(code);
  if (!entry) {
    const flow = takeSsoFlow();
    const answer = flow
      ? api.auth.exchange({ code, verifier: flow.verifier }).then((result) => ({ result, redirect: flow.redirect }))
      : Promise.reject(new Error(NOT_STARTED_HERE));
    // Kept until sign-in completes: the screen can remount while the code is still in the address.
    entry = { session: captureSession(), answer };
    exchanges.set(code, entry);
  }
  return entry;
}

/** Who is signed in on this device right now, if anyone. A 401 means nobody. */
async function currentUser(cached: PublicUser | undefined): Promise<PublicUser | null> {
  if (cached) return cached;
  try {
    return await api.auth.me();
  } catch (err) {
    if (err instanceof ApiError && err.isUnauthorized) return null;
    throw err;
  }
}

type Step =
  | { kind: "checking" }
  | { kind: "confirm"; email: string; userId: string }
  | { kind: "exchanging" }
  /** `toApp`: the person may still be signed in, so offer the app (which shows sign-in if they are not). */
  | { kind: "error"; message: string; toApp?: boolean };

/**
 * /auth?code=… — where single sign-on lands in the desktop and mobile apps
 * (`botyard://auth?code=…`). The code is traded only when this device started
 * the flow (see lib/sso.ts), and never replaces a signed-in account without asking.
 */
export function AuthCallbackPage() {
  const search = useSearch({ strict: false }) as { code?: unknown; authError?: unknown };
  const code = typeof search.code === "string" ? search.code : "";
  const authError = parseAuthError(search.authError);
  const client = useQueryClient();
  const router = useRouter();
  // Read once, before the effect below forgets the flow (it can run twice).
  const [failure] = useState(() => (authError ? ssoFailureSearch(authError) : undefined));
  const [step, setStep] = useState<Step>(() => {
    if (authError) return { kind: "checking" };
    if (!code) return { kind: "error", message: "This sign-in link is missing its code. Sign in again." };
    if (!exchanges.has(code) && !hasPendingSsoFlow()) return { kind: "error", message: NOT_STARTED_HERE, toApp: true };
    return { kind: "checking" };
  });

  // A failed sign-in is shown on the sign-in screen, which keeps the page the flow was started for.
  useEffect(() => {
    if (!failure) return;
    clearSsoFlow();
    void router.navigate({ to: "/sign-in", search: failure, replace: true });
  }, [failure, router]);

  // A link that was not started here: drop the code from the address so it is not traded on a reload either.
  useEffect(() => {
    if (step.kind === "error" && code && !exchanges.has(code)) router.history.replace("/auth");
  }, [code, router, step.kind]);

  const exchange = () => {
    setStep({ kind: "exchanging" });
    // A remount reuses the exchange already out, so check the session that sent it, not this screen's.
    const { session, answer } = exchangeOnce(code);
    answer
      .then(({ result, redirect }) => {
        // The server address (or who is signed in) changed meanwhile: this answer is for a session no longer here.
        if (!isCurrentSession(session)) {
          // Never replay this answer later under whatever session is here then.
          exchanges.delete(code);
          throw new SessionChangedError();
        }
        completeSignIn(client, result);
        router.history.replace(redirect);
        // The code has left the address, so its outcome is not needed again. Keeping it would let the
        // same link, delivered a second time, sign this account in without the "switch accounts" question.
        exchanges.delete(code);
      })
      .catch((err: unknown) =>
        setStep({ kind: "error", message: signInError(err, "This sign-in link has expired or was already used. Sign in again.") }),
      );
  };

  useEffect(() => {
    if (step.kind !== "checking" || authError) return;
    let live = true;
    if (exchanges.has(code)) {
      exchange();
      return;
    }
    currentUser(client.getQueryData<PublicUser>(qk.auth.me))
      .then((user) => {
        if (!live) return;
        if (user) setStep({ kind: "confirm", email: user.email, userId: user.id });
        else exchange();
      })
      // Can't tell who is signed in: the exchange would hit the same problem, so let it say so.
      .catch(() => live && exchange());
    return () => {
      live = false;
    };
    // Runs once per code; `exchange` only reads stable values.
  }, [code, step.kind, authError]);

  const signOutAndContinue = async () => {
    // Who is being signed out: read before the step changes (the cache may never have held them on a cold start).
    const leaving = step.kind === "confirm" ? step.userId : client.getQueryData<PublicUser>(qk.auth.me)?.id;
    setStep({ kind: "exchanging" });
    const session = captureSession();
    // A 401 from the logout ends this same session (in lib/api.ts); that counts as signed out, not as a change.
    // The signed-out session that follows is then the one that must still be here afterwards.
    let afterEnd: SessionTicket | null = null;
    const off = onSignedOut((_reason, ended) => {
      if (ended.generation === session.generation) afterEnd = captureSession();
    });
    try {
      await api.auth.logout();
    } catch (err) {
      if (!(err instanceof ApiError && err.isUnauthorized)) {
        setStep({ kind: "error", message: `Couldn't sign you out first: ${signInError(err)}`, toApp: true });
        return;
      }
    } finally {
      off();
    }
    // Someone else signed in, or the server changed, while this waited: not ours to end or replace.
    if (!isCurrentSession(afterEnd ?? session)) {
      exchanges.delete(code);
      setStep({ kind: "error", message: signInError(new SessionChangedError()), toApp: true });
      return;
    }
    const server = session.server;
    setSessionToken(null);
    // Work still running for the account being left must not land in the next one.
    nextSessionGeneration();
    if (leaving) clearDrafts({ server, userId: leaving });
    dropSessionData(client);
    exchange();
  };

  const stay = () => {
    clearSsoFlow();
    router.history.replace("/chats");
  };

  if (step.kind === "confirm") {
    return (
      <AuthLayout title="Switch accounts?">
        <p className="m-0 text-[14px]">
          You are signed in as <strong>{step.email}</strong>. Sign out and continue?
        </p>
        <p className="m-0 text-[13px] text-subtle">Continuing signs this device in to the account you just chose in your browser.</p>
        <div className="flex flex-col gap-2">
          <Button variant="primary" className="w-full" onClick={() => void signOutAndContinue()}>
            Sign out and continue
          </Button>
          <Button variant="secondary" className="w-full" onClick={stay}>
            Stay signed in
          </Button>
        </div>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout title={step.kind === "error" ? "Couldn't sign you in" : "Signing you in"}>
      {step.kind === "error" ? (
        <>
          <FormNotice tone="error">{step.message}</FormNotice>
          <Link to={step.toApp ? "/chats" : "/sign-in"} className="text-center">
            {step.toApp ? "Back to Botyard" : "Back to sign in"}
          </Link>
        </>
      ) : (
        <ListSkeleton rows={1} label="Signing you in" />
      )}
    </AuthLayout>
  );
}
