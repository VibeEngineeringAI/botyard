import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Routine, RoutineRun } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { renderWithProviders, testAdmin } from "../../test/render.tsx";
import { fakeApi } from "../computers/testApi.ts";
import { RunConversationLink } from "./RunHistory.tsx";
import { RoutineEditor, draftFrom, editField, editsAfterSave, patchFrom, toInput } from "./RoutineEditor.tsx";
import { useRoutineDetail } from "./model.ts";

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

  it("patches only what changed, and resends the schedule only when it changed", () => {
    const base = draftFrom(routine);
    expect(patchFrom(base, base)).toEqual({});
    expect(patchFrom(base, { ...base, name: " Renamed " })).toEqual({ name: "Renamed" });
    expect(patchFrom(base, { ...base, cron: " 0 9 * * 1-5 " })).toEqual({});
    expect(patchFrom(base, { ...base, timezone: "Europe/Berlin", enabled: false })).toEqual({
      trigger: { type: "schedule", cron: "0 9 * * 1-5", timezone: "Europe/Berlin" }, enabled: false,
    });
  });

  it("keeps the trigger as one edit and keeps edits made while a save was in flight", () => {
    const shown = draftFrom(routine);
    const edits = editField({ name: "Mine" }, shown, "cron", "0 8 * * *");
    expect(edits).toEqual({ name: "Mine", triggerType: "schedule", cron: "0 8 * * *", timezone: "UTC", endpointId: "" });
    // Someone else made it Manual and moved its timezone: this form's schedule wins as a whole.
    const theirs = draftFrom({ ...routine, prompt: "Theirs.", trigger: { type: "manual" } });
    expect(patchFrom(theirs, { ...theirs, ...edits })).toEqual({ name: "Mine", trigger: { type: "schedule", cron: "0 8 * * *", timezone: "UTC" } });
    const sent = { ...shown, ...edits };
    expect(editsAfterSave(edits, sent)).toEqual({});
    expect(editsAfterSave({ ...edits, enabled: true }, { ...sent, enabled: false })).toEqual({ enabled: true });
    expect(editsAfterSave({ ...edits, timezone: "Asia/Tokyo" }, sent)).toEqual({ triggerType: "schedule", cron: "0 8 * * *", timezone: "Asia/Tokyo", endpointId: "" });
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

describe("two people editing one routine", () => {
  /** A fake server that applies each PATCH to the stored routine, as the real one does. */
  function routineServer() {
    let stored: Routine = { ...routine, nextRunAt: Date.UTC(2026, 10, 26, 9) };
    const api = fakeApi({
      "GET /api/bots": bots,
      "GET /api/webhooks": { items: [] },
      "POST /api/routines/describe-cron": describe5,
      "GET /api/routines/rtn_1/runs": { items: [] },
      "GET /api/routines/rtn_1": () => stored,
      // Every save lands in the same millisecond: updatedAt cannot tell versions apart.
      "PATCH /api/routines/rtn_1": (r: { body: Partial<Routine> }) => (stored = { ...stored, ...r.body }),
    });
    return {
      api,
      stored: () => stored,
      /** Another person's or process's save. */
      edit: (change: Partial<Routine>) => void (stored = { ...stored, ...change }),
      patches: () => api.calls.filter((c) => c.method === "PATCH").map((c) => c.body),
    };
  }

  /**
   * Holds back the answers to the next requests `matches` picks. The server
   * handles each request when it is sent; only its answer arrives late, on `release(i)`.
   */
  function deferAnswers(fake: { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> }) {
    const held: { method: string; release: () => void }[] = [];
    let matches: (method: string) => boolean = () => false;
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const answer = await fake.fetch(input, init);
      if (!String(input).endsWith("/api/routines/rtn_1") || !matches(method)) return answer;
      matches = () => false;
      await new Promise<void>((resolve) => held.push({ method, release: resolve }));
      return answer;
    }) as typeof fetch);
    return {
      held,
      /** Holds the next request with this method to this routine. */
      holdNext: (method: string) => void (matches = (m) => m === method),
      release: (i: number) => act(() => held[i]!.release()),
    };
  }

  // Like the detail page: the editor shows the cached routine, which a `routine.changed` event re-reads.
  function Detail() {
    const query = useRoutineDetail("rtn_1");
    return query.data ? <RoutineEditor routine={query.data} /> : null;
  }
  const detail = qk.routines.detail("rtn_1");
  const enabledSwitch = () => screen.getByRole("switch", { name: "Enabled" });
  const saveButton = () => screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
  async function loaded() {
    const name = await screen.findByLabelText("Name");
    await screen.findByText("Every weekday at 09:00");
    return name;
  }

  it("keeps both people's changes when they save different fields from stale forms", async () => {
    const server = routineServer();
    const user = userEvent.setup();
    // Both forms opened the same version; neither sees the other's save before saving.
    renderWithProviders(
      <>
        <RoutineEditor routine={routine} />
        <RoutineEditor routine={routine} />
      </>,
    );
    const [nameA] = await screen.findAllByLabelText("Name");
    const [, promptB] = screen.getAllByLabelText("What the bot should do");
    await user.clear(nameA!);
    await user.type(nameA!, "Evening brief");
    await user.clear(promptB!);
    await user.type(promptB!, "List open PRs.");
    await screen.findAllByText("Every weekday at 09:00");
    const [saveA, saveB] = screen.getAllByRole("button", { name: "Save" });
    await user.click(saveA!);
    await waitFor(() => expect(server.patches()).toHaveLength(1));
    await user.click(saveB!);
    await waitFor(() => expect(server.patches()).toHaveLength(2));
    expect(server.patches()).toEqual([{ name: "Evening brief" }, { prompt: "List open PRs." }]);
    expect(server.stored()).toMatchObject({ name: "Evening brief", prompt: "List open PRs.", enabled: true, trigger: routine.trigger, nextRunAt: Date.UTC(2026, 10, 26, 9) });
  });

  it("takes someone else's save into an open form without losing its own edits", async () => {
    const server = routineServer();
    const user = userEvent.setup();
    const { client } = renderWithProviders(<Detail />);
    const name = await loaded();
    await user.clear(name);
    await user.type(name, "Evening brief");
    server.edit({ prompt: "Theirs.", enabled: false });
    await act(() => client.invalidateQueries({ queryKey: detail }));
    expect(await screen.findByDisplayValue("Theirs.")).toBeTruthy();
    expect(screen.getByDisplayValue("Evening brief")).toBeTruthy();
    expect(enabledSwitch().getAttribute("aria-checked")).toBe("false");
    await user.click(saveButton());
    await waitFor(() => expect(server.patches()).toEqual([{ name: "Evening brief" }]));
  });

  it("sends the whole schedule when only its cron changed", async () => {
    const server = routineServer();
    const user = userEvent.setup();
    renderWithProviders(<Detail />);
    await loaded();
    const cron = screen.getByLabelText("Cron");
    await user.clear(cron);
    await user.type(cron, "0 8 * * *");
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    await screen.findByText("Every weekday at 09:00");
    await user.click(saveButton());
    await waitFor(() => expect(server.patches()).toEqual([{ trigger: { type: "schedule", cron: "0 8 * * *", timezone: "UTC" } }]));
  });

  it("keeps an edit made while a save is in flight, even one that undoes the saved value", async () => {
    const server = routineServer();
    const answers = deferAnswers(server.api);
    const user = userEvent.setup();
    const { client } = renderWithProviders(<Detail />);
    await loaded();
    await user.click(enabledSwitch());
    answers.holdNext("PATCH");
    await user.click(saveButton());
    await waitFor(() => expect(answers.held).toHaveLength(1));
    await user.click(enabledSwitch());
    await answers.release(0);
    await waitFor(() => expect(client.getQueryData<Routine>(detail)).toMatchObject({ enabled: false }));
    expect(enabledSwitch().getAttribute("aria-checked")).toBe("true");
    expect(saveButton().disabled).toBe(false);
  });

  it("does not let a read started before a save put the old routine back after the save", async () => {
    const server = routineServer();
    const answers = deferAnswers(server.api);
    const user = userEvent.setup();
    const { client } = renderWithProviders(<Detail />);
    await loaded();
    // A `routine.changed` event re-reads the routine; the server answers before the save, the answer arrives after it.
    answers.holdNext("GET");
    void client.invalidateQueries({ queryKey: detail });
    await waitFor(() => expect(answers.held).toHaveLength(1));
    const prompt = screen.getByLabelText("What the bot should do");
    await user.clear(prompt);
    await user.type(prompt, "List open PRs.");
    await user.click(saveButton());
    await waitFor(() => expect(client.getQueryData<Routine>(detail)).toMatchObject({ prompt: "List open PRs." }));
    await answers.release(0);
    await waitFor(() => expect(server.api.calls.filter((c) => c.method === "GET" && c.path === "/api/routines/rtn_1").length).toBeGreaterThanOrEqual(3));
    await waitFor(() => expect(client.getQueryData<Routine>(detail)).toMatchObject({ prompt: "List open PRs." }));
    expect(screen.getByDisplayValue("List open PRs.")).toBeTruthy();
    expect(saveButton().disabled).toBe(true);
  });

  it("does not let a late save answer replace a newer read from the same millisecond", async () => {
    const server = routineServer();
    const answers = deferAnswers(server.api);
    const user = userEvent.setup();
    const { client } = renderWithProviders(<Detail />);
    const name = await loaded();
    await user.clear(name);
    await user.type(name, "Evening brief");
    answers.holdNext("PATCH");
    await user.click(saveButton());
    await waitFor(() => expect(answers.held).toHaveLength(1));
    // After this save reached the server, someone renamed it again; this tab read that first.
    server.edit({ name: "Night brief" });
    await act(() => client.invalidateQueries({ queryKey: detail }));
    await waitFor(() => expect(client.getQueryData<Routine>(detail)).toMatchObject({ name: "Night brief" }));
    await answers.release(0);
    await waitFor(() => expect(saveButton().disabled).toBe(true));
    expect(client.getQueryData<Routine>(detail)).toMatchObject({ name: "Night brief", updatedAt: routine.updatedAt });
    expect(await screen.findByDisplayValue("Night brief")).toBeTruthy();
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
