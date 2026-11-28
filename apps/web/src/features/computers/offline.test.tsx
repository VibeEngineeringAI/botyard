/**
 * Stop, Stop all idle, Start and Run a command across a real offline → online cycle: an action confirmed while offline
 * and then cancelled, closed or navigated away from is never sent; one left alone is sent exactly once.
 */
import { act, screen, waitFor, within } from "@testing-library/react";
import { onlineManager } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Bot, Computer, CoordinatorPolicy } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { goOffline, goOnline, leave, renderWithPages } from "../../test/offline.tsx";
import { ComputersPage } from "./ComputersPage.tsx";
import { ExecDrawer } from "./ExecDrawer.tsx";
import { StopDialog } from "./StopDialog.tsx";

const pike: Computer = { id: "cmp_pike", botId: "b_pike", name: "pike-01", state: "idle", provider: "mock", memoryMiB: 256, distro: "alpine", leases: [], createdAt: 0, updatedAt: 0 };
const quill: Computer = { ...pike, id: "cmp_quill", botId: "b_quill", name: "quill-01" };
const wren: Computer = { ...pike, id: "cmp_wren", botId: "b_wren", name: "wren-01", state: "stopped" };
const bot = (id: string, name: string) =>
  ({ id, name, color: "#3867C8", glyph: "circle", computer: { enabled: true, autoStart: false, memoryMiB: 256, diskMiB: 2048, distro: "alpine", network: true } }) as Bot;
const bots = [bot("b_pike", "Pike"), bot("b_quill", "Quill"), bot("b_wren", "Wren")];
const policy: CoordinatorPolicy = { maxConcurrent: 4, idleTimeoutSeconds: 600, evictLruWhenFull: true, snapshotOnShutdown: true, maxLifetimeSeconds: 0, leaseTtlSeconds: 120 };

interface Write {
  method: string;
  path: string;
  body: unknown;
}

/**
 * The server: computers in memory, every non-GET request recorded with its body. A stop of a leased computer needs
 * `force`. `hold` keeps every write's answer until the test settles it.
 */
function server({ leased = false, computers = [pike, quill, wren], hold }: { leased?: boolean; computers?: Computer[]; hold?: Promise<Response> } = {}) {
  const state = new Map(computers.map((c) => [c.id, { ...c }]));
  const writes: Write[] = [];
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input), "http://test").pathname;
    if (method === "GET") {
      if (path === "/api/computers") return Response.json({ items: [...state.values()] });
      if (path === "/api/coordinator/policy") return Response.json(policy);
      if (path === "/api/bots") return Response.json({ items: bots });
      return Response.json({ items: [] });
    }
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    writes.push({ method, path, body });
    // Every held request gets its own copy of the one answer.
    if (hold) return (await hold).clone();
    const stop = /^\/api\/computers\/([^/]+)\/stop$/.exec(path);
    if (stop) {
      if (leased && !body.force) return Response.json({ error: { code: "leased", message: "A chat holds it." } }, { status: 409 });
      const c = state.get(stop[1]!)!;
      c.state = "stopped";
      return Response.json(c);
    }
    const start = /^\/api\/bots\/([^/]+)\/computer\/start$/.exec(path);
    if (start) {
      const c = [...state.values()].find((x) => x.botId === start[1])!;
      c.state = "ready";
      return Response.json(c);
    }
    if (path === "/api/computers/cmp_pike/exec") return Response.json({ exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5, timedOut: false });
    return Response.json({ error: { code: "unexpected", message: path } }, { status: 500 });
  }) as typeof fetch);
  return { state, writes, paths: () => writes.map((w) => `${w.method} ${w.path}`) };
}

/** A promise of a response, settled by the test. */
function held() {
  let answer!: (r: Response) => void;
  const promise = new Promise<Response>((r) => (answer = r));
  return { promise, answer: (r: Response) => act(async () => answer(r)) };
}

/** A page with a button that opens `dialog`. */
function Opener({ label, dialog }: { label: string; dialog: (open: boolean, close: () => void) => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        {label}
      </button>
      {dialog(open, () => setOpen(false))}
    </>
  );
}

const open = async (label: string, title: string) => {
  await userEvent.click(await screen.findByRole("button", { name: label }));
  return screen.findByRole("dialog", { name: title });
};
const gone = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

beforeEach(() => onlineManager.setOnline(true));
afterEach(() => {
  onlineManager.setOnline(true);
  setFetch((...a) => globalThis.fetch(...a));
});

