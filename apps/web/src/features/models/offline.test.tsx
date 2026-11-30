/**
 * The Models dialogs, opened from their pages where they have one, across a real offline → online cycle: an action
 * confirmed while offline and then cancelled or navigated away from never reaches the server; one left alone is sent
 * once, with the values as confirmed; an answer to an earlier opening never touches a later one. The fake network
 * refuses every request while offline, as a browser does.
 */
import { onlineManager, type QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelPolicy } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { goOffline, goOnline, leave, renderWithPages } from "../../test/offline.tsx";
import { NewPolicyDialog } from "./NewPolicyDialog.tsx";
import { PolicyEditor } from "./PolicyPage.tsx";
import { profileDraft, toProfilePatch } from "./ProfileDialog.tsx";
import { ProfilesPage } from "./ProfilesPage.tsx";
import { atlas, balanced, haiku, policy, providers, sonnet, tiny } from "./testkit.ts";

const fast = policy("pol_fast", "Fast");

interface Write {
  method: string;
  path: string;
  body: unknown;
}

/**
 * The server: every write that reached it recorded with its body. Writes answer with the body merged into a plausible
 * record, or with `hold` once the test settles it.
 */
function server(hold?: Promise<Response>) {
  const writes: Write[] = [];
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!onlineManager.isOnline()) throw new TypeError("Failed to fetch");
    const method = init?.method ?? "GET";
    const path = new URL(String(input), "http://test").pathname;
    if (method === "GET") {
      if (path === "/api/models/profiles") return Response.json({ items: [haiku, sonnet, tiny] });
      if (path === "/api/models/policies") return Response.json({ items: [balanced, fast] });
      if (path === "/api/models/policies/pol_fast") return Response.json(fast);
      if (path === "/api/providers") return Response.json({ items: providers });
      if (path === "/api/bots") return Response.json({ items: [atlas] });
      return Response.json({ items: [] });
    }
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    writes.push({ method, path, body });
    if (hold) return hold;
    if (method === "DELETE") return Response.json({ ok: true });
    const base = path.includes("/profiles") ? sonnet : path.endsWith("/policies") ? { ...fast, id: "pol_new" } : fast;
    return Response.json({ ...base, ...body });
  }) as typeof fetch);
  return { writes, paths: () => writes.map((w) => `${w.method} ${w.path}`) };
}

/** A promise of a response, settled by the test. */
function held() {
  let answer!: (r: Response) => void;
  const promise = new Promise<Response>((r) => (answer = r));
  return { promise, answer: (r: Response) => act(async () => answer(r)) };
}

const fromMenu = async (trigger: string, item: string, scope: () => Promise<HTMLElement> = async () => document.body) => {
  await userEvent.click(await within(await scope()).findByRole("button", { name: trigger }));
  await userEvent.click(screen.getByRole("menuitem", { name: item }));
};
// The profiles show as a table and, for phones, as cards; open them from the table.
const profileTable = () => screen.findByRole("table", { name: "Model profiles" });
const retype = async (field: HTMLElement, text: string) => {
  await userEvent.clear(field);
  await userEvent.type(field, text);
};

let created: ModelPolicy[] = [];

/** New policy lives in the Models column, which also links to routes these tests don't have, so it opens from a button. */
function NewPolicyOpener() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        New policy
      </button>
      <NewPolicyDialog
        open={open}
        onClose={() => setOpen(false)}
        onCreated={(p) => {
          created.push(p);
          setOpen(false);
        }}
      />
    </>
  );
}

interface Case {
  name: string;
  page: ReactNode;
  open: () => Promise<void>;
  title: string;
  fill?: (dialog: HTMLElement) => Promise<void>;
  confirm: string;
  write: string;
}

