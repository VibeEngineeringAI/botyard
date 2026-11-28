import { Link, type ErrorComponentProps } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Icon, Spinner } from "../ui/index.ts";
import { claimAutomaticReload, diagnosePageLoad, isPageLoadError, type LoadDiagnosis, type PageLoadError } from "./routeLoading.ts";

/** Delays between automatic attempts while the server answers with errors; after these it waits for the person. */
export const AUTO_RETRY_DELAYS_MS = [2_000, 6_000, 15_000];

const reloadDocument = () => location.reload();

/**
 * The router's error boundary for every route. A page whose code could not be
 * fetched gets {@link PageLoadFailed}; any other error is shown as what it is,
 * with its message, and nothing retries it by itself.
 */
export function RouteError({ error, reset }: ErrorComponentProps) {
  if (isPageLoadError(error)) return <PageLoadFailed error={error} reset={reset} />;
  return <PageCrashed error={error} reset={reset} />;
}

type Phase =
  | { kind: "checking" }
  | { kind: "reloading"; why: LoadDiagnosis }
  | { kind: "failed"; why: LoadDiagnosis }
  // The code arrived on a retry but failed in another way (it threw while evaluating): a real error.
  | { kind: "crashed"; error: unknown };

export interface PageLoadFailedProps {
  error: PageLoadError;
  reset: () => void;
  /** For tests. */
  diagnose?: () => Promise<LoadDiagnosis>;
  reload?: () => void;
  claimReload?: (failure: string) => boolean;
  retryDelays?: number[];
}

/**
 * Stays on the address that failed, so a reload lands on the same page, and
 * keeps the navigation. Each attempt first asks the server what it serves:
 * - offline: tries in place, then waits and tries again when the browser is back online;
 * - this same build: imports the chunk again in place (the rest of the app, its data and
 *   anything typed elsewhere stay); Chromium remembers a failed module fetch for the life of
 *   the document, so if that fails the page reloads;
 * - a newer build: the old chunk names are gone, so the page reloads;
 * - an error or no answer to compare: tries in place a few times on a backoff.
 * Automatic reloads happen only when the server has been seen serving the app, and
 * `claimAutomaticReload` caps them, so a chunk that is missing from the build itself cannot loop.
 */
