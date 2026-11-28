import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Routine, RoutineRun } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders, testAdmin } from "../../test/render.tsx";
import { fakeApi } from "../computers/testApi.ts";
import { RunConversationLink } from "./RunHistory.tsx";
import { RoutineEditor, draftFrom, toInput } from "./RoutineEditor.tsx";

afterEach(() => setFetch((...a) => globalThis.fetch(...a)));

const bots = { items: [{ id: "b_atlas", name: "Atlas", role: "Research", color: "#3867C8", glyph: "circle", computer: { enabled: true } }] };
const describe5 = { valid: true, description: "Every weekday at 09:00", next: [1, 2, 3, 4, 5].map((i) => Date.UTC(2026, 10, 25 + i, 9)) };
const routine: Routine = {
  id: "rtn_1", name: "Morning brief", botId: "b_atlas", prompt: "Summarize.", enabled: true, createdAt: 0, updatedAt: 0, createdBy: testAdmin.id,
  trigger: { type: "schedule", cron: "0 9 * * 1-5", timezone: "UTC" },
};
const recent = Date.now() - 200_000;
const run = (i: number, over: Partial<RoutineRun> = {}): RoutineRun => ({
  id: `run_${i}`, routineId: "rtn_1", botId: "b_atlas", status: "succeeded", trigger: "schedule", dedupeKey: `k${i}`,
  queuedAt: recent, startedAt: recent, finishedAt: recent + 112_000, ...over,
});

describe("routine drafts", () => {
  it("round-trips each trigger type", () => {
    expect(toInput(draftFrom(routine)).trigger).toEqual(routine.trigger);
    expect(toInput({ ...draftFrom(routine), triggerType: "webhook", endpointId: "hook_1" }).trigger).toEqual({ type: "webhook", endpointId: "hook_1" });
    expect(toInput({ ...draftFrom(routine), triggerType: "manual" }).trigger).toEqual({ type: "manual" });
  });
});