const cases: Case[] = [
  {
    name: "Delete profile",
    page: <ProfilesPage />,
    open: () => fromMenu("Actions for Sonnet", "Delete", profileTable),
    title: "Delete Sonnet?",
    confirm: "Delete profile",
    write: "DELETE /api/models/profiles/pf_sonnet",
  },
  {
    name: "Edit profile",
    page: <ProfilesPage />,
    open: () => fromMenu("Actions for Sonnet", "Edit", profileTable),
    title: "Edit Sonnet",
    confirm: "Save",
    write: "PATCH /api/models/profiles/pf_sonnet",
  },
  {
    name: "New policy",
    page: <NewPolicyOpener />,
    open: async () => userEvent.click(await screen.findByRole("button", { name: "New policy" })),
    title: "New policy",
    fill: (d) => userEvent.type(within(d).getByLabelText("Name"), "Cheap"),
    confirm: "Create policy",
    write: "POST /api/models/policies",
  },
  {
    name: "Rename policy",
    page: <PolicyEditor policy={fast} />,
    open: () => fromMenu("More policy actions", "Rename or describe"),
    title: "Rename policy",
    fill: (d) => userEvent.type(within(d).getByLabelText("Name"), " II"),
    confirm: "Save",
    write: "PATCH /api/models/policies/pol_fast",
  },
  {
    name: "Delete policy",
    page: <PolicyEditor policy={fast} />,
    open: () => fromMenu("More policy actions", "Delete policy"),
    title: "Delete Fast?",
    confirm: "Delete policy",
    write: "DELETE /api/models/policies/pol_fast",
  },
];

const gone = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

// A failed test must not leave a paused mutation to be resumed into the next one.
const clients: QueryClient[] = [];
beforeEach(() => {
  onlineManager.setOnline(true);
  created = [];
});
afterEach(() => {
  for (const c of clients.splice(0)) c.getMutationCache().clear();
  onlineManager.setOnline(true);
  setFetch((...a) => globalThis.fetch(...a));
});

const start = async ({ page, open, title, fill }: Pick<Case, "page" | "open" | "title" | "fill">, hold?: Promise<Response>, persistent = false) => {
  const srv = server(hold);
  const app = renderWithPages(page, { persistent });
  clients.push(app.client);
  await open();
  const dialog = await screen.findByRole("dialog", { name: title });
  await fill?.(dialog);
  return { srv, dialog, ...app };
};
const byName = (name: string) => cases.find((c) => c.name === name)!;

describe.each(cases)("$name while offline", (c) => {
  const confirmOffline = async (dialog: HTMLElement) => {
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: c.confirm }));
  };

  it("Cancel: never sent", async () => {
    const { srv, client, dialog } = await start(c);
    await confirmOffline(dialog);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await gone();
    await goOnline(client);
    expect(srv.paths()).toEqual([]);
  });

  it("navigating away: never sent", async () => {
    const { srv, client, router, dialog } = await start(c);
    await confirmOffline(dialog);
    await leave(router);
    await screen.findByText("Somewhere else");
    await goOnline(client);
    expect(srv.paths()).toEqual([]);
  });

  it("left alone, it is sent once when the connection returns", async () => {
    const { srv, client, dialog } = await start(c);
    await confirmOffline(dialog);
    await goOnline(client);
    expect(srv.paths()).toEqual([c.write]);
    await gone();
  });

  it("online, it works", async () => {
    const { srv, dialog } = await start(c);
    await userEvent.click(within(dialog).getByRole("button", { name: c.confirm }));
    await gone();
    expect(srv.paths()).toEqual([c.write]);
  });
});

