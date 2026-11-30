/**
 * The People and Providers dialogs, opened from their pages, across a real offline → online cycle: an action
 * confirmed while offline and then cancelled or navigated away from never reaches the server; one left alone is sent
 * once, with the values as confirmed; an answer to an earlier opening never touches a later one. The fake network
 * refuses every request while offline, as a browser does.
 */
import { onlineManager, type QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PublicProvider, PublicUser } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { goOffline, goOnline, leave, renderWithPages } from "../../test/offline.tsx";
import { testAdmin } from "../../test/viewers.ts";
import { passwordOnly } from "../account/testAuthConfig.ts";
import { providers } from "../models/testkit.ts";
import { providerToDraft, toProviderPatch } from "./providerForm.ts";
import { ProvidersSection } from "./ProvidersSection.tsx";
import { UsersSection } from "./UsersSection.tsx";

const sam: PublicUser = { id: "u_sam", email: "sam@example.com", name: "Sam", role: "member", disabled: false, hasPassword: true, createdAt: 0, updatedAt: 0 };
const openRouter = providers[0]!;

interface Write {
  method: string;
  path: string;
  body: unknown;
}

/**
 * The server: people and providers in memory, every write that reached it recorded with its body. Writes answer with
 * the body merged into the record, or with `hold` once the test settles it.
 */
function server(hold?: Promise<Response>) {
  const users = new Map([testAdmin, sam].map((u) => [u.id, u]));
  const provs = new Map<string, PublicProvider>(providers.map((p) => [p.id, p]));
  const writes: Write[] = [];
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!onlineManager.isOnline()) throw new TypeError("Failed to fetch");
    const method = init?.method ?? "GET";
    const path = new URL(String(input), "http://test").pathname;
    if (method === "GET") {
      if (path === "/api/auth/config") return Response.json(passwordOnly());
      if (path === "/api/users") return Response.json({ items: [...users.values()] });
      if (path === "/api/providers") return Response.json({ items: [...provs.values()] });
      return Response.json({ items: [] });
    }
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    writes.push({ method, path, body });
    if (hold) return hold;
    const [, , kind, id] = path.split("/");
    const store: Map<string, object> = kind === "providers" ? provs : users;
    if (method === "DELETE") {
      store.delete(id!);
      return Response.json({ ok: true });
    }
    const record = { ...(id ? store.get(id) : kind === "providers" ? openRouter : sam), ...body };
    return Response.json(record);
  }) as typeof fetch);
  return { writes, paths: () => writes.map((w) => `${w.method} ${w.path}`) };
}

/** A promise of a response, settled by the test. */
function held() {
  let answer!: (r: Response) => void;
  const promise = new Promise<Response>((r) => (answer = r));
  return { promise, answer: (r: Response) => act(async () => answer(r)) };
}

const fromMenu = async (trigger: string, item: string) => {
  await userEvent.click(await screen.findByRole("button", { name: trigger }));
  await userEvent.click(screen.getByRole("menuitem", { name: item }));
};
/** The button `name` on the provider card that shows `provider`. */
const onCard = async (provider: string, name: string) => {
  const card = (await screen.findByText(provider, { selector: "strong" })).closest("li")!;
  await userEvent.click(within(card).getByRole("button", { name }));
};

interface Case {
  name: string;
  page: ReactNode;
  open: () => Promise<void>;
  title: string;
  fill?: (dialog: HTMLElement) => Promise<void>;
  confirm: string;
  write: string;
  done: string;
}

const cases: Case[] = [
  {
    name: "Add person",
    page: <UsersSection />,
    open: async () => userEvent.click(await screen.findByRole("button", { name: "Add person" })),
    title: "Add person",
    fill: async (d) => {
      await userEvent.type(within(d).getByLabelText("Email"), "sam@example.com");
      await userEvent.type(within(d).getByLabelText("Name"), "Sam");
      await userEvent.type(within(d).getByLabelText("Password"), "correct horse battery");
    },
    confirm: "Add person",
    write: "POST /api/users",
    done: "Sam added.",
  },
  {
    name: "Reset password",
    page: <UsersSection />,
    open: () => fromMenu("Actions for Sam", "Reset password"),
    title: "Reset password for Sam",
    fill: (d) => userEvent.type(within(d).getByLabelText("New password"), "correct horse battery"),
    confirm: "Save password",
    write: "PATCH /api/users/u_sam",
    done: "Password for Sam changed.",
  },
  {
    name: "Remove person",
    page: <UsersSection />,
    open: () => fromMenu("Actions for Sam", "Remove"),
    title: "Remove Sam?",
    confirm: "Remove",
    write: "DELETE /api/users/u_sam",
    done: "Sam removed.",
  },
  {
    name: "Delete provider",
    page: <ProvidersSection />,
    open: () => onCard("OpenRouter", "Delete"),
    title: "Delete OpenRouter?",
    confirm: "Delete provider",
    write: "DELETE /api/providers/prv_or",
    done: "OpenRouter deleted.",
  },
  {
    name: "Edit provider",
    page: <ProvidersSection />,
    open: () => onCard("OpenRouter", "Edit"),
    title: "Edit OpenRouter",
    confirm: "Save provider",
    write: "PATCH /api/providers/prv_or",
    done: "OpenRouter saved.",
  },
];

