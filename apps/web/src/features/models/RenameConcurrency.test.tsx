/** Two admins with the Rename dialog open on the same policy, against the server's real version guard. */
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { resetFetch } from "../bots/testApi.ts";
import { PolicyEditor } from "./PolicyPage.tsx";
import { atlas, haiku, policy, policyServer } from "./testkit.ts";

afterEach(resetFetch);

const shared = policy("pol_shared", "Shared", { description: "For everyone", tasks: { chat: { simple: [], standard: ["pf_haiku"], complex: [] } }, updatedAt: 10 });
// Dialogs are modal; the second admin's browser is a separate page, so pointer checks across the two do not apply.
const user = userEvent.setup({ pointerEventsCheck: 0 });

function start() {
  const server = policyServer(shared, [haiku], { "GET /api/bots": () => ({ items: [atlas] }), "GET /api/models/policies": () => ({ items: [server.current] }) });
  setFetch(server.fetch);
  return server;
}

/** Opens one admin's editor and its Rename dialog; returns that dialog. */
async function openRename() {
  const before = screen.queryAllByRole("dialog", { name: "Rename policy" });
  const view = renderWithProviders(<PolicyEditor policy={shared} />);
  await user.click(await within(view.container).findByRole("button", { name: "More policy actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Rename or describe" }));
  await waitFor(() => expect(screen.queryAllByRole("dialog", { name: "Rename policy" }).length).toBe(before.length + 1));
  const dialog = screen.getAllByRole("dialog", { name: "Rename policy" }).find((d) => !before.includes(d))!;
  return { view, dialog: within(dialog), element: dialog };
}

const replace = async (field: HTMLElement, text: string) => {
  await user.clear(field);
  await user.type(field, text);
};

describe("RenameDialog with two admins", () => {
  it("editing only the description keeps the name another admin just gave it", async () => {
    const server = start();
    const a = await openRename();
    const b = await openRename();
    await replace(a.dialog.getByRole("textbox", { name: "Name" }), "Support");
    await user.click(a.dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(server.current.name).toBe("Support"));

    await replace(b.dialog.getByRole("textbox", { name: "Description" }), "Front-line bots");
    await user.click(b.dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(server.current.description).toBe("Front-line bots"));
    expect(server.current.name).toBe("Support");
    // Only the changed field is sent, each guarded by the version it was based on.
    expect(server.writes().map((w) => [w.body, w.query.ifUpdatedAt])).toEqual([
      [{ name: "Support" }, "10"],
      [{ description: "Front-line bots" }, "10"],
      [{ description: "Front-line bots" }, "11"],
    ]);
    await waitFor(() => expect(b.element.isConnected).toBe(false));
    expect(within(b.view.container).getByText("Support")).toBeTruthy();
  });

  it("shows a clash on the same field, writes nothing, and saving again keeps the admin's own name", async () => {
    const server = start();
    const a = await openRename();
    const b = await openRename();
    await replace(a.dialog.getByRole("textbox", { name: "Name" }), "Support");
    await user.click(a.dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(server.current.name).toBe("Support"));

    await replace(b.dialog.getByRole("textbox", { name: "Name" }), "Sales");
    await user.click(b.dialog.getByRole("button", { name: "Save" }));
    const alert = await b.dialog.findByRole("alert");
    expect(alert.textContent).toContain("Someone else also changed the name while you were editing: they named it “Support”.");
    expect(server.current.name).toBe("Support");
    expect(server.writes()).toHaveLength(2);
    expect((b.dialog.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Sales");

    await user.click(b.dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(server.current.name).toBe("Sales"));
    expect(server.writes().at(-1)).toMatchObject({ body: { name: "Sales" }, query: { ifUpdatedAt: "11" } });
  });

  it("can take the other admin's name instead, keeping its own description change", async () => {
    const server = start();
    const b = await openRename();
    server.saveElsewhere({ name: "Support" });
    await replace(b.dialog.getByRole("textbox", { name: "Name" }), "Sales");
    await replace(b.dialog.getByRole("textbox", { name: "Description" }), "Front-line bots");
    await user.click(b.dialog.getByRole("button", { name: "Save" }));
    await user.click(within(await b.dialog.findByRole("alert")).getByRole("button", { name: "Use theirs" }));
    expect((b.dialog.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Support");
    expect(b.dialog.queryByRole("alert")).toBeNull();
    await user.click(b.dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(server.current).toMatchObject({ name: "Support", description: "Front-line bots" }));
    expect(server.writes().at(-1)!.body).toEqual({ description: "Front-line bots" });
  });
});
