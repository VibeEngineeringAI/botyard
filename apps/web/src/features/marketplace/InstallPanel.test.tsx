import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { setFetch } from "../../lib/api.ts";
import { fireEvent } from "@testing-library/react";
import { qk } from "../../lib/queryKeys.ts";
import { renderWithProviders, testMember } from "../../test/render.tsx";
import { InstallPanel } from "./InstallPanel.tsx";
import type { ItemDetail, MemberState } from "./logic.ts";
import { bots, detail, fakeServer, grantsRoute, install, lastWrite, loadedMembers, on } from "./testkit.ts";

const token = { name: "GITHUB_TOKEN", label: "GitHub token", description: "A fine-grained token.", required: true };
const github = detail({ id: "github-mcp", name: "GitHub", type: "mcp", secrets: [token], version: "1.1.0" });

function okPut() {
  return on("PUT", /^\/api\/installs\//, ({ url, body }) => ({
    body: install({ itemId: url.pathname.split("/").pop()!, ...(body as object), secretNames: [] }),
  }));
}

function renderPanel(item: ItemDetail, extra: { members?: ItemDetail[] | MemberState; client?: QueryClient } = {}) {
  const members = Array.isArray(extra.members) ? loadedMembers(extra.members) : extra.members;
  return renderWithProviders(<InstallPanel item={item} members={members} bots={bots} />, extra.client);
}

