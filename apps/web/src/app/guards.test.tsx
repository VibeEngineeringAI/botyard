import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RequireAdmin } from "../lib/viewer.tsx";
import { renderApp } from "../test/app.tsx";
import { mockApi, resetFetch } from "../test/mockApi.ts";
import { testAdmin, testMember } from "../test/viewers.ts";
import { MorePage } from "../features/more/MorePage.tsx";
import { moreSections, sections, visibleNav, type NavItem } from "./nav.ts";
import { Shell } from "./Shell.tsx";

afterEach(resetFetch);

const AdminPage = () => (
  <RequireAdmin>
    <p>Admin only page</p>
  </RequireAdmin>
);

describe("visibleNav", () => {
  const items: NavItem[] = [
    { to: "/chats", label: "Chats", icon: () => null },
    { to: "/models", label: "Models", icon: () => null, adminOnly: true },
  ];
  it("hides adminOnly entries from members only", () => {
    expect(visibleNav(items, true).map((i) => i.label)).toEqual(["Chats", "Models"]);
    expect(visibleNav(items, false).map((i) => i.label)).toEqual(["Chats"]);
  });
});

describe("route guards", () => {
  it("lets an admin open an admin page", async () => {
    mockApi({ "GET /api/auth/me": () => testAdmin });
    renderApp("/admin-page", { "/admin-page": AdminPage });
    expect(await screen.findByText("Admin only page")).toBeTruthy();
  });

  it("sends a member from an admin page to Chats", async () => {
    mockApi({ "GET /api/auth/me": () => testMember });
    const { router } = renderApp("/admin-page", { "/admin-page": AdminPage });
    expect(await screen.findByText("Chats page")).toBeTruthy();
    expect(screen.queryByText("Admin only page")).toBeNull();
    expect(router.state.location.pathname).toBe("/chats");
  });
});

describe("shell navigation by role", () => {
  const expectNav = async (viewer: typeof testAdmin) => {
    mockApi({ "GET /api/auth/me": () => viewer });
    renderApp("/more", { "/more": MorePage }, Shell);
    const rails = await screen.findAllByRole("navigation", { name: "Primary" });
    const isAdmin = viewer.role === "admin";
    const railLabels = within(rails[0]!).getAllByRole("link").map((a) => a.getAttribute("aria-label"));
    expect(railLabels).toEqual([...visibleNav(sections, isAdmin).map((s) => s.label), "Settings", `Account: ${viewer.name}`]);
    const tabs = within(rails[1]!).getAllByRole("link").map((a) => a.textContent);
    expect(tabs).toEqual([...visibleNav(sections, isAdmin).filter((s) => s.tab).map((s) => s.label), "More"]);
    await waitFor(() => expect(screen.getAllByRole("listitem").length).toBe(visibleNav(moreSections, isAdmin).length));
    for (const hidden of [...sections, ...moreSections].filter((s: NavItem) => s.adminOnly && !isAdmin)) {
      expect(screen.queryByRole("link", { name: hidden.label })).toBeNull();
    }
  };
  it("admin", () => expectNav(testAdmin));
  it("member", () => expectNav(testMember));
});
