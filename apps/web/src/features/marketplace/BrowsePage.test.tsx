import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { BrowsePage } from "./BrowsePage.tsx";
import { MarketplacePage } from "./MarketplacePage.tsx";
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

  it("offers the Updates tab in the header tab list, so phones without the sections column can reach it", async () => {
    serve();
    const { onSearch } = renderBrowse();
    const tabs = await screen.findByRole("tablist", { name: "Item type" });
    expect(within(tabs).getAllByRole("tab").map((t) => t.textContent)).toEqual(["All", "Skills", "MCP servers", "Bundles", "Installed", "Updates"]);
    await userEvent.click(within(tabs).getByRole("tab", { name: "Updates" }));
    expect(onSearch).toHaveBeenLastCalledWith({ tab: "updates", category: undefined });
  });

  it("lists items with a newer catalog version on the Updates tab", async () => {
    serve();
    renderBrowse({ tab: "updates" });
    expect(await screen.findByRole("heading", { name: "Updates available" })).toBeTruthy();
    expect(await screen.findByRole("link", { name: "GitHub" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Updates" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("link", { name: "Pull request review" })).toBeNull();
  });

  it("does not claim everything is up to date while the installs are still loading", async () => {
    const server = serve();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input), "http://test.local").pathname === "/api/installs") await gate;
      return server.fetch(input, init);
    }) as typeof fetch);
    renderBrowse({ tab: "updates" });
    await waitFor(() => expect(server.calls.some((c) => c.url.pathname === "/api/marketplace/items")).toBe(true));
    // Let the catalog settle; the installs request is still held back.
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByRole("status", { name: "Loading items" })).toBeTruthy();
    expect(screen.queryByText("Everything is up to date")).toBeNull();
    release();
    expect(await screen.findByRole("link", { name: "GitHub" })).toBeTruthy();
    expect(screen.queryByText("Everything is up to date")).toBeNull();
  });

  it("says when updates can't be checked and retries the installs request", async () => {
    let installsCalls = 0;
    const server = fakeServer(
      on("GET", "/api/marketplace/items", () => ({ body: { items: catalog } })),
      on("GET", "/api/installs", () =>
        ++installsCalls === 1
          ? { status: 500, body: { error: { code: "boom", message: "Installs could not be read." } } }
          : { body: { items: [install({ itemId: "github-mcp", version: "0.9.0" })] } },
      ),
    );
    renderBrowse({ tab: "updates" });
    expect(await screen.findByText("Couldn't check for updates")).toBeTruthy();
    expect(screen.getByText("Installs could not be read.")).toBeTruthy();
    expect(screen.queryByText("Everything is up to date")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: "GitHub" })).toBeTruthy();
    expect(screen.queryByText("Couldn't check for updates")).toBeNull();
    expect(server.calls.filter((c) => c.url.pathname === "/api/installs")).toHaveLength(2);
  });

  it("never presents stale data as confirmed after a refetch fails, in the list and the sidebar, and recovers on retry", async () => {
    // Installs: 1st call ok with nothing newer, 2nd call 503, 3rd call ok with an update.
    const replies = [
      { body: { items: [install({ itemId: "github-mcp" })] } },
      { status: 503, body: { error: { code: "unavailable", message: "The installs service is unavailable." } } },
      { body: { items: [install({ itemId: "github-mcp", version: "0.9.0" })] } },
    ];
    let n = 0;
    const server = fakeServer(
      on("GET", "/api/marketplace/items", () => ({ body: { items: catalog } })),
      on("GET", "/api/installs", () => replies[Math.min(n++, replies.length - 1)]!),
    );
    const { client } = renderWithProviders(
      <>
        <MarketplacePage />
        <BrowsePage search={{ tab: "updates" }} onSearch={vi.fn()} />
      </>,
    );
    const updatesCount = () => {
      const link = within(screen.getByRole("navigation", { name: "Marketplace" })).getByRole("link", { name: /Updates available/ });
      return link.lastElementChild!.textContent;
    };

    // 1. Fresh, empty result: a confirmed "up to date" and a real 0.
    expect(await screen.findByText("Everything is up to date")).toBeTruthy();
    expect(updatesCount()).toBe("0");

    // 2. The refetch fails: the cached empty result is no longer presented as confirmed.
    await client.refetchQueries({ queryKey: ["marketplace"] });
    expect(await screen.findByText("Couldn't check for updates")).toBeTruthy();
    expect(screen.getByText("The installs service is unavailable.")).toBeTruthy();
    expect(screen.queryByText("Everything is up to date")).toBeNull();
    expect(updatesCount()).toBe("–count unavailable");

    // 3. Retry succeeds: the update shows in the list and the count.
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: "GitHub" })).toBeTruthy();
    expect(screen.queryByText("Couldn't check for updates")).toBeNull();
    await waitFor(() => expect(updatesCount()).toBe("1"));
    expect(server.calls.filter((c) => c.url.pathname === "/api/installs")).toHaveLength(3);
  });

  it("marks shown updates as possibly out of date when a refetch fails, with retry", async () => {
    const replies = [
      { body: { items: [install({ itemId: "github-mcp", version: "0.9.0" })] } },
      { status: 503, body: { error: { code: "unavailable", message: "The installs service is unavailable." } } },
      { body: { items: [install({ itemId: "github-mcp", version: "0.9.0" })] } },
    ];
    let n = 0;
    fakeServer(
      on("GET", "/api/marketplace/items", () => ({ body: { items: catalog } })),
      on("GET", "/api/installs", () => replies[Math.min(n++, replies.length - 1)]!),
    );
    const { client } = renderBrowse({ tab: "updates" });
    expect(await screen.findByRole("link", { name: "GitHub" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    await client.refetchQueries({ queryKey: ["marketplace"] });
    const notice = await screen.findByRole("alert");
    expect(notice.textContent).toContain("These results may be out of date.");
    expect(screen.getByRole("link", { name: "GitHub" })).toBeTruthy();
    await userEvent.click(within(notice).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByRole("link", { name: "GitHub" })).toBeTruthy();
  });

  it("retries both lists from one Try again when both fail on first load of the Updates tab", async () => {
    let itemsCalls = 0;
    let installsCalls = 0;
    const fail = { status: 503, body: { error: { code: "unavailable", message: "The marketplace is unavailable." } } };
    fakeServer(
      on("GET", "/api/marketplace/items", () => (++itemsCalls === 1 ? fail : { body: { items: catalog } })),
      on("GET", "/api/installs", () => (++installsCalls === 1 ? fail : { body: { items: [install({ itemId: "github-mcp", version: "0.9.0" })] } })),
    );
    renderBrowse({ tab: "updates" });
    expect(await screen.findByText("Couldn't check for updates")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: "GitHub" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect([itemsCalls, installsCalls]).toEqual([2, 2]);
  });

  it("does not confirm an empty Installed tab from a catalog whose refetch failed", async () => {
    const replies = [
      { body: { items: [summary({ id: "kit", name: "Code review kit" })] } },
      { status: 503, body: { error: { code: "unavailable", message: "The catalog is unavailable." } } },
      { body: { items: [summary({ id: "kit", name: "Code review kit", installedOn: "all" })] } },
    ];
    let n = 0;
    fakeServer(
      on("GET", "/api/marketplace/items", () => replies[Math.min(n++, replies.length - 1)]!),
      on("GET", "/api/installs", () => ({ body: { items: [] } })),
    );
    const { client } = renderBrowse({ tab: "installed" });
    expect(await screen.findByText("Nothing installed yet")).toBeTruthy();
    await client.refetchQueries({ queryKey: ["marketplace", "items"] });
    expect(await screen.findByText("Couldn't refresh this list")).toBeTruthy();
    expect(screen.queryByText("Nothing installed yet")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: "Code review kit" })).toBeTruthy();
  });

  it("does not call the Installed tab empty while the installs list is loading or after it fails", async () => {
    // The only install has left the catalog, so the installs list is the only place it shows up.
    let installsCalls = 0;
    const server = fakeServer(
      on("GET", "/api/marketplace/items", () => ({ body: { items: [summary({ id: "kit", name: "Code review kit" })] } })),
      on("GET", "/api/installs", () =>
        ++installsCalls === 1
          ? { status: 503, body: { error: { code: "unavailable", message: "Installs could not be read." } } }
          : { body: { items: [install({ itemId: "gone-mcp", type: "mcp" })] } },
      ),
    );
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input), "http://test.local").pathname === "/api/installs") await gate;
      return server.fetch(input, init);
    }) as typeof fetch);
    renderBrowse({ tab: "installed" });
    await waitFor(() => expect(server.calls.some((c) => c.url.pathname === "/api/marketplace/items")).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByRole("status", { name: "Loading items" })).toBeTruthy();
    expect(screen.queryByText("Nothing installed yet")).toBeNull();
    release();
    expect(await screen.findByText("Couldn't refresh this list")).toBeTruthy();
    expect(screen.getByText("Installs could not be read.")).toBeTruthy();
    expect(screen.queryByText("Nothing installed yet")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: "gone-mcp" })).toBeTruthy();
    expect(screen.queryByText("Nothing installed yet")).toBeNull();
  });

  it("does not abort and re-send a retry that is still in flight when Try again is pressed twice", async () => {
    // Cached results are on screen (a refetch failed), which is when a second refetch would cancel the first.
    let itemsCalls = 0;
    const server = fakeServer(
      on("GET", "/api/marketplace/items", () =>
        ++itemsCalls === 2 ? { status: 503, body: { error: { code: "unavailable", message: "The marketplace is unavailable." } } } : { body: { items: catalog } },
      ),
      on("GET", "/api/installs", () => ({ body: { items: [] } })),
    );
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input), "http://test.local").pathname === "/api/marketplace/items" && itemsCalls >= 2) await gate;
      return server.fetch(input, init);
    }) as typeof fetch);
    const { client } = renderBrowse();
    expect(await screen.findByRole("link", { name: "GitHub" })).toBeTruthy();
    await client.refetchQueries({ queryKey: ["marketplace", "items"] });
    const retry = await screen.findByRole("button", { name: "Try again" });
    await userEvent.click(retry);
    await userEvent.click(retry);
    release();
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(itemsCalls).toBe(3);
  });

  it("flags cards whose update badges may be stale after the installs refetch fails", async () => {
    const replies = [
      { body: { items: [install({ itemId: "github-mcp", version: "0.9.0" })] } },
      { status: 503, body: { error: { code: "unavailable", message: "The installs service is unavailable." } } },
    ];
    let n = 0;
    fakeServer(
      on("GET", "/api/marketplace/items", () => ({ body: { items: catalog } })),
      on("GET", "/api/installs", () => replies[Math.min(n++, replies.length - 1)]!),
    );
    const { client } = renderBrowse();
    await screen.findByText("Update available");
    expect(screen.queryByRole("alert")).toBeNull();
    await client.refetchQueries({ queryKey: ["marketplace", "installs"] });
    const notice = await screen.findByRole("alert");
    expect(notice.textContent).toContain("Couldn't refresh the marketplace.");
    expect(notice.textContent).toContain("These results may be out of date.");
    expect(within(notice).getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("says everything is up to date once the installs load with nothing newer", async () => {
    fakeServer(
      on("GET", "/api/marketplace/items", () => ({ body: { items: catalog } })),
      on("GET", "/api/installs", () => ({ body: { items: [install({ itemId: "github-mcp" })] } })),
    );
    renderBrowse({ tab: "updates" });
    expect(await screen.findByText("Everything is up to date")).toBeTruthy();
  });

  it("does not show the previous tab's placeholder results as the Updates list", async () => {
    const server = fakeServer(
      on("GET", "/api/marketplace/items", ({ url }) => {
        const type = url.searchParams.get("type");
        const items = [
          summary({ id: "github-mcp", name: "GitHub", type: "mcp", installedOn: "all" }),
          summary({ id: "pr-review", name: "Pull request review", version: "2.0.0", installedOn: "all" }),
        ];
        return { body: { items: items.filter((i) => !type || i.type === type) } };
      }),
      // Both have updates, so the MCP tab's cached results would be a partial Updates list.
      on("GET", "/api/installs", () => ({ body: { items: [install({ itemId: "github-mcp", version: "0.9.0" }), install({ itemId: "pr-review" })] } })),
    );
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://test.local");
      if (url.pathname === "/api/marketplace/items" && !url.searchParams.get("type") && url.searchParams.size === 0) await gate;
      return server.fetch(input, init);
    }) as typeof fetch);
    function Harness() {
      const [search, setSearch] = useState<BrowseSearch>({ tab: "mcp" });
      return <BrowsePage search={search} onSearch={setSearch} />;
    }
    renderWithProviders(<Harness />);
    await screen.findByRole("link", { name: "GitHub" });
    await waitFor(() => expect(server.calls.some((c) => c.url.pathname === "/api/installs")).toBe(true));
    await userEvent.click(screen.getByRole("tab", { name: "Updates" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText("Everything is up to date")).toBeNull();
    expect(screen.getByRole("status", { name: "Loading items" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "GitHub" })).toBeNull();
    release();
    expect(await screen.findByRole("link", { name: "Pull request review" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "GitHub" })).toBeTruthy();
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