describe("InstallPanel", () => {
  it("sends one install when the form is submitted again while the first is in flight", async () => {
    const server = fakeServer(okPut());
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let puts = 0;
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") {
        puts++;
        await gate;
      }
      return server.fetch(input, init);
    }) as typeof fetch);
    renderPanel(github);
    await userEvent.type(await screen.findByLabelText(/GitHub token/), "ghp_secret");
    const form = screen.getByRole("form", { name: "Install GitHub" });
    fireEvent.submit(form);
    await waitFor(() => expect(puts).toBe(1));
    // A submit that does not go through the (now busy) button, such as Enter from a script or an assistive tool.
    fireEvent.submit(form);
    release();
    await waitFor(() => expect(server.calls.filter((c) => c.method === "PUT")).toHaveLength(puts));
    expect(puts).toBe(1);
  });

  it("installs on all bots with a typed secret", async () => {
    const server = fakeServer(okPut());
    renderPanel(github);
    const field = await screen.findByLabelText(/GitHub token/);
    expect(field.getAttribute("type")).toBe("password");
    expect(screen.getByText("· required")).toBeTruthy();
    await userEvent.type(field, "ghp_secret");
    await userEvent.click(screen.getByRole("button", { name: "Install on all bots" }));
    await waitFor(() => expect(lastWrite(server)?.method).toBe("PUT"));
    expect(lastWrite(server)?.url.pathname).toBe("/api/installs/github-mcp");
    expect(lastWrite(server)?.body).toEqual({ botIds: "all", secrets: { GITHUB_TOKEN: "ghp_secret" }, version: "1.1.0" });
    expect(await screen.findByText("GitHub installed on all bots.")).toBeTruthy();
  });

  it("blocks sending when a required secret is missing and says which", async () => {
    const server = fakeServer(okPut());
    renderPanel(github);
    await userEvent.click(await screen.findByRole("button", { name: "Install on all bots" }));
    expect(within(screen.getByRole("alert")).getByText("Fill in GitHub token to install GitHub.")).toBeTruthy();
    expect(screen.getByText("GitHub token is required.")).toBeTruthy();
    expect(server.calls).toHaveLength(0);
  });

  it("installs on chosen bots, with avatars and per-bot status", async () => {
    const server = fakeServer(okPut());
    renderPanel(detail({ id: "pr-review", name: "Pull request review" }));
    await userEvent.click(await screen.findByRole("radio", { name: "Specific bots" }));
    const list = screen.getByRole("list", { name: "Choose bots" });
    expect(within(list).getAllByRole("checkbox")).toHaveLength(3);
    await userEvent.click(within(list).getByLabelText("Juno"));
    await userEvent.click(within(list).getByLabelText("Atlas"));
    await userEvent.click(screen.getByRole("button", { name: "Install on 2 bots" }));
    await waitFor(() => expect(lastWrite(server)?.body).toEqual({ botIds: ["bot_juno", "bot_atlas"], version: "1.0.0" }));
  });

  it("refuses an empty bot choice", async () => {
    const server = fakeServer(okPut());
    renderPanel(detail({ id: "pr-review" }));
    await userEvent.click(await screen.findByRole("radio", { name: "Specific bots" }));
    await userEvent.click(screen.getByRole("button", { name: "Install" }));
    expect(screen.getByRole("alert").textContent).toContain("Choose at least one bot");
    expect(server.calls).toHaveLength(0);
  });

  it("shows saved secrets as saved, keeps them when left empty, and updates only when asked", async () => {
    const record = install({ itemId: "github-mcp", type: "mcp", version: "1.0.0", botIds: ["bot_wren"], secretNames: ["GITHUB_TOKEN"] });
    const server = fakeServer(
      okPut(),
      grantsRoute("github-mcp", () => ({ body: { install: record, grants: [{ kind: "direct", botIds: ["bot_wren"] }], reach: ["bot_wren"], uninstall: { allowed: true, effects: [] }, names: {} } })),
    );
    const installed = { ...github, install: record };
    renderPanel(installed);
    expect(await screen.findByText("· saved")).toBeTruthy();
    expect(screen.getByText(/Leave this empty to keep it/)).toBeTruthy();
    expect(await screen.findByText("Installed on Wren")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Specific bots" }).getAttribute("aria-checked")).toBe("true");
    expect(within(screen.getByRole("list", { name: "Choose bots" })).getByText("Installed")).toBeTruthy();
    // Unchecking an installed bot is flagged before saving.
    await userEvent.click(screen.getByLabelText("Atlas"));
    expect(screen.getByText("Will add")).toBeTruthy();
    expect(screen.getByText("v1.1.0 available")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Keep v1.0.0" }).getAttribute("aria-checked")).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(lastWrite(server)?.body).toEqual({ botIds: ["bot_wren", "bot_atlas"] }));
    await userEvent.click(screen.getByRole("radio", { name: "Update to v1.1.0" }));
    await userEvent.click(screen.getByRole("button", { name: "Update to v1.1.0" }));
    await waitFor(() => expect(lastWrite(server)?.body).toEqual({ botIds: ["bot_wren", "bot_atlas"], version: "1.1.0" }));
  });

  it("replaces a saved secret when a new value is typed", async () => {
    const server = fakeServer(okPut());
    renderPanel({ ...github, version: "1.0.0", install: install({ itemId: "github-mcp", secretNames: ["GITHUB_TOKEN"] }) });
    await userEvent.type(await screen.findByLabelText(/GitHub token/), "new-value");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(lastWrite(server)?.body).toEqual({ botIds: "all", secrets: { GITHUB_TOKEN: "new-value" } }));
  });

  it("shows the server's validation message next to the form", async () => {
    fakeServer(on("PUT", "/api/installs/pr-review", () => ({ status: 400, body: { error: { code: "invalid_request", message: "Bot bot_juno does not exist." } } })));
    renderPanel(detail({ id: "pr-review" }));
    await userEvent.click(await screen.findByRole("button", { name: "Install on all bots" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Bot bot_juno does not exist.");
  });

  it("offers no uninstall when the server says only a bundle can remove it, and says why", async () => {
    const record = install({ itemId: "time-mcp", type: "mcp", viaBundle: "incident-response", botIds: ["bot_wren"] });
    const message = "This item was installed by the Incident response bundle. Uninstall the bundle instead.";
    const server = fakeServer(
      grantsRoute("time-mcp", () => ({
        body: { install: record, grants: [{ kind: "bundle", bundleId: "incident-response", botIds: ["bot_wren"] }], reach: ["bot_wren"], uninstall: { allowed: false, code: "installed_by_bundle", message }, names: { "incident-response": "Incident response" } },
      })),
    );
    renderPanel(detail({ id: "time-mcp", name: "Time", type: "mcp", install: record }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.getByText(/Installed as part of the/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Uninstall|Remove/ })).toBeNull();
    expect(lastWrite(server)).toBeUndefined();
  });

  it("shows the server's refusal as a sentence when an uninstall races a change", async () => {
    const record = install({ itemId: "time-mcp", type: "mcp", botIds: ["bot_wren"] });
    const server = fakeServer(
      grantsRoute("time-mcp", () => ({
        body: { install: record, grants: [{ kind: "direct", botIds: ["bot_wren"] }], reach: ["bot_wren"], names: { "time-mcp": "Time" },
          uninstall: { allowed: true, effects: [{ itemId: "time-mcp", type: "mcp", before: ["bot_wren"], after: null, grantsAfter: [], secretsKept: [], secretsDeleted: [] }] } },
      })),
      on("DELETE", "/api/installs/time-mcp", () => ({ status: 409, body: { error: { code: "installed_by_bundle", message: "This item was installed by the Incident response bundle. Uninstall the bundle instead." } } })),
    );
    renderPanel(detail({ id: "time-mcp", name: "Time", type: "mcp", install: record }));
    await userEvent.click(await screen.findByRole("button", { name: "Uninstall" }));
    const dialog = screen.getByRole("dialog", { name: "Uninstall Time?" });
    expect(await within(dialog).findByText("Wren will lose v1.0.0.")).toBeTruthy();
    await waitFor(() => expect((within(dialog).getByRole("button", { name: "Uninstall" }) as HTMLButtonElement).disabled).toBe(false));
    await userEvent.click(within(dialog).getByRole("button", { name: "Uninstall" }));
    expect((await screen.findByRole("alert")).textContent).toBe("This item was installed by the Incident response bundle. Uninstall the bundle instead.");
    expect(lastWrite(server)?.method).toBe("DELETE");
  });

  it("names the items a bundle installs and asks for their secrets", async () => {
    const server = fakeServer(okPut());
    const bundle = detail({ id: "kit", name: "Code review kit", type: "bundle", bundle: { items: ["pr-review", "release-notes", "github-mcp"] } });
    const members = [
      detail({ id: "pr-review", name: "Pull request review", install: install({ itemId: "pr-review", botIds: ["bot_atlas"] }) }),
      detail({ id: "release-notes", name: "Release notes" }),
      github,
    ];
    renderPanel(bundle, { members });
    expect(await screen.findByText("Installing this bundle also installs: Release notes and GitHub.")).toBeTruthy();
    expect(screen.getByText(/Pull request review is already installed on its own/)).toBeTruthy();
    expect(screen.getByText("Used by GitHub.")).toBeTruthy();
    await userEvent.type(screen.getByLabelText(/GitHub token/), "t");
    await userEvent.click(screen.getByRole("button", { name: "Install on all bots" }));
    await waitFor(() => expect(lastWrite(server)?.body).toEqual({ botIds: "all", secrets: { GITHUB_TOKEN: "t" }, version: "1.0.0" }));
  });

  describe("installed manifests and explicit versions", () => {
    const region = { name: "REGION", label: "Region", required: true };

    it("asks only for what the installed manifest declares when the catalog republished the same version", async () => {
      const server = fakeServer(okPut());
      renderPanel({
        ...github,
        secrets: [token, region],
        install: install({ itemId: "github-mcp", type: "mcp", version: "1.1.0", botIds: ["bot_wren"], secretNames: ["GITHUB_TOKEN"] }),
        installed: { version: "1.1.0", secrets: [token] },
      });
      expect(await screen.findByLabelText(/GitHub token/)).toBeTruthy();
      expect(screen.queryByLabelText(/Region/)).toBeNull();
      expect(screen.queryByRole("radiogroup", { name: "Version" })).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(lastWrite(server)?.body).toEqual({ botIds: ["bot_wren"] }));
    });

    it("saves an unchanged target without a version or secrets, and clears a typed secret after saving", async () => {
      const server = fakeServer(okPut());
      renderPanel({ ...github, version: "1.0.0", install: install({ itemId: "github-mcp", type: "mcp", botIds: ["bot_atlas"], secretNames: ["GITHUB_TOKEN"] }) });
      const field = (await screen.findByLabelText(/GitHub token/)) as HTMLInputElement;
      expect(field.type).toBe("password");
      expect(field.placeholder).toBe("•••••••• (saved)");
      await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(lastWrite(server)?.body).toEqual({ botIds: ["bot_atlas"] }));
      await userEvent.type(field, "rotated-value");
      await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(lastWrite(server)?.body).toEqual({ botIds: ["bot_atlas"], secrets: { GITHUB_TOKEN: "rotated-value" } }));
      await waitFor(() => expect(field.value).toBe(""));
    });

    it("never rolls back on an ordinary save; rolling back is its own choice with the older manifest's fields", async () => {
      const server = fakeServer(okPut());
      renderPanel({
        ...github,
        version: "1.0.0",
        secrets: [token, region],
        install: install({ itemId: "github-mcp", type: "mcp", version: "2.0.0", botIds: ["bot_atlas"], secretNames: ["GITHUB_TOKEN"] }),
        installed: { version: "2.0.0", secrets: [token] },
      });
      expect(await screen.findByText("the catalog now has v1.0.0")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Save changes" })).toBeTruthy();
      expect(screen.queryByLabelText(/Region/)).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(lastWrite(server)?.body).toEqual({ botIds: ["bot_atlas"] }));

      // A value typed for the other version is not sent once that choice is undone.
      await userEvent.click(screen.getByRole("radio", { name: "Roll back to v1.0.0" }));
      await userEvent.type(screen.getByLabelText(/Region/), "eu");
      await userEvent.click(screen.getByRole("radio", { name: "Keep v2.0.0" }));
      await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(server.calls.filter((c) => c.method === "PUT")).toHaveLength(2));
      expect(lastWrite(server)?.body).toEqual({ botIds: ["bot_atlas"] });
      await userEvent.click(screen.getByRole("radio", { name: "Roll back to v1.0.0" }));
      await userEvent.clear(screen.getByLabelText(/Region/));
      await userEvent.click(screen.getByRole("button", { name: "Roll back to v1.0.0" }));
      expect(within(screen.getByRole("alert")).getByText("Fill in Region to install GitHub.")).toBeTruthy();
      await userEvent.type(screen.getByLabelText(/Region/), "eu");
      await userEvent.click(screen.getByRole("button", { name: "Roll back to v1.0.0" }));
      await waitFor(() => expect(lastWrite(server)?.body).toEqual({ botIds: ["bot_atlas"], secrets: { REGION: "eu" }, version: "1.0.0" }));
    });

    it("keeps a bundle's removed child on save and names what an update drops or moves", async () => {
      const server = fakeServer(okPut());
      const kit = detail({
        id: "kit", name: "Kit", type: "bundle", version: "2.0.0", bundle: { items: ["notes"] },
        install: install({ itemId: "kit", type: "bundle", version: "1.0.0", botIds: ["bot_atlas"] }),
        installed: { version: "1.0.0", secrets: [], bundle: { items: ["notes", "extra"] } },
      });
      const notes = detail({
        id: "notes", name: "Notes", version: "2.0.0", secrets: [region],
        install: install({ itemId: "notes", version: "1.0.0", viaBundle: "kit", botIds: ["bot_atlas"] }),
        installed: { version: "1.0.0", secrets: [] },
      });
      renderPanel(kit, { members: loadedMembers([notes], ["extra"]) });
      expect(await screen.findByText(/extra is no longer in the catalog\. The installed copies keep working\./)).toBeTruthy();
      expect(screen.queryByLabelText(/Region/)).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(lastWrite(server)?.body).toEqual({ botIds: ["bot_atlas"] }));

      await userEvent.click(screen.getByRole("radio", { name: "Update to v2.0.0" }));
      expect(screen.getByText("Also changes: Notes v1.0.0 → v2.0.0.")).toBeTruthy();
      expect(screen.getByText(/No longer included: extra\. It is removed unless another bundle needs it\./)).toBeTruthy();
      await userEvent.type(screen.getByLabelText(/Region/), "eu");
      await userEvent.click(screen.getByRole("button", { name: "Update to v2.0.0" }));
      await waitFor(() => expect(lastWrite(server)?.body).toEqual({ botIds: ["bot_atlas"], secrets: { REGION: "eu" }, version: "2.0.0" }));
    });

    it("describes the installed edition on removal, not a newer one picked but not saved", async () => {
      const record = install({ itemId: "github-mcp", type: "mcp", version: "2.0.0-beta.2", botIds: ["bot_wren"], secretNames: ["GITHUB_TOKEN"] });
      fakeServer(
        okPut(),
        grantsRoute("github-mcp", () => ({
          body: { install: record, grants: [{ kind: "direct", botIds: ["bot_wren"] }], reach: ["bot_wren"], names: { "github-mcp": "GitHub" },
            uninstall: { allowed: true, effects: [{ itemId: "github-mcp", type: "mcp", before: ["bot_wren"], after: null, grantsAfter: [], secretsKept: [], secretsDeleted: ["GITHUB_TOKEN"] }] } },
        })),
      );
      renderPanel({ ...github, version: "2.0.0-beta.10", install: record });
      expect(await screen.findByText("v2.0.0-beta.10 available")).toBeTruthy();
      await userEvent.click(screen.getByRole("radio", { name: "Update to v2.0.0-beta.10" }));
      expect(screen.getByRole("button", { name: "Update to v2.0.0-beta.10" })).toBeTruthy();
      await userEvent.click(screen.getByRole("button", { name: "Uninstall" }));
      const dialog = screen.getByRole("dialog", { name: "Uninstall GitHub?" });
      expect(await within(dialog).findByText("Wren will lose v2.0.0-beta.2, and its saved secrets (GITHUB_TOKEN) are deleted.")).toBeTruthy();
    });

    it("does not install a bundle while its members are loading or failed, and retries", async () => {
      const server = fakeServer(okPut());
      const bundle = detail({ id: "kit", name: "Kit", type: "bundle", bundle: { items: ["github-mcp"] } });
      const view = renderPanel(bundle, { members: { status: "pending" } });
      expect(await screen.findByText("Loading the bundle's items…")).toBeTruthy();
      const button = screen.getByRole("button", { name: "Install on all bots" }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);

      let retried = 0;
      view.unmount();
      renderPanel(bundle, { members: { status: "error", error: new Error("The server could not be reached."), retry: () => void retried++ } });
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("Couldn't load the bundle's items, so it can't be saved yet.");
      expect((screen.getByRole("button", { name: "Install on all bots" }) as HTMLButtonElement).disabled).toBe(true);
      await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
      expect(retried).toBe(1);
      expect(server.calls.filter((c) => c.method === "PUT")).toEqual([]);
    });
  });

  it("invalidates the marketplace and every bot's capabilities after a change", async () => {
    fakeServer(okPut());
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(qk.marketplace.items({}), { items: [] });
    client.setQueryData(qk.bots.capabilities("bot_atlas"), { skills: [], mcpServers: [] });
    renderPanel(detail({ id: "pr-review" }), { client });
    await userEvent.click(await screen.findByRole("button", { name: "Install on all bots" }));
    await waitFor(() => expect(client.getQueryState(qk.marketplace.items({}))?.isInvalidated).toBe(true));
    expect(client.getQueryState(qk.bots.capabilities("bot_atlas"))?.isInvalidated).toBe(true);
  });

  describe("ownership", () => {
    const asMember = (item: ItemDetail) => renderWithProviders(<InstallPanel item={item} bots={bots} />, undefined, { viewer: testMember });

    it("lets a member see but not change someone else's install", async () => {
      const server = fakeServer(okPut());
      asMember({ ...github, install: install({ itemId: "github-mcp", type: "mcp", installedBy: "u_other", secretNames: ["GITHUB_TOKEN"] }) });
      expect(await screen.findByText(/Someone else installed this\. Only they or an admin can change its bots or secrets, update it or uninstall it\./)).toBeTruthy();
      expect(screen.getByLabelText(/GitHub token/).closest("fieldset[disabled]")).toBeTruthy();
      expect(screen.queryByRole("button", { name: /Save changes|Update/ })).toBeNull();
      expect(screen.queryByRole("button", { name: "Uninstall" })).toBeNull();
      expect(server.calls.filter((c) => c.method !== "GET")).toEqual([]);
    });

    it("offers a member only the bots they manage, never All bots", async () => {
      const server = fakeServer(okPut());
      const mine = bots.map((b) => ({ ...b, createdBy: b.id === "bot_juno" ? testMember.id : "u_other" }));
      renderWithProviders(<InstallPanel item={detail({ id: "pr-review", name: "PR review" })} bots={mine} />, undefined, { viewer: testMember });
      const list = await screen.findByRole("list", { name: "Choose bots" });
      expect(screen.queryByRole("radio", { name: "All bots" })).toBeNull();
      expect((within(list).getByLabelText(/^Atlas/) as HTMLInputElement).checked).toBe(false);
      expect((within(list).getByLabelText(/^Atlas/) as HTMLInputElement).disabled).toBe(true);
      await userEvent.click(within(list).getByLabelText(/^Juno/));
      await userEvent.click(screen.getByRole("button", { name: /^Install/ }));
      await waitFor(() => expect(lastWrite(server)?.body).toEqual({ botIds: ["bot_juno"], version: "1.0.0" }));
    });

    it("lets a member take someone else's install off a bot they manage, and nothing else", async () => {
      const server = fakeServer(okPut());
      const mine = bots.map((b) => ({ ...b, createdBy: b.id === "bot_juno" ? testMember.id : "u_other" }));
      const item = { ...github, install: install({ itemId: "github-mcp", type: "mcp", installedBy: "u_other", botIds: ["bot_atlas", "bot_juno"] }) };
      renderWithProviders(<InstallPanel item={item} bots={mine} />, undefined, { viewer: testMember });
      const list = await screen.findByRole("list", { name: "Your bots with this installed" });
      expect(within(list).queryByText("Atlas")).toBeNull();
      await userEvent.click(within(list).getByRole("button", { name: "Take off" }));
      await waitFor(() => expect(lastWrite(server)).toMatchObject({ method: "PUT", body: { botIds: ["bot_atlas"] } }));
    });

    it("lets whoever installed it change and remove it", async () => {
      fakeServer(okPut());
      asMember({ ...github, install: install({ itemId: "github-mcp", type: "mcp", installedBy: testMember.id }) });
      expect(await screen.findByRole("button", { name: "Uninstall" })).toBeTruthy();
      expect(screen.getByLabelText(/GitHub token/).closest("fieldset[disabled]")).toBeNull();
    });

    it("lets an admin manage anyone's install", async () => {
      fakeServer(okPut());
      renderPanel({ ...github, install: install({ itemId: "github-mcp", type: "mcp", installedBy: "u_other" }) });
      expect(await screen.findByRole("button", { name: "Uninstall" })).toBeTruthy();
    });

    it("marks items that run on the server host as admin installs for members", async () => {
      const hostItem = detail({ id: "fs-mcp", name: "Files", type: "mcp", mcp: { transport: "stdio", command: "fs-mcp", args: [], env: {}, runsOn: "host" } });
      const server = fakeServer(okPut());
      asMember(hostItem);
      expect(await screen.findByRole("note")).toBeTruthy();
      expect(screen.getAllByText("Admin install only").length).toBeGreaterThan(0);
      const button = screen.getByRole("button", { name: "Admin install only" }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect(server.calls.filter((c) => c.method !== "GET")).toEqual([]);
    });

    describe("bot-created skills", () => {
      const mine = bots.map((b) => ({ ...b, createdBy: b.id === "bot_juno" ? testMember.id : "u_other" }));
      const skill = (botIds: "all" | string[], installedBy = "u_other") =>
        detail({ id: "bot-skill-0abc", name: "Weekly report", source: "workspace:bots", install: install({ itemId: "bot-skill-0abc", botIds, installedBy }) });
      const asMemberWithOwners = (item: ItemDetail) =>
        renderWithProviders(<InstallPanel item={item} bots={mine} />, undefined, { viewer: testMember });

      it("lets a member opt only their own bots in, without All bots or removal", async () => {
        const server = fakeServer(okPut());
        asMemberWithOwners(skill(["bot_atlas"]));
        expect(await screen.findByText(/You can add this to the bots you manage/)).toBeTruthy();
        expect(screen.queryByRole("radio", { name: "All bots" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Remove from Marketplace" })).toBeNull();
        const list = screen.getByRole("list", { name: "Choose bots" });
        expect((within(list).getByLabelText(/^Atlas/) as HTMLInputElement).disabled).toBe(true);
        expect((within(list).getByLabelText(/^Wren/) as HTMLInputElement).disabled).toBe(true);
        await userEvent.click(within(list).getByLabelText(/^Juno/));
        await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
        await waitFor(() => expect(lastWrite(server)?.body).toEqual({ botIds: ["bot_atlas", "bot_juno"] }));
      });

      it("lets a member take their bot off it, even when that leaves no bots", async () => {
        const server = fakeServer(okPut());
        asMemberWithOwners(skill(["bot_juno"], testMember.id));
        await userEvent.click(await screen.findByLabelText(/^Juno/));
        await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
        await waitFor(() => expect(lastWrite(server)?.body).toEqual({ botIds: [] }));
        // The publisher may withdraw it.
        expect(screen.getByRole("button", { name: "Remove from Marketplace" })).toBeTruthy();
      });

      it("leaves an admin's All bots to admins", async () => {
        const server = fakeServer(okPut());
        asMemberWithOwners(skill("all"));
        expect(await screen.findByText("An admin put this on every bot. Only an admin can change that.")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
        expect(server.calls.filter((c) => c.method !== "GET")).toEqual([]);
      });

      it("gives an admin every choice", async () => {
        fakeServer(okPut());
        renderWithProviders(<InstallPanel item={skill(["bot_atlas"])} bots={mine} />);
        expect(await screen.findByRole("radio", { name: "All bots" })).toBeTruthy();
        expect((within(screen.getByRole("list", { name: "Choose bots" })).getByLabelText(/^Atlas/) as HTMLInputElement).disabled).toBe(false);
        expect(screen.getByRole("button", { name: "Remove from Marketplace" })).toBeTruthy();
      });
    });

    it("lets an admin install a host item", async () => {
      const hostItem = detail({ id: "fs-mcp", name: "Files", type: "mcp", mcp: { transport: "stdio", command: "fs-mcp", args: [], env: {}, runsOn: "host" } });
      fakeServer(okPut());
      renderPanel(hostItem);
      expect(await screen.findByRole("button", { name: "Install on all bots" })).toBeTruthy();
      expect(screen.queryByText("Admin install only")).toBeNull();
    });
  });
});
