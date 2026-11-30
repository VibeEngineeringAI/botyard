/**
 * What the screens say about an item installed more than one way, all read from
 * the server's grants report (`GET /api/installs/:itemId/grants`), and what
 * they say after an uninstall, read back from the server afterwards.
 * The motivating case: an MCP server installed directly on one bot and through
 * a bundle on all bots. Removing the direct install leaves it on every bot with
 * its saved secret. Secret names are synthetic.
 */
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { MarketplaceItemDetail, PublicInstall } from "@botyard/core";
import { renderWithProviders, testMember } from "../../test/render.tsx";
import { InstallPanel } from "./InstallPanel.tsx";
import { qk } from "../../lib/queryKeys.ts";
import { grantsKey } from "./hooks.ts";
import { ItemPage } from "./ItemPage.tsx";
import { grantSources, lostLabel, type Grant, type InstallGrants, type RemovalEffect } from "./logic.ts";
import { bots, detail, fakeServer, grantsRoute, install, lastWrite, loadedMembers, on, type Call } from "./testkit.ts";

const secret = { name: "EXAMPLE_API_KEY", label: "Example key", required: true };
const mcp = detail({ id: "example-mcp", name: "Example MCP", type: "mcp", secrets: [secret] });
const names = { "example-mcp": "Example MCP", "dev-kit": "Dev kit" };
const direct = (botIds: Grant["botIds"], installedBy = "u_admin"): Grant => ({ kind: "direct", botIds, installedBy });
const kit = (botIds: Grant["botIds"], installedBy = "u_admin"): Grant => ({ kind: "bundle", bundleId: "dev-kit", botIds, installedBy });
const record = (over: Partial<PublicInstall> = {}) =>
  install({ itemId: "example-mcp", type: "mcp", botIds: ["bot_atlas"], installedBy: "u_admin", secretNames: ["EXAMPLE_API_KEY"], ...over });
const effect = (over: Partial<RemovalEffect>): RemovalEffect => ({
  itemId: "example-mcp", type: "mcp", before: ["bot_atlas"], after: null, grantsAfter: [], secretsKept: [], secretsDeleted: [], ...over,
});
function report(grants: Grant[], reach: Grant["botIds"], effects: RemovalEffect[] | { code: string; message: string }, over: Partial<InstallGrants> = {}): InstallGrants {
  return {
    install: record(),
    grants,
    reach,
    uninstall: Array.isArray(effects) ? { allowed: true, effects } : { allowed: false, ...effects },
    names,
    ...over,
  };
}
/** Directly on Atlas, and through Dev kit on all bots: removing the direct install hands it to the bundle. */
const handBack = report([direct(["bot_atlas"]), kit("all")], "all", [
  effect({ before: "all", after: "all", grantsAfter: [kit("all")], secretsKept: ["EXAMPLE_API_KEY"] }),
]);

/** Replies with `before` until the item is deleted, then with `after` (an InstallGrants, or a status for an error). */
function grantsSequence(before: InstallGrants, after: InstallGrants | number) {
  let deleted = false;
  return [
    on("DELETE", "/api/installs/example-mcp", () => {
      deleted = true;
      return { body: { ok: true } };
    }),
    grantsRoute("example-mcp", () =>
      !deleted ? { body: before } : typeof after === "number" ? { status: after, body: { error: { code: after === 404 ? "not_found" : "unavailable", message: "Install not found." } } } : { body: after },
    ),
  ];
}

function panel(item: MarketplaceItemDetail, viewer?: typeof testMember) {
  return renderWithProviders(<InstallPanel item={item} bots={bots} />, undefined, viewer ? { viewer } : {});
}

async function openConfirm(label: string) {
  const button = await screen.findByRole("button", { name: label });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  await userEvent.click(button);
  const dialog = screen.getByRole("dialog", { name: /\?$/ });
  await waitFor(() => expect(within(dialog).queryByText("Checking what else installs it…")).toBeNull());
  return dialog;
}

async function confirm(dialog: HTMLElement, label: string) {
  const button = within(dialog).getByRole("button", { name: label });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  await userEvent.click(button);
}

