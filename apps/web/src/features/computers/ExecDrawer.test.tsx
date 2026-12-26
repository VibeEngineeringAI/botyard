import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Computer } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { setApiBaseUrl } from "../../lib/connection.ts";
import { beginSession, endSession } from "../../lib/session.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { ExecForm, ExecOutput } from "./ExecDrawer.tsx";
import { resetExecSessions } from "./execSessions.ts";
import { apiError, fakeApi } from "./testApi.ts";

const computer = { id: "cmp_a", botId: "b", name: "atlas-01", state: "ready", leases: [] } as unknown as Computer;
afterEach(() => {
  resetExecSessions();
  setFetch((...a) => globalThis.fetch(...a));
});

describe("ExecForm", () => {
  it("lets someone edit a terminal suggestion before running it", async () => {
    const api = fakeApi({});
    const user = userEvent.setup();
    renderWithProviders(<ExecForm computer={computer} inline />);
    await user.click(await screen.findByRole("button", { name: "List files" }));
    const field = screen.getByLabelText("Command") as HTMLTextAreaElement;
    expect(document.activeElement).toBe(field);
    await user.keyboard(" /tmp");
    expect(field.value).toBe("ls -lah /tmp");
    expect(screen.queryByRole("group", { name: "Command suggestions" })).toBeNull();
    expect(api.calls).toHaveLength(0);
  });

  it("shows successful command output without an exit code", async () => {
    renderWithProviders(<ExecOutput command="uname" result={{ stdout: "Linux", stderr: "", exitCode: 0, timedOut: false }} />);
    expect(await screen.findByText("Linux")).toBeTruthy();
    expect(screen.queryByText("exit 0")).toBeNull();
  });

  it("runs the command with the chosen time limit and shows stdout, stderr and the exit code", async () => {
    const api = fakeApi({ "POST /api/computers/cmp_a/exec": { stdout: "Linux atlas\n", stderr: "warning: x\n", exitCode: 2, timedOut: false } });
    const user = userEvent.setup();
    renderWithProviders(<ExecForm computer={computer} />);
    await user.type(await screen.findByLabelText("Command"), "uname -a");
    await user.selectOptions(screen.getByLabelText("Time limit"), "10");
    await user.click(screen.getByRole("button", { name: "Run" }));
    expect(await screen.findByText("exit 2")).toBeTruthy();
    expect(screen.getByLabelText("Standard output").textContent).toBe("Linux atlas\n");
    expect(screen.getByLabelText("Standard error").textContent).toBe("warning: x\n");
    expect(api.calls[0]!.body).toEqual({ command: "uname -a", timeoutMs: 10_000 });
  });

  it("marks a timeout and shows server errors", async () => {
    let fail = false;
    fakeApi({
      "POST /api/computers/cmp_a/exec": () => (fail ? apiError(503, "capacity", "4 computers are running. All are in use.") : { stdout: "", stderr: "", exitCode: null, timedOut: true }),
    });
    const user = userEvent.setup();
    renderWithProviders(<ExecForm computer={computer} />);
    await user.type(await screen.findByLabelText("Command"), "sleep 999");
    await user.click(screen.getByRole("button", { name: "Run" }));
    expect(await screen.findByText("Timed out")).toBeTruthy();
    fail = true;
    await user.click(screen.getByRole("button", { name: "Run" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "4 computers are running. All are in use.");
  });

  it("runs a multi-line command with Ctrl+Enter and keeps earlier outputs in the session history", async () => {
    let n = 0;
    const api = fakeApi({ "POST /api/computers/cmp_a/exec": () => ({ stdout: `out ${++n}\n`, stderr: "", exitCode: 0, timedOut: false }) });
    const user = userEvent.setup();
    const { unmount } = renderWithProviders(<ExecForm computer={computer} />);
    const box = await screen.findByLabelText("Command");
    await user.type(box, "cd /tmp{Shift>}{Enter}{/Shift}ls");
    await user.keyboard("{Control>}{Enter}{/Control}");
    expect((await screen.findByLabelText("Standard output")).textContent).toBe("out 1\n");
    expect(api.calls[0]!.body).toEqual({ command: "cd /tmp\nls", timeoutMs: 60_000 });
    await user.click(screen.getByRole("button", { name: "Run again" }));
    await vi.waitFor(() => expect(screen.getByLabelText("Standard output").textContent).toBe("out 2\n"));
    // Pick the first run from the history to see its output again.
    const history = screen.getByRole("heading", { name: "This session" }).closest("section")!;
    const rows = within(history).getAllByRole("button", { name: /cd \/tmp/ });
    expect(rows).toHaveLength(2);
    await user.click(rows[1]!);
    expect(screen.getByLabelText("Standard output").textContent).toBe("out 1\n");
    // Closing the drawer unmounts the form; the history and the draft survive.
    unmount();
    renderWithProviders(<ExecForm computer={computer} />);
    expect(((await screen.findByLabelText("Command")) as HTMLTextAreaElement).value).toBe("cd /tmp\nls");
    expect(within(screen.getByRole("heading", { name: "This session" }).closest("section")!).getAllByRole("button", { name: /cd \/tmp/ })).toHaveLength(2);
  });

  it("cancels a running command without losing the history", async () => {
    setFetch(((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      })) as typeof fetch);
    const user = userEvent.setup();
    renderWithProviders(<ExecForm computer={computer} />);
    await user.type(await screen.findByLabelText("Command"), "sleep 100");
    await user.click(screen.getByRole("button", { name: "Run" }));
    const running = await screen.findByRole("region", { name: "Running command" });
    await act(async () => {
      await user.click(within(running).getByRole("button", { name: "Cancel" }));
    });
    expect(await screen.findByText(/^Cancelled\. The computer was asked to stop the command/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("leaves nothing from one person's session for the next one on the same tab", async () => {
    const signals: AbortSignal[] = [];
    let finishLate: ((r: Response) => void) | undefined;
    setFetch(((_input: RequestInfo | URL, init?: RequestInit) => {
      signals.push(init!.signal!);
      const body = JSON.parse(String(init!.body)) as { command: string };
      if (body.command === "cat ~/.secret") return Promise.resolve(Response.json({ stdout: "user-a-secret\n", stderr: "", exitCode: 0, timedOut: false }));
      // The second command hangs, so it is still running at sign-out.
      return new Promise<Response>((resolve) => (finishLate = resolve));
    }) as typeof fetch);
    const user = userEvent.setup();
    const first = renderWithProviders(<ExecForm computer={computer} />);
    const box = await screen.findByLabelText("Command");
    await user.type(box, "cat ~/.secret");
    await user.click(screen.getByRole("button", { name: "Run" }));
    expect((await screen.findByLabelText("Standard output")).textContent).toBe("user-a-secret\n");
    await user.clear(box);
    await user.type(box, "sleep 100");
    await user.click(screen.getByRole("button", { name: "Run" }));
    await screen.findByRole("region", { name: "Running command" });
    await user.clear(box);
    await user.type(box, "rm -rf ~/draft-of-user-a");

    // Signing out wipes even the form that is still on screen.
    act(() => endSession("signed-out"));
    expect(signals[1]!.aborted).toBe(true);
    expect(((await screen.findByLabelText("Command")) as HTMLTextAreaElement).value).toBe("");
    expect(screen.queryByText(/user-a-secret|sleep 100/)).toBeNull();
    first.unmount();

    // Someone else signs in on the same tab and opens the same computer.
    act(() => beginSession());
    renderWithProviders(<ExecForm computer={computer} />);
    expect(((await screen.findByLabelText("Command")) as HTMLTextAreaElement).value).toBe("");
    // The aborted request answering late lands nowhere.
    await act(async () => finishLate!(Response.json({ stdout: "late\n", stderr: "", exitCode: 0, timedOut: false })));
    expect(screen.queryByRole("region", { name: "Running command" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Command output" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "This session" })).toBeNull();
    expect(screen.queryByText(/user-a-secret|sleep 100|late|draft-of-user-a/)).toBeNull();
  });

  it("keeps history from one server away from another", async () => {
    fakeApi({ "POST /api/computers/cmp_a/exec": { stdout: "server-one\n", stderr: "", exitCode: 0, timedOut: false } });
    const user = userEvent.setup();
    const first = renderWithProviders(<ExecForm computer={computer} />);
    await user.type(await screen.findByLabelText("Command"), "hostname");
    await user.click(screen.getByRole("button", { name: "Run" }));
    expect((await screen.findByLabelText("Standard output")).textContent).toBe("server-one\n");
    first.unmount();
    try {
      setApiBaseUrl("https://other.example.com");
      renderWithProviders(<ExecForm computer={computer} />);
      expect(((await screen.findByLabelText("Command")) as HTMLTextAreaElement).value).toBe("");
      expect(screen.queryByText("server-one")).toBeNull();
    } finally {
      setApiBaseUrl(null);
    }
  });
});