export function PageLoadFailed({
  error,
  reset,
  diagnose = diagnosePageLoad,
  reload = reloadDocument,
  claimReload = claimAutomaticReload,
  retryDelays = AUTO_RETRY_DELAYS_MS,
}: PageLoadFailedProps) {
  const [phase, setPhase] = useState<Phase>({ kind: "checking" });
  // The latest props, read when an attempt runs, so a parent re-rendering with new function
  // identities neither restarts the attempts nor leaves a running one with stale callbacks.
  const props = useRef({ error, reset, diagnose, reload, claimReload });
  props.current = { error, reset, diagnose, reload, claimReload };
  const autoRetries = useRef(0);
  const busy = useRef(false);
  // An `online` event that arrived while an attempt was running: run another once it ends.
  const again = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const attempt = useCallback(async (): Promise<void> => {
    if (busy.current) return;
    busy.current = true;
    again.current = false;
    try {
      setPhase({ kind: "checking" });
      let why: LoadDiagnosis;
      try {
        why = await props.current.diagnose();
      } catch {
        // The check itself failed in an unforeseen way; nothing is known about the server.
        why = "unknown";
      }
      if (!alive.current) return;
      // Tried even when the index page did not answer: the chunks may be reachable when it is not, and a
      // failure costs nothing. Not for a newer build, whose old chunk names are gone.
      if (why !== "updated") {
        try {
          await props.current.error.retry();
          if (alive.current) props.current.reset();
          return;
        } catch (failure) {
          if (!isPageLoadError(failure)) {
            if (alive.current) setPhase({ kind: "crashed", error: failure });
            return;
          }
        }
        if (!alive.current) return;
      }
      if ((why === "updated" || why === "same-build") && props.current.claimReload(props.current.error.message)) {
        setPhase({ kind: "reloading", why });
        props.current.reload();
        return;
      }
      setPhase({ kind: "failed", why });
    } finally {
      busy.current = false;
      if (again.current && alive.current) void attempt();
    }
  }, []);

  useEffect(() => { void attempt(); }, [attempt]);

  useEffect(() => {
    const onOnline = () => {
      if (busy.current) again.current = true;
      else void attempt();
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [attempt]);

  // Keyed on the failed phase itself, not its reason: an attempt that fails the same way again
  // must still arm the next backoff step.
  const failed = phase.kind === "failed" ? phase : undefined;
  const retriesLeft = failed?.why === "unknown" && retryDelays[autoRetries.current] !== undefined;
  useEffect(() => {
    if (failed?.why !== "unknown") return;
    const delay = retryDelays[autoRetries.current];
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      autoRetries.current += 1;
      void attempt();
    }, delay);
    return () => clearTimeout(timer);
  }, [failed, attempt, retryDelays]);

  if (phase.kind === "crashed") return <PageCrashed error={phase.error} reset={reset} />;
  const working = phase.kind !== "failed";
  const why = phase.kind === "failed" || phase.kind === "reloading" ? phase.why : undefined;
  const text =
    phase.kind === "reloading"
      ? { title: why === "updated" ? "Botyard has been updated" : "Loading this page again…", body: "Reloading Botyard to open this page." }
      : failed
        ? failed.why === "unknown" && !retriesLeft
          ? { title: MESSAGES.unknown.title, body: "Part of Botyard couldn't be loaded. Try again in a moment, or reload." }
          : MESSAGES[failed.why]
        : { title: "Loading this page again…", body: "Checking the connection to Botyard." };
  return (
    <main className="flex flex-1 items-center justify-center overflow-y-auto">
      {/* Announced as an alert once there is something to act on; a status while it is still working. */}
      <div role={working ? "status" : "alert"} aria-busy={working} className="flex max-w-md flex-col items-center gap-2 px-6 py-10 text-center">
        <span className="mb-1 flex size-10 items-center justify-center rounded-panel border border-line bg-surface text-subtle">
          {working ? <Spinner /> : why === "updated" ? <Icon.Info /> : <Icon.Alert />}
        </span>
        <p className="m-0 font-display text-[16px] font-semibold">{text.title}</p>
        <p className="m-0 max-w-[44ch] text-[13px] text-subtle">{text.body}</p>
        {phase.kind !== "reloading" && (
          <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
            {failed?.why === "updated" ? (
              <Button size="sm" variant="primary" icon={<Icon.Retry size={14} />} onClick={reload}>Reload Botyard</Button>
            ) : (
              <>
                <Button size="sm" variant="primary" icon={<Icon.Retry size={14} />} loading={working} onClick={() => { void attempt(); }}>
                  Try again
                </Button>
                <Button size="sm" onClick={reload}>Reload Botyard</Button>
              </>
            )}
            <Link to="/chats" className="px-2 text-[13px]">Go to chats</Link>
          </div>
        )}
      </div>
    </main>
  );
}

const KEPT = "Messages you were typing in chats are kept; other unsaved changes on this page are lost.";
const MESSAGES: Record<LoadDiagnosis, { title: string; body: string }> = {
  offline: {
    title: "You're offline",
    body: "This page couldn't load because Botyard can't be reached. It will load by itself when your connection is back.",
  },
  unknown: {
    title: "This page didn't load",
    body: "Part of Botyard couldn't be loaded. It tries again by itself a few times, or you can try now.",
  },
  "same-build": {
    title: "This page didn't load",
    body: `Part of Botyard couldn't be downloaded and trying again didn't help. Reloading usually fixes it. ${KEPT}`,
  },
  updated: {
    title: "Botyard has been updated",
    body: `This page belongs to the new version. Reload to start using it. ${KEPT}`,
  },
};

function PageCrashed({ error, reset }: { error: unknown; reset: () => void }) {
  const message = error instanceof Error ? error.message : String(error);
  return (
    <main className="flex flex-1 items-center justify-center overflow-y-auto">
      <div role="alert" className="flex max-w-md flex-col items-center gap-2 px-6 py-10 text-center">
        <span className="mb-1 flex size-10 items-center justify-center rounded-panel border border-line bg-surface text-danger">
          <Icon.Alert />
        </span>
        <p className="m-0 font-display text-[16px] font-semibold">Something went wrong on this page</p>
        <p className="m-0 max-w-[44ch] text-[13px] text-subtle">This is a problem in Botyard, not with your connection.</p>
        {message && <pre className="m-0 max-w-full overflow-x-auto whitespace-pre-wrap break-words rounded-control bg-sunken px-3 py-2 text-left font-mono text-[12px]">{message}</pre>}
        <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
          <Button size="sm" icon={<Icon.Retry size={14} />} onClick={reset}>Try again</Button>
          <Link to="/chats" className="px-2 text-[13px]">Go to chats</Link>
        </div>
      </div>
    </main>
  );
}