const stopDialog = (persistent = false, leased = false) => {
  const srv = server({ leased });
  const app = renderWithPages(
    <Opener label="Stop…" dialog={(o, close) => <StopDialog computer={pike} defaultSnapshot conversations={new Map()} mayForce open={o} onClose={close} />} />,
    { persistent },
  );
  return { srv, ...app };
};

describe("Stop while offline", () => {
  it("Cancel takes it back", async () => {
    const { srv, client } = stopDialog();
    const dialog = await open("Stop…", "Stop pike-01?");
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect(await within(dialog).findByRole("status")).toHaveProperty("textContent", "You're offline. pike-01 will stop when you're back online. Cancel to keep it running.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await gone();
    await goOnline(client);
    expect(srv.paths()).toEqual([]);
    expect(srv.state.get(pike.id)!.state).toBe("idle");
  });

  it("navigating away takes it back, also when the page stays mounted", async () => {
    for (const persistent of [false, true]) {
      const { srv, client, router, unmount } = stopDialog(persistent);
      const dialog = await open("Stop…", "Stop pike-01?");
      goOffline();
      await userEvent.click(within(dialog).getByRole("button", { name: "Stop" }));
      await leave(router);
      await screen.findByText("Somewhere else");
      await gone();
      await goOnline(client);
      expect(srv.paths()).toEqual([]);
      unmount();
    }
  });

  it("left alone, it is sent exactly once when the connection returns", async () => {
    const { srv, client } = stopDialog();
    const dialog = await open("Stop…", "Stop pike-01?");
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Stop" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Stop" }));
    await goOnline(client);
    expect(srv.paths()).toEqual(["POST /api/computers/cmp_pike/stop"]);
    await gone();
    expect(await screen.findByText("pike-01 stopped.")).toBeTruthy();
  });

  it("a forced stop confirmed offline and then cancelled is not sent", async () => {
    const { srv, client } = stopDialog(false, true);
    const dialog = await open("Stop…", "Stop pike-01?");
    await userEvent.click(within(dialog).getByRole("button", { name: "Stop" }));
    await within(dialog).findByText("It is in use.");
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Force stop" }));
    await within(dialog).findByRole("status");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await gone();
    await goOnline(client);
    expect(srv.paths()).toEqual(["POST /api/computers/cmp_pike/stop"]);
    expect(srv.state.get(pike.id)!.state).toBe("idle");
  });

  it("sends the snapshot choice as confirmed", async () => {
    const { srv, client } = stopDialog();
    const dialog = await open("Stop…", "Stop pike-01?");
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Stop" }));
    await within(dialog).findByRole("status");
    const box = within(dialog).getByRole("checkbox", { name: /Save a snapshot first/ });
    expect(box).toHaveProperty("disabled", true);
    await userEvent.click(box);
    await goOnline(client);
    expect(srv.writes).toEqual([{ method: "POST", path: "/api/computers/cmp_pike/stop", body: { force: false, snapshot: true } }]);
  });

  it("online, Stop works as before", async () => {
    const { srv } = stopDialog();
    const dialog = await open("Stop…", "Stop pike-01?");
    expect(within(dialog).queryByRole("status")).toBeNull();
    await userEvent.click(within(dialog).getByRole("button", { name: "Stop" }));
    await gone();
    expect(srv.paths()).toEqual(["POST /api/computers/cmp_pike/stop"]);
    expect(srv.state.get(pike.id)!.state).toBe("stopped");
  });
});

// Start and Stop all idle are tested through the page, which hands them the live computers list and policy.
const page = (computers?: Computer[], { hold, persistent = false }: { hold?: Promise<Response>; persistent?: boolean } = {}) => {
  const srv = server({ computers, hold });
  const app = renderWithPages(<ComputersPage />, { persistent });
  return { srv, ...app };
};
const openFromPage = async (label: string, title: string) => {
  const button = await screen.findByRole("button", { name: label });
  await waitFor(() => expect(button).toHaveProperty("disabled", false));
  await userEvent.click(button);
  return screen.findByRole("dialog", { name: title });
};
const openIdle = () => openFromPage("Stop all idle", "Stop all idle computers?");
const openStart = () => openFromPage("Start computer", "Start a computer");

