import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setFetch } from "../lib/api.ts";
import { renderWithProviders } from "../test/render.tsx";
import { fakeApi } from "../features/computers/testApi.ts";
import { RoutineEditor } from "../features/routines/RoutineEditor.tsx";
import { followDesktopLinks } from "./desktopLinks.ts";

afterEach(() => setFetch((...a) => globalThis.fetch(...a)));

function fakeShell() {
  let deliver: ((route: unknown) => void) | undefined;
  const unsubscribe = vi.fn();
  const bridge = {
    onDeepLink: (cb: (route: unknown) => void) => {
      deliver = cb;
      return unsubscribe;
    },
  };
  return { bridge, unsubscribe, open: (route: unknown) => deliver?.(route) };
}

describe("followDesktopLinks", () => {
  it("does nothing outside the desktop shell", () => {
    const navigate = vi.fn();
    followDesktopLinks(navigate, {})();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("navigates only to app routes and unsubscribes", () => {
    const shell = fakeShell();
    const navigate = vi.fn();
    const stop = followDesktopLinks(navigate, shell.bridge);
    for (const route of ["/webhooks", "/chats/c_1", "/auth?code=abcdefgh12", "/sign-in?authError=denied"]) shell.open(route);
    for (const route of ["//evil.example", "https://evil.example/", "javascript:alert(1)", "/a/b/c", "/x?a=1&b=2", 42, undefined]) shell.open(route);
    expect(navigate.mock.calls.map((c) => c[0])).toEqual(["/webhooks", "/chats/c_1", "/auth?code=abcdefgh12", "/sign-in?authError=denied"]);
    stop();
    expect(shell.unsubscribe).toHaveBeenCalled();
  });

  it("goes through the unsaved-changes guard: Keep editing stays put, Discard leaves, Back returns", async () => {
    fakeApi({ "GET /api/bots": { items: [] }, "GET /api/webhooks": { items: [] } });
    const { router } = renderWithProviders(<RoutineEditor />, undefined, { path: "/routines/new" });
    const shell = fakeShell();
    followDesktopLinks((href) => router.navigate({ href }), shell.bridge);
    await userEvent.type(await screen.findByLabelText("Name"), "Daily digest");

    shell.open("/webhooks");
    await userEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(screen.getByDisplayValue("Daily digest")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/routines/new");
    expect(router.history.length).toBe(1);

    shell.open("/webhooks");
    await userEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/webhooks"));
    expect(router.history.length).toBe(2);

    shell.open("/webhooks");
    await waitFor(() => expect(router.state.location.pathname).toBe("/webhooks"));
    expect(router.history.length).toBe(2);

    router.history.back();
    await waitFor(() => expect(router.state.location.pathname).toBe("/routines/new"));
  });
});