describe("wording helpers", () => {
  it("names the bots that lose an item, including every bot but some", () => {
    const name = (id: string) => id.replace("bot_", "");
    expect(lostLabel(["bot_atlas", "bot_juno"], ["bot_juno"], name)).toBe("atlas");
    expect(lostLabel(["bot_atlas"], "all", name)).toBeNull();
    expect(lostLabel("all", ["bot_atlas"], name)).toBe("every bot except atlas, including bots added later,");
    expect(lostLabel(["bot_atlas"], null, name)).toBe("atlas");
  });

  it("names what grants an item", () => {
    expect(grantSources([direct("all"), kit("all")], names)).toBe("its own install and the Dev kit bundle");
    expect(grantSources([kit("all")], names)).toBe("the Dev kit bundle");
  });
});

describe("an item that is installed directly and through a bundle", () => {
  it("shows the reach the server reports and every grant behind it", async () => {
    fakeServer(grantsRoute("example-mcp", () => ({ body: handBack })));
    panel({ ...mcp, install: record() });
    expect(await screen.findByText("Installed on all bots")).toBeTruthy();
    const list = screen.getByRole("list", { name: "Why bots have it" });
    expect(within(list).getByText("Its own install: Atlas")).toBeTruthy();
    expect(within(list).getByRole("link", { name: "Dev kit" }).getAttribute("href")).toBe("/marketplace/dev-kit");
  });

  it("says it stays on every bot with its secret, removes only the direct install, and reports what the server holds afterwards", async () => {
    const after = report([kit("all")], "all", { code: "installed_by_bundle", message: "x" }, { install: record({ viaBundle: "dev-kit", botIds: "all" }) });
    const server = fakeServer(...grantsSequence(handBack, after));
    panel({ ...mcp, install: record() });
    const dialog = await openConfirm("Remove its own install");
    expect(dialog.getAttribute("aria-label") ?? within(dialog).getByText("Remove Example MCP's own install?")).toBeTruthy();
    const text = dialog.textContent!;
    expect(text).toContain("No bot loses it. It stays on all bots, including bots added later, through the Dev kit bundle.");
    expect(text).toContain("Its saved secrets (EXAMPLE_API_KEY) are not deleted: they are deleted only when nothing installs it any more.");
    expect(text).toContain("you can uninstall it, or change its bots, on its page.");
    expect(text).not.toMatch(/are deleted\.|will lose v/);
    await confirm(dialog, "Remove");
    expect(await screen.findByText("Removed Example MCP's own install. It is still on all bots through the Dev kit bundle, with its saved secrets (EXAMPLE_API_KEY).")).toBeTruthy();
    expect(lastWrite(server)?.url.pathname).toBe("/api/installs/example-mcp");
  });

  it("says which bots lose it when the bundle covers fewer, for every bot and bots added later", async () => {
    fakeServer(grantsRoute("example-mcp", () => ({
      body: report([direct("all"), kit(["bot_atlas"])], "all", [effect({ before: "all", after: ["bot_atlas"], grantsAfter: [kit(["bot_atlas"])], secretsKept: ["EXAMPLE_API_KEY"] })]),
    })));
    panel({ ...mcp, install: record({ botIds: "all" }) });
    const dialog = await openConfirm("Remove its own install");
    expect(dialog.textContent).toContain("Every bot except Atlas, including bots added later, will lose it. It stays on Atlas through the Dev kit bundle.");
  });

  it("tells a member that an admin's all-bots bundle can only be changed by its installer or an admin", async () => {
    fakeServer(grantsRoute("example-mcp", () => ({
      body: report([direct(["bot_atlas"], testMember.id), kit("all")], "all", [effect({ before: "all", after: "all", grantsAfter: [kit("all")], secretsKept: ["EXAMPLE_API_KEY"] })], {
        install: record({ installedBy: testMember.id }),
      }),
    })));
    panel({ ...mcp, install: record({ installedBy: testMember.id }) }, testMember);
    expect((await screen.findByRole("list", { name: "Why bots have it" })).textContent).toContain("(installed by someone else)");
    const dialog = await openConfirm("Remove its own install");
    expect(dialog.textContent).toContain("someone else installed it on every bot. Only they or an admin can change or uninstall it.");
    expect(dialog.textContent).not.toContain("take the bots you manage off it");
  });

  it("marks a bot the bundle still covers as kept, not removed, when unchecked", async () => {
    fakeServer(grantsRoute("example-mcp", () => ({ body: report([direct(["bot_atlas", "bot_juno"]), kit(["bot_atlas"])], ["bot_atlas", "bot_juno"], []) })));
    panel({ ...mcp, install: record({ botIds: ["bot_atlas", "bot_juno"] }) });
    await screen.findByRole("list", { name: "Why bots have it" });
    const list = screen.getByRole("list", { name: "Choose bots" });
    await userEvent.click(within(list).getByLabelText(/^Atlas/));
    await userEvent.click(within(list).getByLabelText(/^Juno/));
    expect(within(list).getByText("Kept by bundle")).toBeTruthy();
    expect(within(list).getByText("Will remove")).toBeTruthy();
  });
});

