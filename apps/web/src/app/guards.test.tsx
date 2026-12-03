import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RequireAdmin } from "../lib/viewer.tsx";
import { renderApp } from "../test/app.tsx";
import { mockApi, resetFetch } from "../test/mockApi.ts";
import { testAdmin, testMember } from "../test/viewers.ts";
import { AdminLayout } from "../features/admin/AdminLayout.tsx";
import { KnowledgeLayout } from "../features/knowledge/KnowledgeLayout.tsx";
import { MorePage } from "../features/more/MorePage.tsx";
import { adminSection, moreSections, sections, visibleNav, type NavItem } from "./nav.ts";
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

  it("renders KnowledgeLayout tabs for /library and /memory", async () => {
    mockApi({ "GET /api/auth/me": () => testMember });
    renderApp("/library", {
      "/library": () => (
        <KnowledgeLayout>
          <p>Library body</p>
        </KnowledgeLayout>
      ),
      "/memory": () => (
        <KnowledgeLayout>
          <p>Memory body</p>
        </KnowledgeLayout>
      ),
    });
    expect(await screen.findByText("Library body")).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "Knowledge" });
    expect(within(nav).getByRole("link", { name: "Files (Library)" }).getAttribute("aria-current")).toBe("page");
    expect(within(nav).getByRole("link", { name: "Memory" }).getAttribute("aria-current")).toBeNull();
  });

  it("renders AdminLayout tabs for admins and redirects members to fallback", async () => {
    mockApi({ "GET /api/auth/me": () => testAdmin });
    renderApp("/settings", {
      "/settings": () => (
        <AdminLayout fallbackTo="/account">
          <p>Workspace body</p>
        </AdminLayout>
      ),
      "/account": () => <p>Account body</p>,
    });
    expect(await screen.findByText("Workspace body")).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "Admin" });
    expect(within(nav).getAllByRole("link").map((a) => a.textContent)).toEqual(["Models", "Usage", "Workspace"]);
    expect(within(nav).getByRole("link", { name: "Workspace" }).getAttribute("aria-current")).toBe("page");
  });

  it("redirects members from AdminLayout with fallbackTo=/account to /account", async () => {
    mockApi({ "GET /api/auth/me": () => testMember });
    const { router } = renderApp("/settings", {
      "/settings": () => (
        <AdminLayout fallbackTo="/account">
          <p>Workspace body</p>
        </AdminLayout>
      ),
      "/account": () => <p>Account body</p>,
    });
    expect(await screen.findByText("Account body")).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Admin" })).toBeNull();
    expect(router.state.location.pathname).toBe("/account");
  });
});

describe("shell navigation by role", () => {
  const expectNav = async (viewer: typeof testAdmin) => {
    mockApi({ "GET /api/auth/me": () => viewer });
    renderApp("/more", { "/more": MorePage }, Shell);
    const rails = await screen.findAllByRole("navigation", { name: "Primary" });
    const isAdmin = viewer.role === "admin";
    const railLabels = within(rails[0]!).getAllByRole("link").map((a) => a.getAttribute("aria-label"));
    expect(railLabels).toEqual([
      ...visibleNav(sections, isAdmin).map((s) => s.label),
      ...(isAdmin ? [adminSection.label] : []),
      `Account: ${viewer.name}`,
    ]);
    // Search trigger button lives in the rail.
    expect(within(rails[0]!).getByRole("button", { name: /^Search \(/ })).toBeTruthy();
    const tabs = within(rails[1]!).getAllByRole("link").map((a) => a.textContent);
    expect(tabs).toEqual([...visibleNav(sections, isAdmin).filter((s) => s.tab).map((s) => s.label), "More"]);
    await waitFor(() => expect(screen.getAllByRole("listitem").length).toBe(visibleNav(moreSections, isAdmin).length));
    for (const hidden of [...sections, adminSection, ...moreSections].filter((s: NavItem) => s.adminOnly && !isAdmin)) {
      expect(screen.queryByRole("link", { name: hidden.label })).toBeNull();
    }
  };
  it("admin", () => expectNav(testAdmin));
  it("member", () => expectNav(testMember));
});
