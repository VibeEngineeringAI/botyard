import { Component, createContext, Suspense, use, useState } from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Link, Outlet, RouterProvider } from "@tanstack/react-router";
import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import productionIndex from "./fixtures/production-index.html?raw";
import { claimAutomaticReload, diagnosePageLoad, isChunkLoadError, isPageLoadError, lazyPage, moduleScriptsIn, PageLoadError } from "./routeLoading.ts";
import { PageLoadFailed, RouteError } from "./RouteError.tsx";

/** The real message Chromium raised for the Routines chunk of a production build that could not be fetched. */
const chromiumFailure = () => new TypeError("Failed to fetch dynamically imported module: https://botyard.example/assets/RoutinesPage-DYwoamkW.js");

/** The entry scripts of the production build in fixtures/production-index.html, as the running tab saw them. */
const BOOT = ["index-DACau3Bk.js"];
const html = (body: string, url = "https://botyard.example/") => {
  const r = new Response(body, { status: 200, headers: { "content-type": "text/html" } });
  Object.defineProperty(r, "url", { value: url });
  return r;
};

describe("isChunkLoadError", () => {
  it("recognises fetch failures from each browser and from Vite's CSS preload", () => {
    expect(isChunkLoadError(chromiumFailure())).toBe(true);
    expect(isChunkLoadError(new TypeError("error loading dynamically imported module: https://x/assets/a.js"))).toBe(true);
    expect(isChunkLoadError(new TypeError("Importing a module script failed."))).toBe(true);
    expect(isChunkLoadError(new Error("Unable to preload CSS for /assets/RoutinesPage-abc.css"))).toBe(true);
  });

  it("leaves ordinary errors alone", () => {
    expect(isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'map')"))).toBe(false);
    expect(isChunkLoadError(new Error("Failed to fetch"))).toBe(false);
    expect(isChunkLoadError("Failed to fetch dynamically imported module")).toBe(false);
  });
});

describe("diagnosePageLoad against a production index.html", () => {
  it("reads the entry script of the production build, not its preloads or inline scripts", () => {
    expect(moduleScriptsIn(productionIndex, "https://botyard.example/chats")).toEqual(BOOT);
  });

  it("sees the same build from a nested route under a relative base, and ignores other origins and bad addresses", () => {
    const native = productionIndex.replace('src="/assets/index-DACau3Bk.js"', 'src="./assets/index-DACau3Bk.js"');
    expect(moduleScriptsIn(native, "https://localhost/routines/")).toEqual(BOOT);
    const noisy = productionIndex.replace("</head>", '<script type="module" src="https://cdn.example/ext.js"></script><script type="module" src="http://[bad"></script></head>');
    expect(moduleScriptsIn(noisy, "https://botyard.example/")).toEqual(BOOT);
  });

  it("does not take a page on another site (a portal the index redirected to) for a new build", async () => {
    const portal = productionIndex.replace("index-DACau3Bk.js", "portal-1.js");
    const fetch = vi.fn(async () => html(portal, "https://wifi.example/login"));
    expect(await diagnosePageLoad({ fetch, online: true, indexUrl: "https://botyard.example/", currentScripts: BOOT })).toBe("unknown");
  });

  it("finds the same build: the chunk request failed on its own", async () => {
    const fetch = vi.fn(async () => html(productionIndex));
    expect(await diagnosePageLoad({ fetch, online: true, indexUrl: "https://botyard.example/", currentScripts: BOOT })).toBe("same-build");
    expect(fetch).toHaveBeenCalledWith("https://botyard.example/", expect.objectContaining({ cache: "no-store" }));
  });

  it("finds a newer deploy when the served entry script changed", async () => {
    const newer = productionIndex.replace("index-DACau3Bk.js", "index-Zz9NewDp.js");
    const fetch = vi.fn(async () => html(newer));
    expect(await diagnosePageLoad({ fetch, online: true, indexUrl: "https://botyard.example/", currentScripts: BOOT })).toBe("updated");
  });

  it("says offline when the browser is offline or the app's own address does not answer", async () => {
    const fetch = vi.fn(async () => { throw new TypeError("Failed to fetch"); });
    expect(await diagnosePageLoad({ fetch, online: false, indexUrl: "https://botyard.example/", currentScripts: BOOT })).toBe("offline");
    expect(fetch).not.toHaveBeenCalled();
    expect(await diagnosePageLoad({ fetch, online: true, indexUrl: "https://botyard.example/", currentScripts: BOOT })).toBe("offline");
  });

  it("does not claim an update from a page that is not the app (an error page, a captive portal)", async () => {
    const fetch = vi.fn(async () => html("<html><body>Bad gateway</body></html>"));
    expect(await diagnosePageLoad({ fetch, online: true, indexUrl: "https://botyard.example/", currentScripts: BOOT })).toBe("unknown");
    const failing = vi.fn(async () => new Response("no", { status: 502 }));
    expect(await diagnosePageLoad({ fetch: failing, online: true, indexUrl: "https://botyard.example/", currentScripts: BOOT })).toBe("unknown");
  });

  it("has nothing to compare inside a native shell", async () => {
    const fetch = vi.fn();
    expect(await diagnosePageLoad({ fetch, online: true, indexUrl: null, currentScripts: BOOT })).toBe("unknown");
    expect(fetch).not.toHaveBeenCalled();
  });
});