describe("RoutineEditor", () => {
  it("keeps a new draft on navigation and lets the author discard it", async () => {
    fakeApi({ "GET /api/bots": bots, "GET /api/webhooks": { items: [] }, "POST /api/routines/describe-cron": describe5 });
    const { router } = renderWithProviders(<RoutineEditor />);
    await userEvent.type(await screen.findByLabelText("Name"), "Daily digest");
    void router.navigate({ to: "/chats" });
    await userEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(screen.getByDisplayValue("Daily digest")).toBeTruthy();
    void router.navigate({ to: "/chats" });
    await userEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats"));
  });

  it("creates a schedule routine once the cron is valid", async () => {
    const api = fakeApi({
      "GET /api/bots": bots,
      "GET /api/webhooks": { items: [] },
      "POST /api/routines/describe-cron": describe5,
      "POST /api/routines": (r: { body: object }) => ({ ...routine, ...r.body, id: "rtn_new" }),
    });
    const user = userEvent.setup();
    const { router } = renderWithProviders(<RoutineEditor />);
    await user.click(await screen.findByRole("button", { name: "Create" }));
    expect(screen.getByText("Give the routine a name.")).toBeTruthy();
    await user.type(screen.getByLabelText("Name"), "Morning brief");
    await user.type(screen.getByLabelText("What the bot should do"), "Summarize.");
    await screen.findByText("Every weekday at 09:00");
    await user.click(screen.getByRole("button", { name: "Create" }));
    const post = await postedRoutine(api.calls);
    await waitFor(() => expect(router.state.location.pathname).toBe("/routines/rtn_new"));
    expect(post).toMatchObject({ name: "Morning brief", botId: "b_atlas", prompt: "Summarize.", enabled: true, trigger: { type: "schedule", cron: "0 9 * * 1-5" } });
    expect((post as { trigger: { timezone: string } }).trigger.timezone).toBeTruthy();
  });

  it("leaves a pristine new routine after the default bot loads", async () => {
    fakeApi({ "GET /api/bots": bots, "GET /api/webhooks": { items: [] }, "POST /api/routines/describe-cron": describe5 });
    const { router } = renderWithProviders(<RoutineEditor />);
    await screen.findByDisplayValue(/Atlas/);
    void router.navigate({ to: "/chats" });
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats"));
  });

  it("requires an endpoint for a webhook trigger", async () => {
    const api = fakeApi({ "GET /api/bots": bots, "GET /api/webhooks": { items: [] }, "POST /api/routines/describe-cron": describe5 });
    const user = userEvent.setup();
    renderWithProviders(<RoutineEditor />);
    await user.type(await screen.findByLabelText("Name"), "Release notes");
    await user.type(screen.getByLabelText("What the bot should do"), "Draft {{payload.release.tag_name}}");
    await user.click(screen.getByRole("radio", { name: "Webhook" }));
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(screen.getByText("Pick a webhook endpoint.")).toBeTruthy();
    expect(api.calls.some((c) => c.method === "POST" && c.path === "/api/routines")).toBe(false);
  });

  it("runs now, lists runs with links and errors, and pages with the cursor", async () => {
    const api = fakeApi({
      "GET /api/bots": bots,
      "GET /api/webhooks": { items: [] },
      "POST /api/routines/describe-cron": describe5,
      "POST /api/routines/rtn_1/run": run(0, { status: "queued" }),
      "GET /api/routines/rtn_1/runs": (r: { query: URLSearchParams }) =>
        r.query.get("cursor") === "c2"
          ? { items: [run(3, { status: "failed", error: "The model timed out.", resultPreview: undefined })] }
          : { items: [run(1, { conversationId: "conv_r1", resultPreview: "Three PRs merged." }), run(2, { trigger: "manual", conversationId: "expired", startedAt: 1, finishedAt: 112_001 })], cursor: "c2" },
    });
    const user = userEvent.setup();
    renderWithProviders(<RoutineEditor routine={routine} />);
    const runs = await screen.findByRole("table", { name: "Runs" });
    expect(await within(runs).findByText("Three PRs merged.")).toBeTruthy();
    // Past 30 days the server may not have swept it yet: keep the link, only warn.
    expect(within(runs).getAllByRole("link", { name: "Open conversation" })).toHaveLength(2);
    expect(within(runs).getByText("May be deleted (kept 30 days)")).toBeTruthy();
    expect(within(runs).queryByText("Conversation deleted after 30 days")).toBeNull();
    expect(within(runs).getAllByText("1m 52s").length).toBe(2);
    await user.click(screen.getByRole("button", { name: "Load older runs" }));
    expect(await within(runs).findByText("The model timed out.")).toBeTruthy();
    expect(api.calls.filter((c) => c.path === "/api/routines/rtn_1/runs").map((c) => c.query.get("cursor"))).toEqual([null, "c2"]);
    expect(screen.queryByRole("button", { name: "Load older runs" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Run now" }));
    expect(await screen.findByText("Run queued.")).toBeTruthy();
  });

  it("deletes only after confirmation", async () => {
    const api = fakeApi({ "GET /api/bots": bots, "GET /api/webhooks": { items: [] }, "POST /api/routines/describe-cron": describe5, "GET /api/routines/rtn_1/runs": { items: [] }, "DELETE /api/routines/rtn_1": { ok: true } });
    const user = userEvent.setup();
    renderWithProviders(<RoutineEditor routine={routine} />);
    await user.click(await screen.findByRole("button", { name: "Delete routine" }));
    expect(api.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(within(screen.getByRole("dialog")).getByText(/Conversations from past runs are kept, under Run conversations/)).toBeTruthy();
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Deleted “Morning brief”.")).toBeTruthy();
  });
});

function postedRoutine(calls: { method: string; path: string; body: unknown }[]) {
  return waitFor(() => {
    const c = calls.find((x) => x.method === "POST" && x.path === "/api/routines");
    if (!c) throw new Error("Not posted yet.");
    return c.body;
  });
}

it("checks the run conversation retention window without starting a one-second clock", async () => {
  const interval = vi.spyOn(globalThis, "setInterval");
  try {
    renderWithProviders(<RunConversationLink conversationId="recent" activityAt={Date.now()} />);
    await screen.findByRole("link", { name: "Open conversation" });
    expect(interval.mock.calls.some(([, delay]) => delay === 1000)).toBe(false);
  } finally {
    interval.mockRestore();
  }
});
