/**
 * The People and Providers dialogs, opened from their pages, across a real offline → online cycle: an action
 * confirmed while offline and then cancelled or navigated away from is never sent; one left alone is sent exactly
 * once, with the values as confirmed; an answer to an earlier opening never touches a later one.
 */
import { onlineManager } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PublicProvider, PublicUser } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { goOffline, goOnline, leave, renderWithPages } from "../../test/offline.tsx";
import { testAdmin } from "../../test/viewers.ts";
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
 * The server: people and providers in memory, every non-GET request recorded with its body. Writes answer with the
 * body merged into the record, or with `hold` once the test settles it.
 */
function server(hold?: Promise<Response>) {
  const users = new Map([testAdmin, sam].map((u) => [u.id, u]));
  const provs = new Map<string, PublicProvider>(providers.map((p) => [p.id, p]));
  const writes: Write[] = [];
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input), "http://test").pathname;
    if (method === "GET") {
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
  status: string;
  write: string;
  done?: string;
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
    },
    confirm: "Add person",
    status: "You're offline. Sam will be added when you're back online. Cancel to not add them.",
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
    status: "You're offline. Sam's password will be changed when you're back online. Cancel to leave it as it is.",
    write: "PATCH /api/users/u_sam",
    done: "Password for Sam changed.",
  },
  {
    name: "Remove person",
    page: <UsersSection />,
    open: () => fromMenu("Actions for Sam", "Remove"),
    title: "Remove Sam?",
    confirm: "Remove",
    status: "You're offline. Sam will be removed when you're back online. Cancel to keep them.",
    write: "DELETE /api/users/u_sam",
    done: "Sam removed.",
  },
  {
    name: "Delete provider",
    page: <ProvidersSection />,
    open: () => onCard("OpenRouter", "Delete"),
    title: "Delete OpenRouter?",
    confirm: "Delete provider",
    status: "You're offline. OpenRouter will be deleted when you're back online. Cancel to keep it.",
    write: "DELETE /api/providers/prv_or",
    done: "OpenRouter deleted.",
  },
  {
    name: "Edit provider",
    page: <ProvidersSection />,
    open: () => onCard("OpenRouter", "Edit"),
    title: "Edit OpenRouter",
    confirm: "Save provider",
    status: "You're offline. OpenRouter will be saved when you're back online. Cancel to leave it as it was.",
    write: "PATCH /api/providers/prv_or",
    done: "OpenRouter saved.",
  },
];

const gone = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

beforeEach(() => onlineManager.setOnline(true));
afterEach(() => {
  onlineManager.setOnline(true);
  setFetch((...a) => globalThis.fetch(...a));
});

const start = async ({ page, open, title, fill }: Pick<Case, "page" | "open" | "title" | "fill">, hold?: Promise<Response>, persistent = false) => {
  const srv = server(hold);
  const app = renderWithPages(page, { persistent });
  await open();
  const dialog = await screen.findByRole("dialog", { name: title });
  await fill?.(dialog);
  return { srv, dialog, ...app };
};

describe.each(cases)("$name while offline", (c) => {
  const confirmOffline = async (dialog: HTMLElement, status = true) => {
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: c.confirm }));
    if (status) expect(await within(dialog).findByRole("status")).toHaveProperty("textContent", c.status);
  };

  it("Cancel takes it back", async () => {
    const { srv, client, dialog } = await start(c);
    await confirmOffline(dialog);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await gone();
    await goOnline(client);
    expect(srv.paths()).toEqual([]);
  });

  it("navigating away takes it back", async () => {
    const { srv, client, router, dialog } = await start(c);
    await confirmOffline(dialog, false);
    await leave(router);
    await screen.findByText("Somewhere else");
    await goOnline(client);
    expect(srv.paths()).toEqual([]);
  });

  it("left alone, it is sent exactly once when the connection returns", async () => {
    const { srv, client, dialog } = await start(c);
    await confirmOffline(dialog);
    await userEvent.click(within(dialog).getByRole("button", { name: c.confirm }));
    await goOnline(client);
    expect(srv.paths()).toEqual([c.write]);
    await gone();
    if (c.done) expect(await screen.findByText(c.done)).toBeTruthy();
  });

  it("online, it works as before", async () => {
    const { srv, dialog } = await start(c);
    await userEvent.click(within(dialog).getByRole("button", { name: c.confirm }));
    await gone();
    expect(srv.paths()).toEqual([c.write]);
  });
});

const editProvider = cases.find((c) => c.name === "Edit provider")!;
const renamed = (name: string) => ({ ...editProvider, fill: async (d: HTMLElement) => {
  const field = within(d).getByLabelText("Name");
  await userEvent.clear(field);
  await userEvent.type(field, name);
} });

describe("Edit provider with unsaved changes while offline", () => {
  it("Cancel, then Discard changes, takes the save back", async () => {
    const { srv, client, dialog } = await start(renamed("Router"));
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Save provider" }));
    await within(dialog).findByRole("status");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    const ask = await screen.findByRole("dialog", { name: "Leave without saving?" });
    await userEvent.click(within(ask).getByRole("button", { name: "Discard changes" }));
    await gone();
    await goOnline(client);
    expect(srv.paths()).toEqual([]);
  });

  it("leaving the page, then Discard changes, takes the save back", async () => {
    const { srv, client, router, dialog } = await start(renamed("Router"));
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Save provider" }));
    await within(dialog).findByRole("status");
    void router.navigate({ to: "/elsewhere" } as never);
    const ask = await screen.findByRole("dialog", { name: "Leave without saving?" });
    await userEvent.click(within(ask).getByRole("button", { name: "Discard changes" }));
    await screen.findByText("Somewhere else");
    await goOnline(client);
    expect(srv.paths()).toEqual([]);
  });

  it("sends the name as confirmed, not one typed while it waits", async () => {
    const { srv, client, dialog } = await start(renamed("Router"));
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Save provider" }));
    await within(dialog).findByRole("status");
    const field = within(dialog).getByLabelText("Name");
    // jsdom does not apply a disabled fieldset to its inputs (browsers do), so typing still reaches the draft here.
    expect(field.closest("fieldset")).toHaveProperty("disabled", true);
    await userEvent.type(field, " edited");
    await goOnline(client);
    expect(srv.writes).toEqual([
      { method: "PATCH", path: "/api/providers/prv_or", body: toProviderPatch(openRouter, { ...providerToDraft(openRouter), name: "Router" }) },
    ]);
    expect((srv.writes[0]!.body as { name: string }).name).toBe("Router");
  });
});

describe("An answer to an earlier opening", () => {
  it("reports as a toast and leaves a later confirmation open", async () => {
    const reply = held();
    const deleteOpenRouter = cases.find((c) => c.name === "Delete provider")!;
    const { srv, router, dialog } = await start(deleteOpenRouter, reply.promise, true);
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete provider" }));
    await act(async () => onlineManager.setOnline(true));
    await waitFor(() => expect(srv.paths()).toEqual(["DELETE /api/providers/prv_or"]));
    // Leaving closes the confirmation; the page stays (as the list column does on phones), so Delete can be opened again.
    await leave(router);
    await gone();
    await onCard("Demo", "Delete");
    const later = await screen.findByRole("dialog", { name: "Delete Demo?" });
    await reply.answer(Response.json({ ok: true }));
    expect(await screen.findByText("OpenRouter deleted.")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Delete Demo?" })).toBe(later);
    expect(srv.paths()).toEqual(["DELETE /api/providers/prv_or"]);
  });
});
