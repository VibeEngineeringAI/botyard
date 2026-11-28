/**
 * Run a command: the outcome of a command already sent is not lost when the drawer closes before it answers.
 * (Stop, Stop all idle, Start and Run pressed offline fail at once, see oneShot.ts, so nothing is left to send later.)
 */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { Computer } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { ToastProvider } from "../../ui/index.ts";
import { ExecDrawer } from "./ExecDrawer.tsx";
import { resetExecSessions } from "./execSessions.ts";

const pike: Computer = { id: "cmp_pike", botId: "b_pike", name: "pike-01", state: "idle", provider: "mock", memoryMiB: 256, distro: "alpine", leases: [], createdAt: 0, updatedAt: 0 };

/** The server: every write recorded; its answer is `hold` once the test settles it, or a clean exit. */
function server(hold?: Promise<Response>) {
  const writes: string[] = [];
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "GET") return Response.json({ items: [] });
    writes.push(`${method} ${new URL(String(input), "http://test").pathname}`);
    if (hold) return hold;
    return Response.json({ exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5, timedOut: false });
  }) as typeof fetch);
  return { writes };
}

/** A promise of a response, settled by the test. */
function held() {
  let answer!: (r: Response) => void;
  const promise = new Promise<Response>((r) => (answer = r));
  return { promise, answer: (r: Response) => act(async () => answer(r)) };
}

function Opener() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Run a command…
      </button>
      <ExecDrawer computer={pike} open={open} onClose={() => setOpen(false)} />
    </>
  );
}

const openAndRun = async () => {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <Opener />
      </ToastProvider>
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Run a command…" }));
  const drawer = await screen.findByRole("dialog", { name: "Run a command on pike-01" });
  await userEvent.type(within(drawer).getByLabelText("Command"), "uname -a");
  await userEvent.click(within(drawer).getByRole("button", { name: "Run" }));
  return drawer;
};
const closeDrawer = async (drawer: HTMLElement) => {
  await userEvent.click(within(drawer).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
};

afterEach(() => {
  resetExecSessions();
  setFetch((...a) => globalThis.fetch(...a));
});

describe("Run a command already sent when the drawer closes", () => {
  it("online, the drawer shows the output", async () => {
    const srv = server();
    const drawer = await openAndRun();
    expect(await within(drawer).findByRole("region", { name: "Command output" })).toBeTruthy();
    expect(srv.writes).toEqual(["POST /api/computers/cmp_pike/exec"]);
  });

  it("reports its failure", async () => {
    const reply = held();
    const srv = server(reply.promise);
    const drawer = await openAndRun();
    await waitFor(() => expect(srv.writes).toEqual(["POST /api/computers/cmp_pike/exec"]));
    await closeDrawer(drawer);
    await reply.answer(Response.json({ error: { code: "capacity", message: "4 computers are running. All are in use." } }, { status: 503 }));
    expect(await screen.findByText("“uname -a” did not run on pike-01. 4 computers are running. All are in use.")).toBeTruthy();
  });

  it("reports how it exited", async () => {
    const reply = held();
    const srv = server(reply.promise);
    const drawer = await openAndRun();
    await waitFor(() => expect(srv.writes).toHaveLength(1));
    await closeDrawer(drawer);
    await reply.answer(Response.json({ exitCode: 2, stdout: "", stderr: "no such file", durationMs: 5, timedOut: false }));
    expect(await screen.findByText("“uname -a” on pike-01 exited with code 2.")).toBeTruthy();
  });
});
