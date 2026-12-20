import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "../../test/render.tsx";
import { BrowsePage } from "./BrowsePage.tsx";
import type { BrowseSearch } from "./logic.ts";
import { RegistryReports } from "./RefreshRegistries.tsx";
import { detail, fakeServer, install, on, summary } from "./testkit.ts";

const catalog = [
  summary({ id: "github-mcp", name: "GitHub", type: "mcp", categories: ["engineering"], installedOn: "all" }),
  summary({ id: "pr-review", name: "Pull request review", categories: ["engineering", "writing"], installedOn: ["bot_atlas", "bot_juno"] }),
  summary({ id: "kit", name: "Code review kit", type: "bundle", categories: ["engineering"] }),
  summary({ id: "remote-thing", name: "Remote thing", categories: ["data"], source: "registry.example.com" }),
];

function serve(items = catalog) {
  return fakeServer(
    on("GET", "/api/marketplace/items", ({ url }) => {
      const type = url.searchParams.get("type");
      const q = url.searchParams.get("q")?.toLowerCase();
      const category = url.searchParams.get("category");
      return {
        body: {
          items: items.filter(
            (i) => (!type || i.type === type) && (!q || i.name.toLowerCase().includes(q)) && (!category || i.categories.includes(category)),
          ),
        },
      };
    }),
    on("GET", "/api/marketplace/items/kit", () => ({
      body: detail({ id: "kit", name: "Code review kit", type: "bundle", bundle: { items: ["pr-review", "release-notes", "github-mcp"] } }),
    })),
    on("GET", "/api/installs", () => ({
      body: { items: [install({ itemId: "github-mcp", version: "0.9.0" }), install({ itemId: "pr-review", botIds: ["bot_atlas", "bot_juno"] })] },
    })),
  );
}

function renderBrowse(search: BrowseSearch = {}) {
  const onSearch = vi.fn();
  const r = renderWithProviders(<BrowsePage search={search} onSearch={onSearch} />);
  return { ...r, onSearch };
}