describe("when the outcome is uncertain", () => {
  it("claims nothing and blocks the uninstall while the grants cannot be read, until a retry succeeds", async () => {
    let fail = true;
    const server = fakeServer(grantsRoute("example-mcp", () => (fail ? { status: 503, body: { error: { code: "unavailable", message: "Try again." } } } : { body: handBack })));
    panel({ ...mcp, install: record() });
    expect(await screen.findByText(/Couldn't check which bots have it/)).toBeTruthy();
    expect(screen.queryByText(/Installed on/)).toBeNull();
    expect((screen.getByRole("button", { name: "Uninstall" }) as HTMLButtonElement).disabled).toBe(true);
    expect(document.body.textContent).not.toMatch(/deleted|will lose/);
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Remove its own install" })).toBeTruthy();
    expect(lastWrite(server)).toBeUndefined();
  });

  it("reports what actually happened when someone else's grant appeared between the preview and the uninstall", async () => {
    const before = report([direct(["bot_atlas"])], ["bot_atlas"], [effect({ secretsDeleted: ["EXAMPLE_API_KEY"] })]);
    const after = report([kit("all")], "all", { code: "installed_by_bundle", message: "x" }, { install: record({ viaBundle: "dev-kit", botIds: "all" }) });
    fakeServer(...grantsSequence(before, after));
    panel({ ...mcp, install: record() });
    const dialog = await openConfirm("Uninstall");
    expect(dialog.textContent).toContain("Atlas will lose v1.0.0, and its saved secrets (EXAMPLE_API_KEY) are deleted.");
    await confirm(dialog, "Uninstall");
    const toast = await screen.findByText(/^Removed Example MCP's own install\./);
    expect(toast.textContent).toBe("Removed Example MCP's own install. It is still on all bots through the Dev kit bundle, with its saved secrets (EXAMPLE_API_KEY).");
    expect(screen.queryByText(/secrets were deleted/)).toBeNull();
  });

  it("blocks the confirmation again when the re-check on opening it fails", async () => {
    let fail = false;
    const server = fakeServer(grantsRoute("example-mcp", () => (fail ? { status: 503, body: { error: { code: "unavailable", message: "Try again." } } } : { body: handBack })));
    panel({ ...mcp, install: record() });
    const button = await screen.findByRole("button", { name: "Remove its own install" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fail = true;
    await userEvent.click(button);
    const dialog = screen.getByRole("dialog", { name: /\?$/ });
    expect(await within(dialog).findByText(/so it can't be confirmed yet/)).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: /^(Remove|Uninstall)$/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(dialog.textContent).not.toMatch(/stays on|not deleted/);
    expect(lastWrite(server)).toBeUndefined();
  });

  it("says a withdrawn bundle can only be uninstalled, not changed", async () => {
    fakeServer(grantsRoute("example-mcp", () => ({ body: { ...handBack, delisted: ["dev-kit"] } })));
    panel({ ...mcp, install: record() });
    const dialog = await openConfirm("Remove its own install");
    expect(dialog.textContent).toContain("no longer in the catalog, so it can only be uninstalled.");
    expect(dialog.textContent).not.toContain("change its bots");
  });

  it("only says the request went through when the result cannot be read back", async () => {
    fakeServer(...grantsSequence(report([direct(["bot_atlas"])], ["bot_atlas"], [effect({ secretsDeleted: ["EXAMPLE_API_KEY"] })]), 503));
    panel({ ...mcp, install: record() });
    await confirm(await openConfirm("Uninstall"), "Uninstall");
    expect(await screen.findByText("The uninstall of Example MCP went through, but what is still installed could not be checked. Reload to see.")).toBeTruthy();
    expect(screen.queryByText(/secrets were deleted/)).toBeNull();
  });

  it("says the secrets were deleted only once the server no longer has the install", async () => {
    fakeServer(...grantsSequence(report([direct(["bot_atlas"])], ["bot_atlas"], [effect({ secretsDeleted: ["EXAMPLE_API_KEY"] })]), 404));
    panel({ ...mcp, install: record() });
    await confirm(await openConfirm("Uninstall"), "Uninstall");
    expect(await screen.findByText("Example MCP uninstalled from every bot. Its saved secrets were deleted.")).toBeTruthy();
  });
});

describe("uninstalling a bundle", () => {
  it("lists each affected item from the server's preview, then reports which are really gone", async () => {
    const bundleRecord = install({ itemId: "dev-kit", type: "bundle", botIds: "all", installedBy: "u_admin" });
    const preview: InstallGrants = {
      install: bundleRecord, grants: [], reach: "all", names: { ...names, "notes-skill": "Notes" },
      uninstall: { allowed: true, effects: [
        effect({ itemId: "dev-kit", type: "bundle", before: "all" }),
        effect({ itemId: "example-mcp", before: "all", after: ["bot_atlas"], grantsAfter: [direct(["bot_atlas"])], secretsKept: ["EXAMPLE_API_KEY"] }),
        effect({ itemId: "notes-skill", type: "skill", before: "all", secretsDeleted: ["EXAMPLE_NOTES_TOKEN"] }),
      ] },
    };
    fakeServer(
      grantsRoute("dev-kit", () => ({ body: preview })),
      on("DELETE", "/api/installs/dev-kit", () => ({ body: { ok: true } })),
      on("GET", "/api/installs", () => ({ body: { items: [record()] } })),
    );
    const bundle = detail({ id: "dev-kit", name: "Dev kit", type: "bundle", bundle: { items: ["example-mcp", "notes-skill"] }, install: bundleRecord });
    renderWithProviders(<InstallPanel item={bundle} members={loadedMembers([{ ...mcp, install: record() }, detail({ id: "notes-skill", name: "Notes" })])} bots={bots} />);
    const dialog = await openConfirm("Uninstall");
    const text = dialog.textContent!;
    expect(text).toContain("All bots lose what only this bundle gave them.");
    expect(text).toContain("Example MCP stays on Atlas through its own install, and keeps its saved secrets (EXAMPLE_API_KEY). Every bot except Atlas, including bots added later, lose it.");
    expect(text).toContain("Notes is uninstalled and its saved secrets (EXAMPLE_NOTES_TOKEN) are deleted.");
    await confirm(dialog, "Uninstall");
    expect(await screen.findByText("Dev kit uninstalled. Notes is no longer installed, with any saved secrets it had. Example MCP is still installed.")).toBeTruthy();
  });
});

describe("the item page", () => {
  const notInCatalog = on("GET", /^\/api\/marketplace\/items\/gone-mcp$/, () => ({ status: 404, body: { error: { code: "not_found", message: "Marketplace item not found." } } }));
  const botsRoute = on("GET", "/api/bots", () => ({ body: { items: bots } }));

  it("shows an installed item that left the catalog under its installed name, and lets its installer uninstall it", async () => {
    const gone = install({ itemId: "gone-mcp", type: "mcp", botIds: ["bot_wren"], installedBy: "u_admin", secretNames: ["EXAMPLE_API_KEY"] });
    let deleted = false;
    const server = fakeServer(
      notInCatalog,
      botsRoute,
      on("DELETE", "/api/installs/gone-mcp", () => ((deleted = true), { body: { ok: true } })),
      grantsRoute("gone-mcp", () => deleted
        ? { status: 404, body: { error: { code: "not_found", message: "Install not found." } } }
        : { body: { ...report([direct(["bot_wren"])], ["bot_wren"], [effect({ itemId: "gone-mcp", before: ["bot_wren"], secretsDeleted: ["EXAMPLE_API_KEY"] })]), install: gone, names: { "gone-mcp": "Gone server" } } }),
    );
    renderWithProviders(<ItemPage itemId="gone-mcp" openInstall />);
    expect(await screen.findByRole("heading", { name: "Gone server" })).toBeTruthy();
    expect(screen.getByText(/no longer in the catalog: its registry stopped listing it/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Save changes|Update/ })).toBeNull();
    const dialog = await openConfirm("Uninstall");
    expect(dialog.textContent).toContain("Wren will lose v1.0.0, and its saved secrets (EXAMPLE_API_KEY) are deleted.");
    await confirm(dialog, "Uninstall");
    await waitFor(() => expect(lastWrite(server)?.url.pathname).toBe("/api/installs/gone-mcp"));
    expect(await screen.findByText("Gone server uninstalled from every bot. Its saved secrets were deleted.")).toBeTruthy();
    // The page follows the server: nothing is installed any more.
    expect(await screen.findByText("Item not found")).toBeTruthy();
  });

  it("does not let someone who did not install it uninstall it", async () => {
    const gone = install({ itemId: "gone-mcp", type: "mcp", botIds: ["bot_wren"], installedBy: "u_other" });
    fakeServer(notInCatalog, botsRoute, grantsRoute("gone-mcp", () => ({
      body: { ...report([direct(["bot_wren"], "u_other")], ["bot_wren"], { code: "not_owner", message: "Only the person who installed gone-mcp or an admin can remove it." }), install: gone },
    })));
    renderWithProviders(<ItemPage itemId="gone-mcp" openInstall />, undefined, { viewer: testMember });
    expect(await screen.findByText("No longer in the catalog")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Uninstall" })).toBeNull();
  });

  it("says Item not found only when the server says it is not installed either", async () => {
    fakeServer(notInCatalog, grantsRoute("gone-mcp", () => ({ status: 404, body: { error: { code: "not_found", message: "Install not found." } } })));
    renderWithProviders(<ItemPage itemId="gone-mcp" />);
    expect(await screen.findByText("Item not found")).toBeTruthy();
  });

  it("does not call an item absent when checking its install failed", async () => {
    let calls: Call[] = [];
    calls = fakeServer(notInCatalog, grantsRoute("gone-mcp", () => ({ status: 503, body: { error: { code: "unavailable", message: "Try again." } } }))).calls;
    renderWithProviders(<ItemPage itemId="gone-mcp" />);
    expect(await screen.findByText("Couldn't check this item")).toBeTruthy();
    expect(screen.queryByText("Item not found")).toBeNull();
    expect(calls.some((c) => c.url.pathname === "/api/installs/gone-mcp/grants")).toBe(true);
  });

  it("shows the server's reach for a listed item", async () => {
    fakeServer(
      on("GET", "/api/marketplace/items/example-mcp", () => ({ body: { ...mcp, install: record() } })),
      grantsRoute("example-mcp", () => ({ body: handBack })),
      botsRoute,
    );
    renderWithProviders(<ItemPage itemId="example-mcp" openInstall />);
    expect(await screen.findByRole("list", { name: "Why bots have it" })).toBeTruthy();
    expect(screen.getAllByText(/Installed on all bots/).length).toBeGreaterThan(0);
  });

  it("stops claiming the server's reach once re-reading it fails", async () => {
    let fail = false;
    fakeServer(
      on("GET", "/api/marketplace/items/example-mcp", () => ({ body: { ...mcp, install: record() } })),
      grantsRoute("example-mcp", () => (fail ? { status: 503, body: { error: { code: "unavailable", message: "Try again." } } } : { body: handBack })),
      botsRoute,
    );
    // Without the install sheet open, the narrow-screen bar is what shows the reach.
    const { client } = renderWithProviders(<ItemPage itemId="example-mcp" />);
    expect((await screen.findAllByText(/Installed on all bots/)).length).toBeGreaterThan(0);
    fail = true;
    await client.refetchQueries({ queryKey: grantsKey("example-mcp") });
    await waitFor(() => expect(client.getQueryState(grantsKey("example-mcp"))?.status).toBe("error"));
    expect(screen.queryAllByText(/Installed on all bots/)).toEqual([]);
    expect(screen.getByText("Installed")).toBeTruthy();
  });

  it("switches to the delisted view when a re-read finds the item gone from the catalog", async () => {
    let delisted = false;
    fakeServer(
      on("GET", "/api/marketplace/items/example-mcp", () =>
        delisted ? { status: 404, body: { error: { code: "not_found", message: "Marketplace item not found." } } } : { body: { ...mcp, install: record() } },
      ),
      grantsRoute("example-mcp", () => ({ body: { ...handBack, install: record() } })),
      botsRoute,
    );
    const { client } = renderWithProviders(<ItemPage itemId="example-mcp" openInstall />);
    expect(await screen.findByRole("button", { name: "Save changes" })).toBeTruthy();
    delisted = true;
    await client.refetchQueries({ queryKey: qk.marketplace.item("example-mcp") });
    expect(await screen.findByText(/no longer in the catalog: its registry stopped listing it/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });
});
