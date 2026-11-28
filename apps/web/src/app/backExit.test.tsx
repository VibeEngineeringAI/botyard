import { act, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createHashHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureFetch } from "../dev/fixtures.ts";
import { setFetch } from "../lib/api.ts";
import { createQueryClient } from "../lib/queryClient.ts";
import { resetFetch } from "../test/mockApi.ts";
import { ToastProvider } from "../ui/index.ts";
import { router as appRouter } from "./router.tsx";

afterEach(() => {
  window.history.replaceState(null, "", "/");
  resetFetch();
  vi.unstubAllGlobals();
});

/**
 * The real routes and shell under hash history, as in the Capacitor app, on
 * the last of `entries` (just one: opened directly, as when Android launches
 * the app on a deep link), with a simulated Capacitor
 * bridge whose hardware Back we can press.
 */
async function launchAt(...entries: string[]) {
  let backButton: (() => void) | undefined;
  const exitApp = vi.fn();
  vi.stubGlobal("Capacitor", {
    Plugins: {
      App: {
        addListener(event: string, cb: () => void) {
          if (event === "backButton") backButton = cb;
          return { remove() {} };
        },
        exitApp,
      },
    },
  });
  setFetch(fixtureFetch);
  const [first, ...rest] = entries;
  window.history.replaceState(null, "", `/#${first}`);
  const router = createRouter({ routeTree: appRouter.routeTree, history: createHashHistory() });
  const view = render(
    <QueryClientProvider client={createQueryClient()}><ToastProvider><RouterProvider router={router} /></ToastProvider></QueryClientProvider>,
  );
  for (const path of rest) await act(() => router.navigate({ to: path }));
  await waitFor(() => expect(backButton).toBeDefined());
  const pressBack = () => act(async () => backButton!());
  const unmount = () => {
    view.unmount();
    router.history.destroy();
  };
  return { router, exitApp, pressBack, unmount };
}

const prompt = () => screen.findByRole("dialog", { name: "Leave without saving?" });

describe("Android Back on a page opened directly", () => {
  it("asks before leaving the app with unsaved changes, and keeps them on Keep editing", async () => {
    const app = await launchAt("/routines/r2");
    try {
      expect(app.router.history.canGoBack()).toBe(false);
      const name = await screen.findByDisplayValue("Competitor watch");
      await userEvent.type(name, " daily");

      await app.pressBack();
      await userEvent.click(within(await prompt()).getByRole("button", { name: "Keep editing" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(app.exitApp).not.toHaveBeenCalled();
      expect(screen.getByDisplayValue("Competitor watch daily")).toBeTruthy();
      expect(app.router.state.location.pathname).toBe("/routines/r2");

      // Back while the question is showing answers it with Keep editing, like Escape.
      await app.pressBack();
      await prompt();
      await app.pressBack();
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(app.exitApp).not.toHaveBeenCalled();
    } finally {
      app.unmount();
    }
  });

  it("leaves the app once the changes are discarded", async () => {
    const app = await launchAt("/routines/r2");
    try {
      await userEvent.type(await screen.findByDisplayValue("Competitor watch"), " daily");
      await app.pressBack();
      await userEvent.click(within(await prompt()).getByRole("button", { name: "Discard changes" }));
      await waitFor(() => expect(app.exitApp).toHaveBeenCalledOnce());
    } finally {
      app.unmount();
    }
  });

  it("leaves the app at once when nothing is unsaved", async () => {
    const app = await launchAt("/routines/r2");
    try {
      await screen.findByDisplayValue("Competitor watch");
      await app.pressBack();
      await waitFor(() => expect(app.exitApp).toHaveBeenCalledOnce());
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      app.unmount();
    }
  });

  it("with an earlier page, asks and then goes back to it instead of leaving", async () => {
    const app = await launchAt("/routines", "/routines/r2");
    try {
      await userEvent.type(await screen.findByDisplayValue("Competitor watch"), " daily");
      await app.pressBack();
      await userEvent.click(within(await prompt()).getByRole("button", { name: "Discard changes" }));
      await waitFor(() => expect(app.router.state.location.pathname).toBe("/routines"));
      expect(app.exitApp).not.toHaveBeenCalled();
    } finally {
      app.unmount();
    }
  });
});
