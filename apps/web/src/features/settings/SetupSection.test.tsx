import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import type { SetupReport } from "@botyard/core";
import { renderWithProviders } from "../../test/render.tsx";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { SetupSection } from "./SetupSection.tsx";

afterEach(resetFetch);

const report: SetupReport = {
  checks: [
    { id: "address", title: "Address", status: "ok", message: "Botyard answers." },
    { id: "models", title: "Models", status: "todo", message: "Only the demo model is set up.", fix: "Add a model provider." },
    { id: "sso", title: "Single sign-on", status: "error", message: "Could not reach the identity provider." },
  ],
};

it("lists what is left, worst first, and checks again on request", async () => {
  let current = report;
  mockApi({ "GET /api/settings/setup": () => current });
  renderWithProviders(<SetupSection />);
  const left = await screen.findByRole("list", { name: "Left to do" });
  expect(within(left).getAllByRole("listitem").map((item) => item.querySelector("strong")!.textContent)).toEqual(["Single sign-on", "Models"]);
  expect(within(left).getByRole("link", { name: "Add a model provider" }).getAttribute("href")).toBe("/models/providers");
  expect(screen.getByText("1 done")).toBeTruthy();

  current = { checks: [report.checks[0]!] };
  await userEvent.click(screen.getByRole("button", { name: "Check again" }));
  expect(await screen.findByText("Everything is ready.")).toBeTruthy();
});