const gone = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

// A failed test must not leave a paused mutation to be resumed into the next one.
const clients: QueryClient[] = [];
beforeEach(() => onlineManager.setOnline(true));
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
    expect(await screen.findByText(c.done)).toBeTruthy();
  });

  it("online, it works", async () => {
    const { srv, dialog } = await start(c);
    await userEvent.click(within(dialog).getByRole("button", { name: c.confirm }));
    await gone();
    expect(srv.paths()).toEqual([c.write]);
    expect(await screen.findByText(c.done)).toBeTruthy();
  });
});

describe("Edit provider while offline", () => {
  it("sends the name as confirmed, not one typed while it waits", async () => {
    const editProvider = cases.find((c) => c.name === "Edit provider")!;
    const { srv, client, dialog } = await start(editProvider);
    const field = within(dialog).getByLabelText("Name");
    await userEvent.clear(field);
    await userEvent.type(field, "Router");
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Save provider" }));
    // jsdom does not apply a disabled fieldset to its inputs (browsers do), so typing would reach the draft anyway.
    await userEvent.type(within(dialog).getByLabelText("Name"), " edited");
    await goOnline(client);
    expect(srv.writes).toEqual([
      { method: "PATCH", path: "/api/providers/prv_or", body: toProviderPatch(openRouter, { ...providerToDraft(openRouter), name: "Router" }) },
    ]);
  });
});

describe("An answer to an earlier opening", () => {
  it("reports as a toast and leaves a later confirmation open", async () => {
    const reply = held();
    const deleteOpenRouter = cases.find((c) => c.name === "Delete provider")!;
    const { srv, router, dialog } = await start(deleteOpenRouter, reply.promise, true);
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete provider" }));
    await waitFor(() => expect(srv.paths()).toEqual(["DELETE /api/providers/prv_or"]));
    // The page stays on every route (as the list column does on phones). Leave, and close the confirmation if it is still open.
    await leave(router);
    const still = screen.queryByRole("dialog", { name: "Delete OpenRouter?" });
    if (still) await userEvent.click(within(still).getByRole("button", { name: "Cancel" }));
    await gone();
    await onCard("Demo", "Delete");
    const later = await screen.findByRole("dialog", { name: "Delete Demo?" });
    await reply.answer(Response.json({ ok: true }));
    expect(await screen.findByText("OpenRouter deleted.")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Delete Demo?" })).toBe(later);
    expect(srv.paths()).toEqual(["DELETE /api/providers/prv_or"]);
  });
});

const byName = (name: string) => cases.find((c) => c.name === name)!;

describe("#49 review: settings dialogs", () => {
  it("Edit provider: closing while a save is on its way asks nothing and waits for the answer", async () => {
    const reply = held();
    const { srv, dialog } = await start(byName("Edit provider"), reply.promise);
    const field = within(dialog).getByLabelText("Name");
    await userEvent.clear(field);
    await userEvent.type(field, "Router");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(srv.paths()).toEqual(["PATCH /api/providers/prv_or"]));
    act(() => void dialog.dispatchEvent(new Event("cancel", { cancelable: true })));
    await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Leave without saving?" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Edit OpenRouter" })).toBe(dialog);
    await reply.answer(Response.json({ ...openRouter, name: "Router" }));
    await gone();
    expect(srv.paths()).toEqual(["PATCH /api/providers/prv_or"]);
  });

  for (const c of ["Add person", "Reset password"]) {
    it(`${c}: the fields are locked while it waits for the connection`, async () => {
      const { client, dialog } = await start(byName(c));
      goOffline();
      await userEvent.click(within(dialog).getByRole("button", { name: byName(c).confirm }));
      await within(dialog).findByRole("status");
      const field = within(dialog).getByLabelText(c === "Add person" ? "Email" : "New password");
      expect((field.closest("fieldset") as HTMLFieldSetElement | null)?.disabled).toBe(true);
      await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await gone();
      await goOnline(client);
    });
  }
});

