/**
 * Loading a page's code (a lazy route chunk) and recovering when it fails.
 *
 * TanStack's `lazyRouteComponent` reloads the whole document once per chunk
 * URL per tab and afterwards throws the raw error, whose boundary "reset"
 * cannot load the chunk again. `lazyPage` instead throws a `PageLoadError`
 * that knows how to retry the import in place (keeping the shell, the query
 * cache and anything typed elsewhere), and `RouteError` decides with the
 * person whether a reload is needed. Only failures to fetch code count:
 * an error thrown while a module evaluates or a page renders is passed on as is.
 */
import { createElement, use, type ComponentType, type ReactElement } from "react";
import { capacitorApp } from "../lib/native.ts";

/**
 * True for the errors browsers and Vite's preload helper raise when a script
 * or stylesheet for a chunk could not be fetched. Messages, as raised by:
 * Chromium "Failed to fetch dynamically imported module: <url>",
 * Firefox "error loading dynamically imported module: <url>",
 * Safari "Importing a module script failed.",
 * Vite's preload helper "Unable to preload CSS for <url>".
 */
export function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const m = error.message;
  return (
    m.startsWith("Failed to fetch dynamically imported module") ||
    m.startsWith("error loading dynamically imported module") ||
    m.startsWith("Importing a module script failed") ||
    m.startsWith("Unable to preload CSS for")
  );
}

/** A page's code could not be fetched. `retry()` imports it again; it rejects with the new failure. */
export class PageLoadError extends Error {
  readonly retry: () => Promise<void>;
  constructor(cause: Error, retry: () => Promise<void>) {
    super(cause.message, { cause });
    this.name = "PageLoadError";
    this.retry = retry;
  }
}

export function isPageLoadError(error: unknown): error is PageLoadError {
  return error instanceof PageLoadError;
}

export type LazyPage<P> = ((props: P) => ReactElement) & { preload: () => Promise<void> };

/**
 * A route component whose module is imported on first use. `preload` is what
 * the router calls before it renders the route (and on hover with
 * `defaultPreload: "intent"`), so every navigation to the route tries a failed
 * import again.
 */
export function lazyPage<M extends Record<string, unknown>, K extends keyof M>(
  importer: () => Promise<M>,
  exportName: K,
): M[K] extends (props: infer P) => unknown ? LazyPage<P> : never {
  let component: ComponentType<object> | undefined;
  // How the last import ended when it did not produce the page: the code could not be fetched
  // (`failure`), or it arrived and failed in another way (`crash`, a real error passed on as is).
  let failure: PageLoadError | undefined;
  let crash: { error: unknown } | undefined;
  let pending: Promise<void> | undefined;

  /**
   * Imports the module unless it is loaded or loading. It always resolves, recording how it ended:
   * rendering throws what was recorded rather than importing again, because a render that started a
   * new import each time would wake React with a fresh promise forever.
   */
  const load = (): Promise<void> => {
    if (component) return Promise.resolve();
    if (!pending) {
      failure = undefined;
      crash = undefined;
      pending = importer().then(
        (mod) => {
          const found = mod[exportName];
          if (typeof found === "function" || (typeof found === "object" && found !== null)) component = found as ComponentType<object>;
          else crash = { error: new Error(`The page module has no export named ${String(exportName)}.`) };
        },
        (error: unknown) => {
          if (isChunkLoadError(error)) failure = new PageLoadError(error as Error, retry);
          else crash = { error };
        },
      ).finally(() => { pending = undefined; });
    }
    return pending;
  };

  const retry = async (): Promise<void> => {
    await load();
    if (crash) throw crash.error;
    if (failure) throw failure;
  };

  // When a render suspends, React expects to read the same thenable on the
  // completing render. A completed preload can still render synchronously.
  let renderLoad: Promise<void> | undefined;
  function LazyPageComponent(props: object) {
    if (!component && !crash && !failure) renderLoad = load();
    if (renderLoad) use(renderLoad);
    if (crash) throw crash.error;
    if (failure) throw failure;
    return createElement(component!, props);
  }

  return Object.assign(LazyPageComponent, { preload: load }) as never;
}

/**
 * The file names of the same-origin module scripts in an index page: its entry chunk carries the
 * build's content hash. Names rather than full URLs, so a `<base href>` or a relative `base`
 * resolved against a nested route cannot make the same build look different; same origin only, so
 * a script some extension added, or a portal's own page, does not count as a build.
 */
