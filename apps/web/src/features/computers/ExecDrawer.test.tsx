import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { Computer } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { ExecForm, ExecOutput } from "./ExecDrawer.tsx";
import { apiError, fakeApi } from "./testApi.ts";

const computer = { id: "cmp_a", botId: "b", name: "atlas-01", state: "ready", leases: [] } as unknown as Computer;
afterEach(() => setFetch((...a) => globalThis.fetch(...a)));

describe("ExecForm", () => {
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
});