describe("#50 council: Edit provider saved offline, then closed", () => {
  const confirmOfflineThenClose = async (hold?: Promise<Response>) => {
    const app = await start(byName("Edit provider"), hold);
    const field = within(app.dialog).getByLabelText("Name");
    await userEvent.clear(field);
    await userEvent.type(field, "Router");
    goOffline();
    await userEvent.click(within(app.dialog).getByRole("button", { name: "Save provider" }));
    await within(app.dialog).findByRole("status");
    await userEvent.click(within(app.dialog).getByRole("button", { name: "Close" }));
    const ask = await screen.findByRole("dialog", { name: "Leave without saving?" });
    return { ...app, ask };
  };

  it("the question goes away once the save is sent, and the dialog waits for the answer", async () => {
    const reply = held();
    const { srv, dialog } = await confirmOfflineThenClose(reply.promise);
    await act(async () => onlineManager.setOnline(true));
    await waitFor(() => expect(srv.paths()).toEqual(["PATCH /api/providers/prv_or"]));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Leave without saving?" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Edit OpenRouter" })).toBe(dialog);
    await reply.answer(Response.json({ ...openRouter, name: "Router" }));
    await gone();
    expect(srv.paths()).toEqual(["PATCH /api/providers/prv_or"]);
  });

  it("while it still waits, Keep editing and Escape keep the dialog, and Discard takes the save back", async () => {
    const { srv, client, dialog, ask } = await confirmOfflineThenClose();
    await userEvent.click(within(ask).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Leave without saving?" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Edit OpenRouter" })).toBe(dialog);
    await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    let again = await screen.findByRole("dialog", { name: "Leave without saving?" });
    act(() => void again.dispatchEvent(new Event("cancel", { cancelable: true })));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Leave without saving?" })).toBeNull());
    await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    again = await screen.findByRole("dialog", { name: "Leave without saving?" });
    await userEvent.click(within(again).getByRole("button", { name: "Discard changes" }));
    await gone();
    await goOnline(client);
    expect(srv.paths()).toEqual([]);
  });
});