export function moduleScriptsIn(html: string, base: string): string[] {
  const origin = new URL(base).origin;
  const out: string[] = [];
  for (const [tag] of html.matchAll(/<script\b[^>]*>/gi)) {
    if (!/\stype\s*=\s*["']?module["'\s>]/i.test(tag)) continue;
    const src = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const name = scriptName(src?.[1] ?? src?.[2] ?? src?.[3], base, origin);
    if (name) out.push(name);
  }
  return out.sort();
}

function scriptName(src: string | undefined, base: string, origin: string): string | undefined {
  if (!src) return undefined;
  let url: URL;
  try {
    url = new URL(src, base);
  } catch {
    return undefined;
  }
  if (url.origin !== origin) return undefined;
  return url.pathname.split("/").pop() || undefined;
}

/** The entry scripts this document started from; a different list on the server means a newer build. */
const bootScripts =
  typeof document === "undefined" || typeof location === "undefined"
    ? []
    : [...document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')]
        .map((s) => scriptName(s.getAttribute("src") ?? undefined, document.baseURI, location.origin))
        .filter((name): name is string => Boolean(name))
        .sort();

/**
 * Why a page's code did not load, judged by asking the server for the app's index page:
 * - `offline`: the browser says it is offline, or the app's own address did not answer.
 * - `updated`: the server now serves a different build, so this tab's chunk names are stale.
 * - `same-build`: the server is back and serves the build this tab runs; the chunk request failed on
 *   its own (a dropped connection, a proxy hiccup).
 * - `unknown`: the server answered with an error or something that is not the app, or there is no
 *   server to ask (native shells load their files from the app package).
 */
export type LoadDiagnosis = "offline" | "updated" | "same-build" | "unknown";

export async function diagnosePageLoad(options: {
  fetch?: typeof fetch;
  online?: boolean;
  /** The address of the app's index page; `null` where there is none to ask (native shells). */
  indexUrl?: string | null;
  currentScripts?: string[];
} = {}): Promise<LoadDiagnosis> {
  const online = options.online ?? (typeof navigator === "undefined" ? true : navigator.onLine);
  if (!online) return "offline";
  const indexUrl = options.indexUrl === undefined ? defaultIndexUrl() : options.indexUrl;
  if (!indexUrl) return "unknown";
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  let html: string;
  let url: string;
  try {
    const response = await doFetch(indexUrl, { cache: "no-store", credentials: "same-origin", headers: { accept: "text/html" } });
    if (!response.ok) return "unknown";
    url = response.url || indexUrl;
    html = await response.text();
  } catch {
    return "offline";
  }
  // Redirected to another site (a captive portal, a sign-in proxy): not the app's index.
  if (new URL(url).origin !== new URL(indexUrl).origin) return "unknown";
  const served = moduleScriptsIn(html, url);
  const current = options.currentScripts ?? bootScripts;
  if (served.length === 0 || current.length === 0) return "unknown";
  return served.join("\n") === current.join("\n") ? "same-build" : "updated";
}

function tabStorage(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    // Reading the property throws where storage is blocked.
    return null;
  }
}

const RELOADS_KEY = "botyard.pageLoadReloads";
const RELOAD_WINDOW_MS = 10 * 60_000;
const MAX_RELOADS_IN_WINDOW = 2;

/**
 * Records an automatic reload for `failure` (the failed chunk's message, which
 * names its URL) and answers whether one may happen now: at most one per chunk
 * and {@link MAX_RELOADS_IN_WINDOW} in all within ten minutes, kept in this
 * tab's sessionStorage so the limit survives the reloads it counts. Without
 * storage nothing reloads by itself, because nothing could stop a loop.
 */
export function claimAutomaticReload(failure: string, now = Date.now(), storage: Storage | null = tabStorage()): boolean {
  if (!storage) return false;
  try {
    const parsed: unknown = JSON.parse(storage.getItem(RELOADS_KEY) ?? "[]");
    const recent = (Array.isArray(parsed) ? parsed : []).filter(
      (r): r is { failure: string; at: number } => typeof r?.failure === "string" && typeof r?.at === "number" && now - r.at < RELOAD_WINDOW_MS && r.at <= now,
    );
    if (recent.length >= MAX_RELOADS_IN_WINDOW || recent.some((r) => r.failure === failure)) return false;
    storage.setItem(RELOADS_KEY, JSON.stringify([...recent, { failure, at: now }]));
    return true;
  } catch {
    return false;
  }
}

function defaultIndexUrl(): string | null {
  if (typeof location === "undefined" || !/^https?:$/.test(location.protocol)) return null;
  // Capacitor on Android serves the packaged files from https://localhost: nothing there is ever newer.
  if (capacitorApp()) return null;
  return new URL(import.meta.env.BASE_URL || "/", document.baseURI).href;
}
