/**
 * Moving around the app while signed in does not redraw everything that reads useViewer():
 * the provider's value stays the same object, and only the 401 redirect reads the address.
 */
import { act, screen } from "@testing-library/react";
import { Outlet } from "@tanstack/react-router";
import { afterEach, expect, it } from "vitest";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { renderApp } from "../../test/app.tsx";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { testAdmin } from "../../test/viewers.ts";

afterEach(resetFetch);

it("keeps the viewer value across navigations, so its readers are not redrawn", async () => {
  mockApi({ "GET /api/auth/me": () => testAdmin, "GET /api/push/vapid": () => ({}) });
  const seen: unknown[] = [];
  function Shell() {
    seen.push(useViewer());
    return <div data-testid="shell"><Outlet /></div>;
  }
  const { router, client } = renderApp("/chats", { "/one": () => <p>Page one</p>, "/two": () => <p>Page two</p> }, Shell);
  await screen.findByText("Chats page");
  const before = seen.length;
  await act(() => router.navigate({ to: "/one" as never }));
  await screen.findByText("Page one");
  await act(() => router.navigate({ to: "/two" as never, search: { tab: "x" } as never }));
  await screen.findByText("Page two");
  // The gate re-renders while it asks who is signed in again; the answer is the same person.
  await act(() => client.refetchQueries({ queryKey: qk.auth.me }));
  // Nothing about the viewer changed, so the shell (and every other useViewer() reader) kept its render.
  expect(seen.length).toBe(before);
  expect(new Set(seen).size).toBe(1);
});

it("still sends a signed-out visitor to sign-in with the address they asked for", async () => {
  mockApi({ "GET /api/auth/me": () => Response.json({ error: { code: "unauthorized", message: "Sign in." } }, { status: 401 }) });
  const { router } = renderApp("/one?tab=2", { "/one": () => <p>Page one</p> });
  await screen.findByRole("heading", { name: /sign in/i });
  expect(router.state.location.pathname).toBe("/sign-in");
  expect((router.state.location.search as { redirect?: string }).redirect).toBe("/one?tab=2");
});
