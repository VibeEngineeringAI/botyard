import { createBrowserHistory, createHashHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider, type RouterHistory } from "@tanstack/react-router";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { SkipLink } from "./SkipLink.tsx";

function renderAt(history: RouterHistory) {
  const root = createRootRoute({
    component: () => (
      <>
        <SkipLink targetId="main" />
        <nav><a href="/elsewhere">Rail</a></nav>
        <div id="main"><Outlet /></div>
      </>
    ),
  });
  const settings = createRoute({ getParentRoute: () => root, path: "/settings", component: () => <h1>Settings</h1> });
  const router = createRouter({ routeTree: root.addChildren([settings]), history });
  render(<RouterProvider router={router as never} />);
  return router;
}

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

describe("SkipLink", () => {
  it.each([
    ["hash", "/#/settings", () => createHashHistory()],
    ["browser", "/settings", () => createBrowserHistory()],
  ])("moves focus to the content and leaves the %s-history route alone", async (_mode, url, makeHistory) => {
    window.history.replaceState(null, "", url);
    const router = renderAt(makeHistory());
    await screen.findByRole("heading", { name: "Settings" });
    const before = { href: window.location.href, length: window.history.length };

    await userEvent.click(screen.getByRole("link", { name: "Skip to content" }));

    const main = document.getElementById("main")!;
    expect(document.activeElement).toBe(main);
    expect(main.getAttribute("tabindex")).toBe("-1");
    expect(window.location.href).toBe(before.href);
    expect(window.history.length).toBe(before.length);
    expect(router.state.location.pathname).toBe("/settings");
    expect(screen.getByRole("heading", { name: "Settings" })).toBeTruthy();
  });

  it("keeps the target's own tabindex", async () => {
    render(<><SkipLink targetId="content" /><section id="content" tabIndex={0}>x</section></>);
    await userEvent.click(screen.getByRole("link", { name: "Skip to content" }));
    expect(document.activeElement?.id).toBe("content");
    expect(document.getElementById("content")!.getAttribute("tabindex")).toBe("0");
  });
});