// jsdom does not apply a disabled fieldset to its inputs (browsers do), so typing while it waits would reach the draft
// anyway. These check that the request carries the values as they were confirmed.
describe("Values edited after an offline confirmation are not sent", () => {
  const confirmThenEdit = async (c: Case, edit: (dialog: HTMLElement) => Promise<void>) => {
    const app = await start(c);
    goOffline();
    await userEvent.click(within(app.dialog).getByRole("button", { name: c.confirm }));
    await edit(app.dialog);
    await goOnline(app.client);
    return app;
  };

  it("Edit profile", async () => {
    const c = { ...byName("Edit profile"), fill: (d: HTMLElement) => retype(within(d).getByRole("textbox", { name: "Name" }), "Sonnet II") };
    const { srv } = await confirmThenEdit(c, (d) => userEvent.type(within(d).getByRole("textbox", { name: "Name" }), " edited"));
    expect(srv.writes).toEqual([
      { method: "PATCH", path: "/api/models/profiles/pf_sonnet", body: toProfilePatch({ ...profileDraft(sonnet, providers), label: "Sonnet II" }) },
    ]);
  });

  it("New policy", async () => {
    const { srv } = await confirmThenEdit(byName("New policy"), (d) => userEvent.type(within(d).getByLabelText("Name"), " edited"));
    expect(srv.writes).toEqual([{ method: "POST", path: "/api/models/policies", body: { name: "Cheap", description: "", tasks: {} } }]);
    expect(created.map((p) => p.name)).toEqual(["Cheap"]);
  });

  it("Rename policy", async () => {
    const { srv } = await confirmThenEdit(byName("Rename policy"), (d) => userEvent.type(within(d).getByLabelText("Name"), " edited"));
    expect(srv.writes).toEqual([{ method: "PATCH", path: "/api/models/policies/pol_fast", body: { name: "Fast II" } }]);
  });
});

describe("An answer to an earlier New policy", () => {
  it("leaves the next draft alone", async () => {
    const reply = held();
    // The opener stays mounted across routes, as the Models column does.
    const { srv, router, dialog } = await start(byName("New policy"), reply.promise, true);
    await userEvent.click(within(dialog).getByRole("button", { name: "Create policy" }));
    await waitFor(() => expect(srv.paths()).toEqual(["POST /api/models/policies"]));
    // Leave, and close the dialog if it is still open.
    await leave(router);
    const still = screen.queryByRole("dialog", { name: "New policy" });
    if (still) await userEvent.click(within(still).getByRole("button", { name: "Cancel" }));
    await gone();
    await userEvent.click(screen.getByRole("button", { name: "New policy" }));
    const next = await screen.findByRole("dialog", { name: "New policy" });
    await retype(within(next).getByLabelText("Name"), "Second");
    await reply.answer(Response.json({ ...fast, id: "pol_new", name: "Cheap" }));
    expect(screen.getByRole("dialog", { name: "New policy" })).toBe(next);
    expect(within(next).getByLabelText("Name")).toHaveProperty("value", "Second");
    expect(created).toEqual([]);
    expect(srv.paths()).toEqual(["POST /api/models/policies"]);
  });
});

describe("#49 review: New policy draft", () => {
  it("an answer to an earlier opening keeps a reopened draft whose Start from was changed", async () => {
    const reply = held();
    const { srv, router, dialog } = await start(byName("New policy"), reply.promise, true);
    await userEvent.click(within(dialog).getByRole("button", { name: "Create policy" }));
    await waitFor(() => expect(srv.paths()).toEqual(["POST /api/models/policies"]));
    await leave(router);
    await gone();
    await userEvent.click(screen.getByRole("button", { name: "New policy" }));
    const next = await screen.findByRole("dialog", { name: "New policy" });
    const startFrom = within(next).getByLabelText("Start from") as HTMLSelectElement;
    await userEvent.selectOptions(startFrom, "A copy of Balanced");
    await reply.answer(Response.json({ ...fast, id: "pol_new", name: "Cheap" }));
    expect(await screen.findByText("Cheap created.")).toBeTruthy();
    expect((within(next).getByLabelText("Start from") as HTMLSelectElement).value).toBe("pol_balanced");
    expect(within(next).getByLabelText("Name")).toHaveProperty("value", "Cheap");
  });
});
