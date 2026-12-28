import { screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelOutage } from "@botyard/core";
import { Shell } from "../../app/Shell.tsx";
import { renderApp } from "../../test/app.tsx";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { testAdmin, testMember } from "../../test/viewers.ts";

afterEach(resetFetch);

const outage: ModelOutage = {
  providers: [
    { providerId: "p_ant", name: "Anthropic", reason: "auth", since: Date.UTC(2026, 11, 18, 15) },
    { providerId: "p_oai", name: "OpenAI", reason: "no_credit", since: Date.UTC(2026, 11, 19, 15) },
  ],
};

function open(me: unknown, body: ModelOutage) {
  const server = mockApi({
    "GET /api/auth/me": () => me,
    "GET /api/conversations": () => ({ items: [] }),
    "GET /api/approvals": () => ({ items: [] }),
    "GET /api/models/outage": () => body,
  });
  renderApp("/chats", {}, Shell);
  return server;
}

describe("OutageBanner", () => {
  it("tells an admin which providers fail and links to them", async () => {
    open(testAdmin, outage);
    expect(await screen.findByText(/Anthropic rejected its API key and OpenAI is out of credit\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Check providers" }).getAttribute("href")).toBe("/models/providers");
  });

  it("shows nothing while bots can answer", async () => {
    const server = open(testAdmin, { providers: [] });
    await waitFor(() => expect(server.calls.some((call) => call.path === "/api/models/outage")).toBe(true));
    expect(screen.queryByText(/going unanswered/)).toBeNull();
  });

  it("neither asks nor shows for a member", async () => {
    const server = open(testMember, outage);
    await screen.findByText("Chats page");
    expect(server.calls.some((call) => call.path === "/api/models/outage")).toBe(false);
    expect(screen.queryByText(/going unanswered/)).toBeNull();
  });
});
