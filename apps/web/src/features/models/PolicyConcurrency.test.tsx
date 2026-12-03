/**
 * The policy editor against a server with the real optimistic-concurrency
 * rule: two admins editing at once, slow responses, and failed refreshes.
 */
import { QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { setFetch } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { resetFetch } from "../bots/testApi.ts";
import { NewPolicyDialog } from "./NewPolicyDialog.tsx";
import { PolicyEditor, PolicyLoader } from "./PolicyPage.tsx";
import { atlas, haiku, policy, policyServer, sonnet, tiny } from "./testkit.ts";

afterEach(resetFetch);

const shared = policy("pol_shared", "Shared", {
  tasks: { chat: { simple: ["pf_haiku"], standard: ["pf_haiku"], complex: ["pf_haiku"] } },
  updatedAt: 10,
});

function start(initial = shared) {
  const server = policyServer(initial, [haiku, sonnet, tiny], { "GET /api/bots": () => ({ items: [atlas] }), "GET /api/models/policies": () => ({ items: [server.current] }) });
  setFetch(server.fetch);
  return server;
}

/** One admin's browser: its own query cache, looking at the policy as it was when they opened it. */
function openEditor(at = shared) {
  // These exercise the per-task matrix; the Simple tiers share the same draft and save path.
  const view = renderWithProviders(<PolicyEditor policy={at} initialEditor="advanced" />);
  const ui = within(view.container);
  return {
    ui,
    add: async (cell: string, profileId: string) => userEvent.selectOptions(await ui.findByRole("combobox", { name: `Add a model to ${cell}` }), profileId),
    remove: async (label: string, cell: string) => userEvent.click(await ui.findByRole("button", { name: `Remove ${label} from ${cell}` })),
    models: (cell: string) => within(ui.getByRole("list", { name: `${cell} models` })).queryAllByRole("listitem").map((li) => li.querySelector(".font-medium")!.textContent),
    save: async () => userEvent.click(ui.getByRole("button", { name: "Save" })),
    saveButton: () => ui.getByRole("button", { name: "Save" }) as HTMLButtonElement,
    unmount: view.unmount,
  };
}

describe("PolicyEditor with two admins", () => {
  it("keeps both admins' edits to different cells of the same task", async () => {
    const server = start();
    const alice = openEditor();
    const bob = openEditor();
    await alice.add("Chat · Simple", "pf_sonnet");
    await bob.add("Chat · Complex", "pf_sonnet");

    await alice.save();
    await waitFor(() => expect(server.current.tasks.chat?.simple).toEqual(["pf_haiku", "pf_sonnet"]));
    await bob.save();
    await waitFor(() => expect(server.current.tasks.chat?.complex).toEqual(["pf_haiku", "pf_sonnet"]));
    // Bob's save did not undo Alice's cell.
    expect(server.current.tasks.chat).toEqual({ simple: ["pf_haiku", "pf_sonnet"], standard: ["pf_haiku"], complex: ["pf_haiku", "pf_sonnet"] });
    // His first attempt was refused, then retried on top of her version.
    const patches = server.writes();
    expect(patches.map((p) => p.query.ifUpdatedAt)).toEqual(["10", "10", "11"]);
    expect(bob.ui.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(bob.models("Chat · Simple")).toEqual(["Haiku", "Sonnet"]));
    alice.unmount();
    bob.unmount();
  });

  it("surfaces a real same-cell conflict instead of overwriting, and lets the admin decide", async () => {
    const server = start();
    const alice = openEditor();
    const bob = openEditor();
    await alice.add("Chat · Complex", "pf_sonnet");
    await bob.add("Chat · Complex", "pf_tiny");
    await bob.add("Chat · Standard", "pf_sonnet");

    await alice.save();
    await waitFor(() => expect(server.current.tasks.chat?.complex).toEqual(["pf_haiku", "pf_sonnet"]));
    await bob.save();
    const alert = await bob.ui.findByRole("alert");
    expect(alert.textContent).toContain("Someone else also changed Chat · Complex while you were editing.");
    // Nothing of Bob's was written: one refused attempt only.
    expect(server.writes()).toHaveLength(2);
    expect(server.current.tasks.chat?.complex).toEqual(["pf_haiku", "pf_sonnet"]);
    // His edits are all still there, on top of her version.
    expect(bob.models("Chat · Complex")).toEqual(["Haiku", "Tiny"]);
    expect(bob.models("Chat · Standard")).toEqual(["Haiku", "Sonnet"]);

    await userEvent.click(within(alert).getByRole("button", { name: "Use their version of it" }));
    expect(bob.models("Chat · Complex")).toEqual(["Haiku", "Sonnet"]);
    expect(bob.models("Chat · Standard")).toEqual(["Haiku", "Sonnet"]);
    await bob.save();
    await waitFor(() => expect(server.current.tasks.chat).toEqual({ simple: ["pf_haiku"], standard: ["pf_haiku", "pf_sonnet"], complex: ["pf_haiku", "pf_sonnet"] }));
    alice.unmount();
    bob.unmount();
  });

  it("saving again after a conflict keeps the admin's own value, deliberately", async () => {
    const server = start();
    const bob = openEditor();
    await bob.add("Chat · Complex", "pf_tiny");
    server.saveElsewhere({ tasks: { chat: { simple: ["pf_haiku"], standard: ["pf_haiku"], complex: ["pf_sonnet"] } } });
    await bob.save();
    await bob.ui.findByRole("alert");
    await bob.save();
    await waitFor(() => expect(server.current.tasks.chat?.complex).toEqual(["pf_haiku", "pf_tiny"]));
    await waitFor(() => expect(bob.ui.queryByRole("alert")).toBeNull());
    bob.unmount();
  });

  it("merges settings field by field", async () => {
    const server = start();
    const bob = openEditor();
    await userEvent.click(await bob.ui.findByRole("tab", { name: "Complexity" }));
    const recent = await bob.ui.findByRole("textbox", { name: "Recent messages looked at" });
    await userEvent.clear(recent);
    await userEvent.type(recent, "10");
    server.saveElsewhere({ complexity: { ...shared.complexity, stepDownAfter: 5 } });
    await bob.save();
    await waitFor(() => expect(server.current.complexity).toMatchObject({ recentTurns: 10, stepDownAfter: 5 }));
    bob.unmount();
  });
});

describe("PolicyEditor keeps unsaved edits", () => {
  it("keeps edits made while a save is in flight", async () => {
    const server = start();
    const alice = openEditor();
    await alice.add("Chat · Simple", "pf_sonnet");
    const release = server.hold("PATCH");
    await alice.save();
    await waitFor(() => expect(server.writes()).toHaveLength(1));
    // The response is slow; she carries on editing.
    await alice.add("Chat · Complex", "pf_tiny");
    await alice.remove("Haiku", "Chat · Simple");
    await act(async () => release());
    expect(await alice.ui.findByText("Policy saved.")).toBeTruthy();
    expect(server.current.tasks.chat?.simple).toEqual(["pf_haiku", "pf_sonnet"]);
    expect(alice.models("Chat · Simple")).toEqual(["Sonnet"]);
    expect(alice.models("Chat · Complex")).toEqual(["Haiku", "Tiny"]);
    expect(alice.saveButton().disabled).toBe(false);
    await alice.save();
    await waitFor(() => expect(server.current.tasks.chat).toEqual({ simple: ["pf_sonnet"], standard: ["pf_haiku"], complex: ["pf_haiku", "pf_tiny"] }));
    alice.unmount();
  });

  it("keeps edits across a rename", async () => {
    const server = start();
    const alice = openEditor();
    await alice.add("Chat · Simple", "pf_sonnet");
    await userEvent.click(alice.ui.getByRole("button", { name: "More policy actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Rename or describe" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename policy" });
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    await userEvent.clear(name);
    await userEvent.type(name, "Team");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.current.name).toBe("Team");
    expect(alice.models("Chat · Simple")).toEqual(["Haiku", "Sonnet"]);
    expect(alice.saveButton().disabled).toBe(false);
    await alice.save();
    await waitFor(() => expect(server.current.tasks.chat?.simple).toEqual(["pf_haiku", "pf_sonnet"]));
    expect(server.current.name).toBe("Team");
    alice.unmount();
  });

  it("keeps edits when a refresh of the model list fails for a moment", async () => {
    const server = start();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = renderWithProviders(<PolicyLoader id="pol_shared" />, client);
    const ui = within(view.container);
    await userEvent.click(await ui.findByRole("radio", { name: /Advanced/ }));
    await userEvent.selectOptions(await ui.findByRole("combobox", { name: "Add a model to Chat · Simple" }), "pf_sonnet");
    server.failReads("/api/models/profiles");
    await act(async () => client.invalidateQueries({ queryKey: qk.models.profiles }));
    expect(await ui.findByText(/Couldn't refresh the list of models: The server is busy\./)).toBeTruthy();
    // Still the editor, with the edit.
    expect(within(ui.getByRole("list", { name: "Chat · Simple models" })).getAllByRole("listitem")).toHaveLength(2);
    server.failReads("/api/models/profiles", false);
    await act(async () => client.invalidateQueries({ queryKey: qk.models.profiles }));
    await waitFor(() => expect(ui.queryByText(/Couldn't refresh the list of models/)).toBeNull());
    expect((ui.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false);
    // And a failed refresh of the policy itself does not throw the edit away either.
    server.failReads("/api/models/policies/pol_shared");
    await act(async () => client.invalidateQueries({ queryKey: qk.models.policy("pol_shared") }));
    await waitFor(() => expect(client.getQueryState(qk.models.policy("pol_shared"))?.status).toBe("error"));
    expect(ui.getByRole("button", { name: "Save" })).toBeTruthy();
    expect(within(ui.getByRole("list", { name: "Chat · Simple models" })).getAllByRole("listitem")).toHaveLength(2);
    view.unmount();
  });

  it("merges someone else's save in under unsaved edits and says so", async () => {
    const server = start();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = renderWithProviders(<PolicyLoader id="pol_shared" />, client);
    const ui = within(view.container);
    await userEvent.click(await ui.findByRole("radio", { name: /Advanced/ }));
    await userEvent.selectOptions(await ui.findByRole("combobox", { name: "Add a model to Chat · Simple" }), "pf_sonnet");
    server.saveElsewhere({ tasks: { chat: { simple: ["pf_haiku"], standard: ["pf_haiku"], complex: ["pf_tiny"] } } });
    await act(async () => client.invalidateQueries({ queryKey: qk.models.policy("pol_shared") }));
    expect(await ui.findByText(/Their changes are included; yours are still unsaved\./)).toBeTruthy();
    const order = (cell: string) => within(ui.getByRole("list", { name: `${cell} models` })).getAllByRole("listitem").map((li) => li.querySelector(".font-medium")!.textContent);
    expect(order("Chat · Simple")).toEqual(["Haiku", "Sonnet"]);
    expect(order("Chat · Complex")).toEqual(["Tiny"]);
    view.unmount();
  });
});

describe("PolicyEditor under slow responses", () => {
  function openLoaded() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = renderWithProviders(<PolicyLoader id="pol_shared" />, client);
    const ui = within(view.container);
    const models = (cell: string) => within(ui.getByRole("list", { name: `${cell} models` })).queryAllByRole("listitem").map((li) => li.querySelector(".font-medium")!.textContent);
    // Query results reach components on a later tick (TanStack's notify manager), so wait past it.
    const refetch = () =>
      act(async () => {
        await client.invalidateQueries({ queryKey: qk.models.policy("pol_shared") });
        await new Promise((r) => setTimeout(r, 20));
      });
    const advanced = async () => userEvent.click(await ui.findByRole("radio", { name: /Advanced/ }));
    return { ui, models, refetch, client, advanced, unmount: view.unmount, saveButton: () => ui.getByRole("button", { name: "Save" }) as HTMLButtonElement };
  }

  it("keeps an edit undone while the save is in flight, even when the saved version is refetched first", async () => {
    const server = start();
    const e = openLoaded();
    await e.advanced();
    await userEvent.selectOptions(await e.ui.findByRole("combobox", { name: "Add a model to Chat · Simple" }), "pf_sonnet");
    const release = server.hold("PATCH");
    await userEvent.click(e.saveButton());
    await waitFor(() => expect(server.current.tasks.chat?.simple).toEqual(["pf_haiku", "pf_sonnet"]));
    // She takes it back before the answer arrives; the live update brings the saved version first.
    await userEvent.click(e.ui.getByRole("button", { name: "Remove Sonnet from Chat · Simple" }));
    await e.refetch();
    expect(e.models("Chat · Simple")).toEqual(["Haiku"]);
    await act(async () => release());
    expect(await e.ui.findByText("Policy saved.")).toBeTruthy();
    expect(e.models("Chat · Simple")).toEqual(["Haiku"]);
    expect(e.saveButton().disabled).toBe(false);
    await userEvent.click(e.saveButton());
    await waitFor(() => expect(server.current.tasks.chat?.simple).toEqual(["pf_haiku"]));
    e.unmount();
  });

  it("ignores a version older than the one just saved, if one reaches the editor late", async () => {
    const server = start();
    const e = openLoaded();
    await e.advanced();
    await userEvent.selectOptions(await e.ui.findByRole("combobox", { name: "Add a model to Chat · Simple" }), "pf_sonnet");
    await userEvent.click(e.saveButton());
    expect(await e.ui.findByText("Policy saved.")).toBeTruthy();
    expect(server.current.updatedAt).toBe(11);
    // A response read before the save, delivered after it.
    await act(async () => {
      e.client.setQueryData(qk.models.policy("pol_shared"), shared);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(e.models("Chat · Simple")).toEqual(["Haiku", "Sonnet"]);
    expect(e.saveButton().disabled).toBe(true);
    e.unmount();
  });

  it("takes in another admin's save that arrived while its own save was in flight", async () => {
    const server = start();
    const e = openLoaded();
    await e.advanced();
    await userEvent.selectOptions(await e.ui.findByRole("combobox", { name: "Add a model to Chat · Simple" }), "pf_sonnet");
    const release = server.hold("PATCH");
    await userEvent.click(e.saveButton());
    await waitFor(() => expect(server.current.updatedAt).toBe(11));
    server.saveElsewhere({ tasks: { ...server.current.tasks, chat: { ...server.current.tasks.chat!, complex: ["pf_tiny"] } } });
    await e.refetch();
    await act(async () => release());
    expect(await e.ui.findByText("Policy saved.")).toBeTruthy();
    await waitFor(() => expect(e.models("Chat · Complex")).toEqual(["Tiny"]));
    expect(e.models("Chat · Simple")).toEqual(["Haiku", "Sonnet"]);
    expect(e.saveButton().disabled).toBe(true);
    e.unmount();
  });

  it("drops a conflict once the admin's value matches the other admin's again", async () => {
    const server = start();
    const bob = openEditor();
    await bob.add("Chat · Complex", "pf_tiny");
    server.saveElsewhere({ tasks: { chat: { simple: ["pf_haiku"], standard: ["pf_haiku"], complex: ["pf_haiku", "pf_sonnet"] } } });
    await bob.save();
    expect((await bob.ui.findByRole("alert")).textContent).toContain("Chat · Complex");
    await bob.remove("Tiny", "Chat · Complex");
    await bob.add("Chat · Complex", "pf_sonnet");
    expect(bob.ui.queryByRole("alert")).toBeNull();
    bob.unmount();
  });
});

describe("NewPolicyDialog", () => {
  it("copies review settings, including reviews switched off and their interval", async () => {
    const source = policy("pol_quiet", "Quiet", {
      tasks: { chat: { simple: [], standard: ["pf_haiku"], complex: [] } },
      review: { enabled: false, everyMessages: 42, quietSeconds: 600, forceAfterMessages: 96, instructionsThreshold: 0.8, compactionThreshold: 0.7, minCompactTokens: 4000 },
    });
    const created: unknown[] = [];
    const server = policyServer(source, [haiku], {
      "GET /api/models/policies": () => ({ items: [source] }),
      "POST /api/models/policies": (body) => {
        created.push(body);
        return { ...source, ...(body as object), id: "pol_copy", updatedAt: 99 };
      },
    });
    setFetch(server.fetch);
    renderWithProviders(<NewPolicyDialog open onClose={() => {}} onCreated={() => {}} />);
    await userEvent.type(await screen.findByRole("textbox", { name: "Name" }), "Quiet copy");
    const from = screen.getByRole("combobox", { name: "Start from" });
    await waitFor(() => expect(within(from).getByRole("option", { name: "A copy of Quiet" })).toBeTruthy());
    await userEvent.selectOptions(from, "pol_quiet");
    await userEvent.click(screen.getByRole("button", { name: "Create policy" }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ name: "Quiet copy", tasks: source.tasks, complexity: source.complexity, compaction: source.compaction, review: source.review });
  });
});