describe("#50 council: Edit provider paused offline, question answered Keep editing / Escape", () => {
  it("keeps the draft and the queued save, which goes out once on reconnect with the confirmed values", async () => {
    const { srv, client, dialog } = await start(byName("Edit provider"));
    const field = within(dialog).getByLabelText("Name");
    await userEvent.clear(field);
    await userEvent.type(field, "Router");
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Save provider" }));
    await within(dialog).findByRole("status");
    await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await userEvent.click(within(await screen.findByRole("dialog", { name: "Leave without saving?" })).getByRole("button", { name: "Keep editing" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    const ask = await screen.findByRole("dialog", { name: "Leave without saving?" });
    act(() => void ask.dispatchEvent(new Event("cancel", { cancelable: true })));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Leave without saving?" })).toBeNull());
    expect(within(dialog).getByLabelText("Name")).toHaveProperty("value", "Router");
    expect(within(dialog).getByRole("status").textContent).toMatch(/You're offline/);
    expect(srv.writes).toEqual([]);
    await goOnline(client);
    expect(srv.writes).toEqual([
      { method: "PATCH", path: "/api/providers/prv_or", body: toProviderPatch(openRouter, { ...providerToDraft(openRouter), name: "Router" }) },
    ]);
    await gone();
  });
});

describe("#50 review: Edit provider saved offline, then navigating away", () => {
  const confirmOfflineThenNavigate = async (hold?: Promise<Response>) => {
    const app = await start(byName("Edit provider"), hold);
    const field = within(app.dialog).getByLabelText("Name");
    await userEvent.clear(field);
    await userEvent.type(field, "Router");
    goOffline();
    await userEvent.click(within(app.dialog).getByRole("button", { name: "Save provider" }));
    await within(app.dialog).findByRole("status");
    const navigate = app.router.navigate as (o: { to: string }) => Promise<void>;
    act(() => void navigate({ to: "/elsewhere" }));
    const ask = await screen.findByRole("dialog", { name: "Leave without saving?" });
    return { ...app, ask };
  };

  it("the route question goes away once the save is sent, and the dialog waits for the answer", async () => {
    const reply = held();
    const { srv, router, dialog } = await confirmOfflineThenNavigate(reply.promise);
    await act(async () => onlineManager.setOnline(true));
    await waitFor(() => expect(srv.paths()).toEqual(["PATCH /api/providers/prv_or"]));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Leave without saving?" })).toBeNull());
    expect(router.state.location.pathname).toBe("/");
    expect(screen.getByRole("dialog", { name: "Edit OpenRouter" })).toBe(dialog);
    expect(screen.queryByText("Somewhere else")).toBeNull();
    await reply.answer(Response.json({ ...openRouter, name: "Router" }));
    await gone();
    expect(await screen.findByText("Router saved.")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/");
    expect(srv.paths()).toEqual(["PATCH /api/providers/prv_or"]);
  });

  it("while it still waits, Keep editing keeps the draft and the queued save for reconnect", async () => {
    const { srv, client, router, dialog, ask } = await confirmOfflineThenNavigate();
    await userEvent.click(within(ask).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Leave without saving?" })).toBeNull());
    expect(router.state.location.pathname).toBe("/");
    expect(screen.getByRole("dialog", { name: "Edit OpenRouter" })).toBe(dialog);
    expect(within(dialog).getByLabelText("Name")).toHaveProperty("value", "Router");
    expect(within(dialog).getByRole("status").textContent).toMatch(/You're offline/);
    expect(srv.writes).toEqual([]);
    await goOnline(client);
    expect(srv.writes).toEqual([
      { method: "PATCH", path: "/api/providers/prv_or", body: toProviderPatch(openRouter, { ...providerToDraft(openRouter), name: "Router" }) },
    ]);
    await gone();
  });

  it("while it still waits, Discard leaves the page and takes the queued save back", async () => {
    const { srv, client, router, ask } = await confirmOfflineThenNavigate();
    await userEvent.click(within(ask).getByRole("button", { name: "Discard changes" }));
    await screen.findByText("Somewhere else");
    expect(router.state.location.pathname).toBe("/elsewhere");
    await gone();
    await goOnline(client);
    expect(srv.paths()).toEqual([]);
  });
});

describe("#50 review: Edit provider save already in flight, then navigating away", () => {
  const triggerLeave = async (router: { navigate: unknown }) => {
    const navigate = router.navigate as (o: { to: string }) => Promise<void>;
    await act(async () => {
      void navigate({ to: "/elsewhere" });
      await Promise.resolve();
    });
  };

  it("online save in flight: navigating away is not blocked and toasts once it answers", async () => {
    const reply = held();
    const { srv, router, dialog } = await start(byName("Edit provider"), reply.promise);
    const field = within(dialog).getByLabelText("Name");
    await userEvent.clear(field);
    await userEvent.type(field, "Router");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(srv.paths()).toEqual(["PATCH /api/providers/prv_or"]));
    await triggerLeave(router);
    expect(screen.queryByRole("dialog", { name: "Leave without saving?" })).toBeNull();
    await screen.findByText("Somewhere else");
    expect(router.state.location.pathname).toBe("/elsewhere");
    await gone();
    expect(srv.paths()).toEqual(["PATCH /api/providers/prv_or"]);
    await reply.answer(Response.json({ ...openRouter, name: "Router" }));
    expect(await screen.findByText("Router saved.")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/elsewhere");
    expect(srv.paths()).toEqual(["PATCH /api/providers/prv_or"]);
  });

  it("reconnect-dispatched offline save in flight: navigating away is not blocked and toasts once it answers", async () => {
    const reply = held();
    const { srv, router, dialog } = await start(byName("Edit provider"), reply.promise);
    const field = within(dialog).getByLabelText("Name");
    await userEvent.clear(field);
    await userEvent.type(field, "Router");
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Save provider" }));
    await within(dialog).findByRole("status");
    await act(async () => onlineManager.setOnline(true));
    await waitFor(() => expect(srv.paths()).toEqual(["PATCH /api/providers/prv_or"]));
    await triggerLeave(router);
    expect(screen.queryByRole("dialog", { name: "Leave without saving?" })).toBeNull();
    await screen.findByText("Somewhere else");
    expect(router.state.location.pathname).toBe("/elsewhere");
    await gone();
    expect(srv.paths()).toEqual(["PATCH /api/providers/prv_or"]);
    await reply.answer(Response.json({ ...openRouter, name: "Router" }));
    expect(await screen.findByText("Router saved.")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/elsewhere");
    expect(srv.paths()).toEqual(["PATCH /api/providers/prv_or"]);
  });
});
