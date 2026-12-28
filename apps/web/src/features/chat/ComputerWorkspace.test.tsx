import { useState } from "react";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { fixtureBots, fixtureComputers } from "../../dev/fixtures.ts";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders, testMember } from "../../test/render.tsx";
import { ComputerWorkspace, type WorkspaceTab } from "./ComputerWorkspace.tsx";

afterEach(resetFetch);

function Workspace({ autoStart = true, running = false, allowed = true }) {
  const [tab, select] = useState<WorkspaceTab>("details");
  const bot = fixtureBots[0]!;
  return (
    <ComputerWorkspace
      bot={{ ...bot, computer: { ...bot.computer, autoStart } }}
      computer={{ ...fixtureComputers()[0]!, state: running ? "ready" : "stopped" }}
      loading={false}
      activity={running ? "browsing" : undefined}
      tab={tab}
      select={select}
      details={<div>Information</div>}
      browser={<div>Live screen</div>}
      allowStart={allowed}
    />
  );
}

it("waits for activation, resumes without cold boot and only retries on request", async () => {
  const user = userEvent.setup();
  const server = mockApi({ "POST /api/bots/b_atlas/computer/start": () => apiError(503, "capacity", "No free slots.") });
  renderWithProviders(<Workspace />);
  (await screen.findByRole("tab", { name: "Details" })).focus();
  await user.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Browser" }));
  expect(server.writes()).toHaveLength(0);
  await user.keyboard("{Enter}");
  expect((await screen.findByRole("alert")).textContent).toContain("No free slots");
  expect(server.writes().map((w) => w.body)).toEqual([{}]);
  await user.click(screen.getByRole("tab", { name: "Terminal" }));
  expect(server.writes()).toHaveLength(1);
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(server.writes()).toHaveLength(2));
});

it("respects manual start and keeps command and file tools away from members", async () => {
  const user = userEvent.setup();
  const server = mockApi({});
  renderWithProviders(<Workspace autoStart={false} />, undefined, { viewer: testMember });
  await user.click(await screen.findByRole("tab", { name: "Browser" }));
  expect(screen.getByRole("button", { name: "Resume computer" })).toBeTruthy();
  expect(screen.getAllByRole("tab")).toHaveLength(2);
  expect(server.writes()).toHaveLength(0);
});

it("shows real activity and opens a running browser without starting another computer", async () => {
  const user = userEvent.setup();
  const server = mockApi({});
  renderWithProviders(<Workspace running />);
  expect(await screen.findByText("Atlas is browsing")).toBeTruthy();
  await user.click(screen.getByRole("tab", { name: "Browser" }));
  expect(screen.getByText("Live screen")).toBeTruthy();
  expect(server.writes()).toHaveLength(0);
});

it("does not let a read-only viewer start or execute commands", async () => {
  const user = userEvent.setup();
  const server = mockApi({});
  renderWithProviders(<Workspace allowed={false} />);
  await user.click(await screen.findByRole("tab", { name: "Browser" }));
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getAllByRole("tab")).toHaveLength(2);
  expect(server.writes()).toHaveLength(0);
});