describe("Stop all idle while offline", () => {
  it("Cancel takes it back", async () => {
    const { srv, client } = page();
    const dialog = await openIdle();
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Stop 2" }));
    expect(await within(dialog).findByRole("status")).toHaveProperty("textContent", "You're offline. They will stop when you're back online. Cancel to keep them running.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await gone();
    await goOnline(client);
    expect(srv.paths()).toEqual([]);
  });

  it("navigating away takes it back", async () => {
    const { srv, client, router } = page();
    const dialog = await openIdle();
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Stop 2" }));
    await leave(router);
    await goOnline(client);
    expect(srv.paths()).toEqual([]);
  });

  it("left alone, each computer is stopped once", async () => {
    const { srv, client } = page();
    const dialog = await openIdle();
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Stop 2" }));
    await goOnline(client);
    expect(srv.writes).toEqual([
      { method: "POST", path: "/api/computers/cmp_pike/stop", body: { snapshot: true } },
      { method: "POST", path: "/api/computers/cmp_quill/stop", body: { snapshot: true } },
    ]);
    expect(await screen.findByText("Stopped 2 idle computers.")).toBeTruthy();
  });

  it("sends exactly what was confirmed, though the list and the policy change before the connection returns", async () => {
    const { srv, client } = page([pike, { ...quill, state: "ready" }, wren]);
    const dialog = await openIdle();
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Stop 1" }));
    await within(dialog).findByRole("status");
    // A live update while offline: quill-01 has gone idle too, and snapshots were turned off.
    srv.state.get(quill.id)!.state = "idle";
    client.setQueryData<{ items: Computer[] }>(qk.computers.list, { items: [...srv.state.values()] });
    client.setQueryData<CoordinatorPolicy>(qk.computers.policy, { ...policy, snapshotOnShutdown: false });
    // The page has taken the update in: the header now counts quill-01 among the idle.
    await waitFor(() => expect(screen.getByRole("button", { name: "Stop all idle" })).toHaveProperty("disabled", false));
    await waitFor(() => expect(screen.getAllByText("Idle (2)").length).toBeGreaterThan(0));
    expect(within(dialog).getByRole("button", { name: "Stop 1" })).toBeTruthy();
    expect(within(dialog).queryByText("quill-01")).toBeNull();
    await goOnline(client);
    expect(srv.writes).toEqual([{ method: "POST", path: "/api/computers/cmp_pike/stop", body: { snapshot: true } }]);
    expect(srv.state.get(quill.id)!.state).toBe("idle");
    expect(await screen.findByText("Stopped 1 idle computer.")).toBeTruthy();
  });

  it("an answer to an earlier opening reports as a toast and leaves the next one open", async () => {
    const reply = held();
    // The page stays mounted across routes here, so the dialog can be opened again after leaving closed it.
    const { srv, router } = page(undefined, { hold: reply.promise, persistent: true });
    const dialog = await openIdle();
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Stop 2" }));
    await act(async () => onlineManager.setOnline(true));
    await waitFor(() => expect(srv.paths()).toHaveLength(2));
    await leave(router);
    await gone();
    const next = await openIdle();
    await reply.answer(Response.json(pike));
    expect(await screen.findByText("Stopped 2 idle computers.")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Stop all idle computers?" })).toBe(next);
    expect(srv.paths()).toEqual(["POST /api/computers/cmp_pike/stop", "POST /api/computers/cmp_quill/stop"]);
  });

  it("online, it works as before", async () => {
    const { srv } = page();
    const dialog = await openIdle();
    await userEvent.click(within(dialog).getByRole("button", { name: "Stop 2" }));
    await gone();
    expect(srv.paths()).toEqual(["POST /api/computers/cmp_pike/stop", "POST /api/computers/cmp_quill/stop"]);
  });
});

describe("Start while offline", () => {
  it("Cancel takes it back", async () => {
    const { srv, client } = page();
    const dialog = await openStart();
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Start" }));
    expect(await within(dialog).findByRole("status")).toHaveProperty("textContent", "You're offline. Wren's computer will start when you're back online. Cancel to leave it stopped.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await gone();
    await goOnline(client);
    expect(srv.paths()).toEqual([]);
  });

  it("navigating away takes it back", async () => {
    const { srv, client, router } = page();
    const dialog = await openStart();
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Start" }));
    await leave(router);
    await goOnline(client);
    expect(srv.paths()).toEqual([]);
  });

  it("left alone, it is sent once", async () => {
    const { srv, client } = page();
    const dialog = await openStart();
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Start" }));
    await goOnline(client);
    expect(srv.paths()).toEqual(["POST /api/bots/b_wren/computer/start"]);
    expect(await screen.findByText("wren-01 is running.")).toBeTruthy();
  });

  it("online, it works as before", async () => {
    const { srv } = page();
    const dialog = await openStart();
    await userEvent.click(within(dialog).getByRole("button", { name: "Start" }));
    await gone();
    expect(srv.paths()).toEqual(["POST /api/bots/b_wren/computer/start"]);
  });
});

const execDrawer = (hold?: Promise<Response>) => {
  const srv = server({ hold });
  const app = renderWithPages(<Opener label="Run a command…" dialog={(o, close) => <ExecDrawer computer={pike} open={o} onClose={close} />} />);
  return { srv, ...app };
};
const run = async (drawer: HTMLElement) => {
  await userEvent.type(within(drawer).getByLabelText("Command"), "uname -a");
  await userEvent.click(within(drawer).getByRole("button", { name: "Run" }));
};

describe("Run a command while offline", () => {
  it("closing the drawer takes it back", async () => {
    const { srv, client } = execDrawer();
    const drawer = await open("Run a command…", "Run a command on pike-01");
    goOffline();
    await run(drawer);
    expect(await within(drawer).findByRole("status")).toHaveProperty("textContent", "You're offline. The command runs when you're back online. Close this to not run it.");
    await userEvent.click(within(drawer).getByRole("button", { name: "Close" }));
    await gone();
    await goOnline(client);
    expect(srv.paths()).toEqual([]);
  });

  it("navigating away takes it back", async () => {
    const { srv, client, router } = execDrawer();
    const drawer = await open("Run a command…", "Run a command on pike-01");
    goOffline();
    await run(drawer);
    await leave(router);
    await goOnline(client);
    expect(srv.paths()).toEqual([]);
  });

  it("left alone, it runs once and shows the output", async () => {
    const { srv, client } = execDrawer();
    const drawer = await open("Run a command…", "Run a command on pike-01");
    goOffline();
    await run(drawer);
    await goOnline(client);
    expect(srv.paths()).toEqual(["POST /api/computers/cmp_pike/exec"]);
    expect(await within(drawer).findByRole("region", { name: "Command output" })).toBeTruthy();
  });

  it("online, it works as before", async () => {
    const { srv } = execDrawer();
    const drawer = await open("Run a command…", "Run a command on pike-01");
    await run(drawer);
    expect(await within(drawer).findByRole("region", { name: "Command output" })).toBeTruthy();
    expect(srv.paths()).toEqual(["POST /api/computers/cmp_pike/exec"]);
  });

  it("sends the time limit as confirmed", async () => {
    const { srv, client } = execDrawer();
    const drawer = await open("Run a command…", "Run a command on pike-01");
    goOffline();
    await run(drawer);
    await within(drawer).findByRole("status");
    const limit = within(drawer).getByLabelText("Time limit");
    expect(limit).toHaveProperty("disabled", true);
    await userEvent.selectOptions(limit, "300");
    await goOnline(client);
    expect(srv.writes).toEqual([{ method: "POST", path: "/api/computers/cmp_pike/exec", body: { command: "uname -a", timeoutMs: 60_000 } }]);
  });

  it("a command already sent when the drawer is closed reports its failure as a toast", async () => {
    const reply = held();
    const { srv } = execDrawer(reply.promise);
    const drawer = await open("Run a command…", "Run a command on pike-01");
    goOffline();
    await run(drawer);
    await act(async () => onlineManager.setOnline(true));
    await waitFor(() => expect(srv.paths()).toEqual(["POST /api/computers/cmp_pike/exec"]));
    await userEvent.click(within(drawer).getByRole("button", { name: "Close" }));
    await gone();
    await reply.answer(Response.json({ error: { code: "capacity", message: "4 computers are running. All are in use." } }, { status: 503 }));
    expect(await screen.findByText("“uname -a” did not run on pike-01. 4 computers are running. All are in use.")).toBeTruthy();
    expect(srv.writes).toEqual([{ method: "POST", path: "/api/computers/cmp_pike/exec", body: { command: "uname -a", timeoutMs: 60_000 } }]);
  });

  it("a command already sent when the drawer is closed reports how it exited", async () => {
    const reply = held();
    const { srv } = execDrawer(reply.promise);
    const drawer = await open("Run a command…", "Run a command on pike-01");
    await run(drawer);
    await waitFor(() => expect(srv.paths()).toHaveLength(1));
    await userEvent.click(within(drawer).getByRole("button", { name: "Close" }));
    await gone();
    await reply.answer(Response.json({ exitCode: 2, stdout: "", stderr: "no such file", durationMs: 5, timedOut: false }));
    expect(await screen.findByText("“uname -a” on pike-01 exited with code 2.")).toBeTruthy();
    expect(srv.paths()).toEqual(["POST /api/computers/cmp_pike/exec"]);
  });
});