/** A two-page app whose /routines page is lazy, wired like the real router. */
function renderApp(importer: () => Promise<{ RoutinesPage: () => React.ReactElement }>) {
  const Routines = lazyPage(importer, "RoutinesPage");
  const root = createRootRoute({
    component: () => (
      <div>
        <nav><Link to="/chats">Chats</Link> <Link to="/routines">Routines</Link></nav>
        <Outlet />
      </div>
    ),
  });
  const chats = createRoute({ getParentRoute: () => root, path: "/chats", component: () => <p>Chats page</p> });
  const routines = createRoute({ getParentRoute: () => root, path: "/routines", component: Routines });
  const router = createRouter({
    routeTree: root.addChildren([chats, routines]),
    history: createMemoryHistory({ initialEntries: ["/chats"] }),
    defaultErrorComponent: RouteError,
  });
  render(<RouterProvider router={router as never} />);
  return router;
}

describe("a page whose code fails to load", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("stays on the address, keeps the navigation and loads in place after Try again", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
    let fail = true;
    const importer = vi.fn(async () => {
      if (fail) throw chromiumFailure();
      return { RoutinesPage: () => <h1>Routines page</h1> };
    });
    const router = renderApp(importer);
    await screen.findByText("Chats page");
    await act(() => router.navigate({ to: "/routines" }));
    expect(await screen.findByText("You're offline")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/routines");
    expect(screen.getByRole("link", { name: "Go to chats" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Chats" })).toBeTruthy();
    expect(screen.queryByText(/Something went wrong/)).toBeNull();

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Routines page" })).toBeTruthy();
    fetch.mockRestore();
  });

  it("tries again by itself when the browser comes back online", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
    let fail = true;
    const router = renderApp(async () => {
      if (fail) throw chromiumFailure();
      return { RoutinesPage: () => <h1>Routines page</h1> };
    });
    await screen.findByText("Chats page");
    await act(() => router.navigate({ to: "/routines" }));
    await screen.findByText("You're offline");
    fail = false;
    act(() => { window.dispatchEvent(new Event("online")); });
    expect(await screen.findByRole("heading", { name: "Routines page" })).toBeTruthy();
    fetch.mockRestore();
  });

  it("loads again when the person navigates away and back", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
    let fail = true;
    const router = renderApp(async () => {
      if (fail) throw chromiumFailure();
      return { RoutinesPage: () => <h1>Routines page</h1> };
    });
    await screen.findByText("Chats page");
    await act(() => router.navigate({ to: "/routines" }));
    await screen.findByText("You're offline");
    fireEvent.click(screen.getByRole("link", { name: "Go to chats" }));
    await screen.findByText("Chats page");
    fail = false;
    await act(() => router.navigate({ to: "/routines" }));
    expect(await screen.findByRole("heading", { name: "Routines page" })).toBeTruthy();
    fetch.mockRestore();
  });

  it("passes an error thrown while the module evaluates through as a real error", async () => {
    const router = renderApp(async () => { throw new ReferenceError("routinesConfig is not defined"); });
    await screen.findByText("Chats page");
    await act(() => router.navigate({ to: "/routines" }));
    expect(await screen.findByText("Something went wrong on this page")).toBeTruthy();
    expect(screen.getByText("routinesConfig is not defined")).toBeTruthy();
    expect(screen.queryByText(/didn't load|offline|updated/)).toBeNull();
  });

  it("shows a module that throws when rendered without a preload, importing it once", async () => {
    const importer = vi.fn(async () => { throw new ReferenceError("routinesConfig is not defined"); });
    const Page = lazyPage(importer, "RoutinesPage" as never) as unknown as () => React.ReactElement;
    vi.spyOn(console, "error").mockImplementation(() => {});
    renderWithRouter(<Boundary><Page /></Boundary>);
    expect(await screen.findByText("Caught: routinesConfig is not defined")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 100));
    expect(importer).toHaveBeenCalledTimes(1);
    vi.mocked(console.error).mockRestore();
  });

  it("shows an ordinary render error with its message and does not retry it", async () => {
    const page = vi.fn(() => { throw new TypeError("Cannot read properties of undefined (reading 'map')"); });
    const router = renderApp(async () => ({ RoutinesPage: page }));
    await screen.findByText("Chats page");
    const before = vi.spyOn(console, "error").mockImplementation(() => {});
    await act(() => router.navigate({ to: "/routines" }));
    expect(await screen.findByText("Something went wrong on this page")).toBeTruthy();
    expect(screen.getByText("Cannot read properties of undefined (reading 'map')")).toBeTruthy();
    const calls = page.mock.calls.length;
    await new Promise((r) => setTimeout(r, 50));
    expect(page.mock.calls.length).toBe(calls);
    before.mockRestore();
  });
});

describe("PageLoadFailed", () => {
  afterEach(() => { vi.useRealTimers(); });
  const failure = (retry: () => Promise<void>) => new PageLoadError(chromiumFailure(), retry);
  const failingRetry = () => {
    const retry: () => Promise<void> = vi.fn(async () => { throw failure(retry); });
    return retry;
  };

  it("reloads by itself for a newer deploy, once, without trying the stale chunk again", async () => {
    const reload = vi.fn();
    const retry = failingRetry();
    renderWithRouter(<PageLoadFailed error={failure(retry)} reset={() => {}} diagnose={async () => "updated"} reload={reload} claimReload={() => true} />);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(retry).not.toHaveBeenCalled();
    expect(screen.getByText("Reloading Botyard to open this page.")).toBeTruthy();
  });

  it("explains a newer deploy and waits for the person once automatic reloads are used up", async () => {
    const reload = vi.fn();
    renderWithRouter(<PageLoadFailed error={failure(failingRetry())} reset={() => {}} diagnose={async () => "updated"} reload={reload} claimReload={() => false} />);
    expect(await screen.findByText("Botyard has been updated")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reload Botyard" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("with the same build back on the server, tries in place first and reloads only if that fails", async () => {
    const reload = vi.fn();
    const reset = vi.fn();
    let works = true;
    const retry: () => Promise<void> = vi.fn(async () => { if (!works) throw failure(retry); });
    const { unmount } = render(<RouterHost><PageLoadFailed error={failure(retry)} reset={reset} diagnose={async () => "same-build"} reload={reload} claimReload={() => true} /></RouterHost>);
    await waitFor(() => expect(reset).toHaveBeenCalledTimes(1));
    expect(reload).not.toHaveBeenCalled();
    unmount();

    works = false;
    renderWithRouter(<PageLoadFailed error={failure(retry)} reset={reset} diagnose={async () => "same-build"} reload={reload} claimReload={() => true} />);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it("checks once per failure even when its parent re-renders with new callbacks", async () => {
    const diagnose = vi.fn(async () => "offline" as const);
    const retry = failingRetry();
    const error = failure(retry);
    const view = render(<RouterHost><PageLoadFailed error={error} reset={() => {}} diagnose={diagnose} reload={() => {}} claimReload={() => true} /></RouterHost>);
    await screen.findByText("You're offline");
    view.rerender(<RouterHost><PageLoadFailed error={error} reset={() => {}} diagnose={diagnose} reload={() => {}} claimReload={() => true} /></RouterHost>);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByText("You're offline")).toBeTruthy();
    expect(diagnose).toHaveBeenCalledTimes(1);
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("does not miss the connection coming back while a check is running", async () => {
    let finish!: (why: "offline") => void;
    const diagnose = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockImplementation(async () => "same-build");
    const reset = vi.fn();
    // The code is reachable only once the connection is back, i.e. from the second check on.
    const retry: () => Promise<void> = vi.fn(async () => { if (diagnose.mock.calls.length < 2) throw failure(retry); });
    renderWithRouter(<PageLoadFailed error={failure(retry)} reset={reset} diagnose={diagnose} reload={() => {}} claimReload={() => false} />);
    await waitFor(() => expect(diagnose).toHaveBeenCalledTimes(1));
    act(() => { window.dispatchEvent(new Event("online")); });
    await act(async () => { finish("offline"); });
    await waitFor(() => expect(reset).toHaveBeenCalledTimes(1));
    expect(diagnose).toHaveBeenCalledTimes(2);
  });

  it("treats a check that throws as knowing nothing, not as stuck", async () => {
    renderWithRouter(<PageLoadFailed error={failure(failingRetry())} reset={() => {}} diagnose={async () => { throw new Error("boom"); }} reload={() => {}} claimReload={() => true} retryDelays={[]} />);
    expect(await screen.findByText("This page didn't load")).toBeTruthy();
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByText(/Try again in a moment, or reload/)).toBeTruthy();
  });

  it("never reloads by itself while offline", async () => {
    const reload = vi.fn();
    const claim = vi.fn(() => true);
    renderWithRouter(<PageLoadFailed error={failure(failingRetry())} reset={() => {}} diagnose={async () => "offline"} reload={reload} claimReload={claim} />);
    expect(await screen.findByText("You're offline")).toBeTruthy();
    expect(reload).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  it("retries a misbehaving server a bounded number of times, then waits for the person", async () => {
    vi.useFakeTimers();
    const retry = failingRetry();
    const reload = vi.fn();
    renderWithRouter(<PageLoadFailed error={failure(retry)} reset={() => {}} diagnose={async () => "unknown"} reload={reload} claimReload={() => true} retryDelays={[100, 200]} />);
    for (let i = 0; i < 10; i++) await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(retry).toHaveBeenCalledTimes(3);
    expect(reload).not.toHaveBeenCalled();
    vi.useRealTimers();
    expect(screen.getByText("This page didn't load")).toBeTruthy();
  });

  it("shows the real error when a retry fetches the code but it fails in another way", async () => {
    const retry = vi.fn(async () => { throw new SyntaxError("Unexpected token '<'"); });
    renderWithRouter(<PageLoadFailed error={failure(retry)} reset={() => {}} diagnose={async () => "same-build"} reload={() => {}} claimReload={() => true} />);
    expect(await screen.findByText("Something went wrong on this page")).toBeTruthy();
    expect(screen.getByText("Unexpected token '<'")).toBeTruthy();
  });
});

describe("claimAutomaticReload", () => {
  it("allows one reload per failed chunk and two in all within ten minutes", () => {
    const t = 1_700_000_000_000;
    expect(claimAutomaticReload("a.js", t, sessionStorage)).toBe(true);
    expect(claimAutomaticReload("a.js", t + 1_000, sessionStorage)).toBe(false);
    expect(claimAutomaticReload("b.js", t + 2_000, sessionStorage)).toBe(true);
    expect(claimAutomaticReload("c.js", t + 3_000, sessionStorage)).toBe(false);
    expect(claimAutomaticReload("a.js", t + 10 * 60_000 + 1, sessionStorage)).toBe(true);
  });

  it("does not reload by itself when there is nowhere to count reloads", () => {
    expect(claimAutomaticReload("a.js", 1, null)).toBe(false);
    const broken = { getItem: () => { throw new Error("SecurityError"); } } as unknown as Storage;
    expect(claimAutomaticReload("a.js", 1, broken)).toBe(false);
  });

  it("ignores a corrupt record instead of failing", () => {
    sessionStorage.setItem("botyard.pageLoadReloads", "{not json");
    expect(claimAutomaticReload("a.js", 1, sessionStorage)).toBe(false);
    sessionStorage.setItem("botyard.pageLoadReloads", JSON.stringify([{ failure: 3 }, "x"]));
    expect(claimAutomaticReload("a.js", 1, sessionStorage)).toBe(true);
  });
});

describe("lazyPage", () => {
  it("resumes a suspended workspace tool without dropping its promise", async () => {
    const log = vi.spyOn(console, "error");
    const importer = vi.fn(async () => ({ Tool: () => <p>Workspace ready</p> }));
    const Tool = lazyPage(importer, "Tool");
    try {
      const view = await act(async () => render(<Suspense fallback="Loading"><Tool /></Suspense>));
      expect(screen.getByText("Workspace ready")).toBeTruthy();
      view.rerender(<Suspense fallback="Loading"><Tool /></Suspense>);
      expect(importer).toHaveBeenCalledTimes(1);
      expect(log.mock.calls.flat().some((value) => String(value).includes("called use() to suspend"))).toBe(false);
    } finally {
      log.mockRestore();
    }
  });

  it("wraps only fetch failures and keeps preload retrying", async () => {
    let fail = true;
    const Page = lazyPage(async () => {
      if (fail) throw chromiumFailure();
      return { P: () => <p>ok</p> };
    }, "P");
    await Page.preload();
    fail = false;
    await Page.preload();
    let thrown: unknown;
    try { Page({}); } catch (error) { thrown = error; }
    expect(thrown).toBeUndefined();
    expect(isPageLoadError(new Error("x"))).toBe(false);
  });
});

/** Links need a router around them. One router for the host's life, so a rerender re-renders the children rather than remounting them. */
const HostChildren = createContext<React.ReactNode>(null);
function RouterHost({ children }: { children: React.ReactNode }) {
  const [router] = useState(() => {
    const root = createRootRoute({ component: () => <>{use(HostChildren)}</> });
    return createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ["/"] }) });
  });
  return <HostChildren value={children}><RouterProvider router={router as never} /></HostChildren>;
}

class Boundary extends Component<{ children: React.ReactNode }, { error?: unknown }> {
  override state: { error?: unknown } = {};
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  override render() {
    return this.state.error ? <p>Caught: {(this.state.error as Error).message}</p> : <Suspense fallback={<p>Loading</p>}>{this.props.children}</Suspense>;
  }
}

function renderWithRouter(node: React.ReactNode) {
  return render(<RouterHost>{node}</RouterHost>);
}