describe("BrowsePage", () => {
  it("lists a newer numeric pre-release under Updates, but not an older one or the same stable", async () => {
    fakeServer(
      on("GET", "/api/marketplace/items", () => ({
        body: {
          items: [
            summary({ id: "beta", name: "Beta thing", version: "2.0.0-beta.10", installedOn: "all" }),
            summary({ id: "older", name: "Older thing", version: "2.0.0-beta.1", installedOn: "all" }),
            summary({ id: "stable", name: "Stable thing", version: "1.2.0", installedOn: "all" }),
          ],
        },
      })),
      on("GET", "/api/installs", () => ({
        body: {
          items: [
            install({ itemId: "beta", version: "2.0.0-beta.2" }),
            install({ itemId: "older", version: "2.0.0-beta.2" }),
            install({ itemId: "stable", version: "1.2" }),
          ],
        },
      })),
    );
    renderBrowse({ tab: "updates" });
    const grid = await screen.findByRole("list", { name: "Marketplace items" });
    await waitFor(() => expect(within(grid).getAllByRole("article")).toHaveLength(1));
    expect(within(grid).getByText("Beta thing")).toBeTruthy();
    expect(within(grid).getByText("Update available")).toBeTruthy();
  });

  it("shows cards with install state, type, and a marker on third-party items", async () => {
    const server = serve();
    renderBrowse();
    const grid = await screen.findByRole("list", { name: "Marketplace items" });
    const card = (name: string) => within(grid).getByRole("link", { name }).closest("article") as HTMLElement;
    expect(within(card("GitHub")).getByText("Installed on all bots")).toBeTruthy();
    expect(within(card("GitHub")).getByText("MCP server")).toBeTruthy();
    expect(within(card("GitHub")).getByText("Update available")).toBeTruthy();
    expect(within(card("Pull request review")).getByText("Installed on 2 bots")).toBeTruthy();
    expect(within(card("Code review kit")).getByRole("link", { name: "Install Code review kit" }).textContent).toBe("Install bundle");
    expect(within(card("Remote thing")).getByText("registry.example.com")).toBeTruthy();
    expect(within(card("GitHub")).queryByText(/^from/)).toBeNull();
    expect(within(card("Code review kit")).getByText("Bundle")).toBeTruthy();
    expect(server.calls.filter((call) => call.url.pathname.startsWith("/api/marketplace/items/"))).toHaveLength(0);
  });

  it("builds category chips from the items and puts the choice in the URL", async () => {
    serve();
    const { onSearch } = renderBrowse();
    const chips = await screen.findByRole("group", { name: "Categories" });
    await waitFor(() => expect(within(chips).getAllByRole("button").map((b) => b.textContent)).toEqual(["Everything", "Engineering", "Data", "Writing"]));
    await userEvent.click(within(chips).getByRole("button", { name: "Writing" }));
    expect(onSearch).toHaveBeenLastCalledWith({ category: "writing" });
  });

  it("switches type tabs and sends ?type for them", async () => {
    const server = serve();
    const { onSearch, unmount } = renderBrowse();
    await userEvent.click(await screen.findByRole("tab", { name: "MCP servers" }));
    expect(onSearch).toHaveBeenLastCalledWith({ tab: "mcp", category: undefined });
    unmount();
    renderBrowse({ tab: "mcp" });
    await screen.findByRole("link", { name: "GitHub" });
    expect(server.calls.some((c) => c.url.searchParams.get("type") === "mcp")).toBe(true);
    expect(screen.queryByRole("link", { name: "Pull request review" })).toBeNull();
  });

  it("filters the Installed tab on the client", async () => {
    serve();
    renderBrowse({ tab: "installed" });
    expect(await screen.findByRole("heading", { name: "Installed" })).toBeTruthy();
    await screen.findByRole("link", { name: "GitHub" });
    expect(screen.getByRole("link", { name: "Pull request review" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Code review kit" })).toBeNull();
  });

  it("debounces the search box into ?q", async () => {
    serve();
    const { onSearch } = renderBrowse();
    await screen.findByRole("link", { name: "GitHub" });
    await userEvent.type(screen.getByRole("searchbox", { name: "Search marketplace" }), "git");
    expect(onSearch).not.toHaveBeenCalledWith(expect.objectContaining({ q: "g" }));
    await waitFor(() => expect(onSearch).toHaveBeenLastCalledWith({ q: "git" }));
  });

  it("says when nothing matches and can clear the filters", async () => {
    const server = serve();
    const { onSearch } = renderBrowse({ q: "zzz" });
    expect(await screen.findByText("No items match")).toBeTruthy();
    expect(server.calls.find((c) => c.url.pathname === "/api/marketplace/items" && c.url.searchParams.get("q") === "zzz")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Clear search and filters" }));
    expect(onSearch).toHaveBeenLastCalledWith({ tab: undefined });
  });

  it("shows a readable error with retry", async () => {
    fakeServer(on("GET", "/api/marketplace/items", () => ({ status: 500, body: { error: { code: "boom", message: "The catalog could not be read." } } })));
    renderBrowse();
    expect(await screen.findByText("The catalog could not be read.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});

describe("RegistryReports", () => {
  it("reports each registry and explains an empty configuration", () => {
    const { unmount } = renderWithProviders(<RegistryReports reports={[]} />);
    return screen.findByText(/No remote registries are configured/).then(() => {
      unmount();
      renderWithProviders(
        <RegistryReports
          reports={[
            { url: "https://a.example/registry.json", source: "a.example", ok: true, items: 3, invalid: 1, shadowed: 0, problems: ["bad-item: Icon colour must look like #12ab34."] },
            { url: "https://b.example/registry.json", source: "b.example", ok: false, items: 0, invalid: 0, shadowed: 0, error: "HTTP 503", problems: [] },
          ]}
        />,
      );
      return Promise.all([
        screen.findByText("3 items loaded, 1 skipped as invalid."),
        screen.findByText("Failed: HTTP 503"),
        screen.findByText("bad-item: Icon colour must look like #12ab34."),
      ]);
    });
  });
});
