import { act, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import userEvent from "@testing-library/user-event";
import { useRouterState } from "@tanstack/react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Routine, RoutineRun } from "@botyard/core";
import { api as client, setFetch } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { renderWithProviders, testAdmin } from "../../test/render.tsx";
import { fakeApi } from "../computers/testApi.ts";
import { RunConversationLink } from "./RunHistory.tsx";
import { RoutineEditor, draftFrom, editField, editsAfterSave, patchFrom, toInput, validateDraft } from "./RoutineEditor.tsx";
import { unconfirmedRuns, useRoutineDetail } from "./model.ts";

afterEach(() => {
  setFetch((...a) => globalThis.fetch(...a));
  unconfirmedRuns.clear();
});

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

/** The new-routine form at /routines/new, and a routine's editor at /routines/<id>, as the app routes them. */
function Harness() {
  const path = useRouterState({ select: (state) => state.location.pathname });
  if (path === "/routines/new") return <RoutineEditor />;
  return <SavedRoutine id={path.split("/")[2]!} />;
}
function SavedRoutine({ id }: { id: string }) {
  const query = useRoutineDetail(id);
  return query.data ? <RoutineEditor key={query.data.id} routine={query.data} /> : null;
}

describe("routine drafts", () => {
  it("round-trips each trigger type", () => {
    expect(toInput(draftFrom(routine)).trigger).toEqual(routine.trigger);
    expect(toInput({ ...draftFrom(routine), triggerType: "webhook", webhookMode: "existing", endpointId: "hook_1" }).trigger).toEqual({ type: "webhook", endpointId: "hook_1" });
    // Switched to a webhook, a routine gets its own Standard Webhooks endpoint unless another scheme is picked.
    expect(toInput({ ...draftFrom(routine), triggerType: "webhook" }).trigger).toEqual({ type: "webhook" });
    expect(toInput({ ...draftFrom(routine), triggerType: "webhook", webhookScheme: "github" }).trigger).toEqual({ type: "webhook", webhook: { signature: { scheme: "github" } } });
    const hooked = draftFrom({ ...routine, trigger: { type: "webhook", endpointId: "hook_9" } });
    expect(hooked).toMatchObject({ webhookMode: "existing", endpointId: "hook_9" });
    expect(toInput(hooked).trigger).toEqual({ type: "webhook", endpointId: "hook_9" });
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
    expect(edits).toEqual({
      name: "Mine", triggerType: "schedule", cron: "0 8 * * *", timezone: "UTC", endpointId: "", webhookMode: "auto", webhookScheme: "standard-webhooks",
    });
    // Someone else made it Manual and moved its timezone: this form's schedule wins as a whole.
    const theirs = draftFrom({ ...routine, prompt: "Theirs.", trigger: { type: "manual" } });
    expect(patchFrom(theirs, { ...theirs, ...edits })).toEqual({ name: "Mine", trigger: { type: "schedule", cron: "0 8 * * *", timezone: "UTC" } });
    const sent = { ...shown, ...edits };
    expect(editsAfterSave(edits, sent)).toEqual({});
    expect(editsAfterSave({ ...edits, enabled: true }, { ...sent, enabled: false })).toEqual({ enabled: true });
    expect(editsAfterSave({ ...edits, timezone: "Asia/Tokyo" }, sent)).toEqual({
      triggerType: "schedule", cron: "0 8 * * *", timezone: "Asia/Tokyo", endpointId: "", webhookMode: "auto", webhookScheme: "standard-webhooks",
    });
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

  it("requires an endpoint when attaching an existing one", async () => {
    const api = fakeApi({ "GET /api/bots": bots, "GET /api/webhooks": { items: [] }, "POST /api/routines/describe-cron": describe5 });
    const user = userEvent.setup();
    renderWithProviders(<RoutineEditor />);
    await user.type(await screen.findByLabelText("Name"), "Release notes");
    await user.type(screen.getByLabelText("What the bot should do"), "Draft {{payload.release.tag_name}}");
    await user.click(screen.getByRole("radio", { name: "Webhook" }));
    await user.click(screen.getByRole("radio", { name: /Attach an existing endpoint/ }));
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(screen.getByText("Pick a webhook endpoint.")).toBeTruthy();
    expect(api.calls.some((c) => c.method === "POST" && c.path === "/api/routines")).toBe(false);
  });

  it("creates a webhook trigger in one step and shows its URL and one-time secret inline", async () => {
    const endpoint = {
      id: "hook_new", name: "Release notes", url: "http://localhost:8802/hooks/hook_new", hasSecret: true, enabled: true, maxAttempts: 5,
      signature: { scheme: "standard-webhooks" as const, toleranceSeconds: 300 },
      idempotency: { source: "header" as const, header: "webhook-id", ttlSeconds: 86_400 },
      target: { type: "routine" as const, routineId: "rtn_new" }, createdBy: testAdmin.id, createdAt: 0, updatedAt: 0,
    };
    const created: Routine = { ...routine, id: "rtn_new", name: "Release notes", trigger: { type: "webhook", endpointId: "hook_new" } };
    const secret = "whsec_" + btoa("k".repeat(32));
    const api = fakeApi({
      "GET /api/bots": bots,
      "GET /api/webhooks": { items: [] },
      "POST /api/routines/describe-cron": describe5,
      "POST /api/routines": () => ({ ...created, webhook: { ...endpoint, secret, secretShown: true } }),
      "GET /api/routines/rtn_new": created,
      "GET /api/routines/rtn_new/runs": { items: [] },
      "GET /api/webhooks/hook_new": endpoint,
      "GET /api/webhooks/hook_new/deliveries": { items: [] },
    });
    const user = userEvent.setup();
    const { router } = renderWithProviders(<Harness />, undefined, { path: "/routines/new" });
    await user.type(await screen.findByLabelText("Name"), "Release notes");
    await user.type(screen.getByLabelText("What the bot should do"), "Draft {{payload.release.tag_name}}");
    await user.click(screen.getByRole("radio", { name: "Webhook" }));
    // Made automatically, with Standard Webhooks, unless customized. No "point the endpoint at it later" step.
    expect((screen.getByRole("radio", { name: /Create a webhook trigger automatically/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByText(/After you create the routine/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(await postedRoutine(api.calls)).toMatchObject({ trigger: { type: "webhook" } });
    await waitFor(() => expect(router.state.location.pathname).toBe("/routines/rtn_new"));
    const card = await screen.findByRole("region", { name: "Webhook trigger" });
    expect((within(card).getByLabelText("Webhook URL") as HTMLInputElement).value).toBe(endpoint.url);
    const once = within(card).getByRole("region", { name: "New signing secret" });
    expect((within(once).getByLabelText("Signing secret") as HTMLInputElement).value).toBe(secret);
    expect(within(card).getByRole("link", { name: /Endpoint settings/ }).getAttribute("href")).toBe("/webhooks/hook_new");
    await user.click(within(card).getByRole("button", { name: /Send a test event/ }));
    await user.click(within(card).getByRole("button", { name: "Python" }));
    expect(within(card).getByLabelText("Example Python script").textContent).toContain(`secret = "${secret}"`);
  });

  it("gives an existing routine its own endpoint when switched to a webhook trigger, and keeps it on later saves", async () => {
    const manual: Routine = { ...routine, trigger: { type: "manual" } };
    const hooked: Routine = { ...manual, updatedAt: 1, trigger: { type: "webhook", endpointId: "hook_9" } };
    const endpoint = {
      id: "hook_9", name: "Morning brief", url: "http://localhost:8802/hooks/hook_9", hasSecret: true, enabled: true, maxAttempts: 5,
      signature: { scheme: "standard-webhooks" as const, toleranceSeconds: 300 },
      idempotency: { source: "header" as const, header: "webhook-id", ttlSeconds: 86_400 },
      target: { type: "routine" as const, routineId: "rtn_1" }, createdBy: testAdmin.id, createdAt: 0, updatedAt: 0,
    };
    let current = manual;
    const secret = "whsec_" + btoa("s".repeat(32));
    const api = fakeApi({
      "GET /api/bots": bots,
      "GET /api/webhooks": { items: [] },
      "GET /api/routines/rtn_1": () => current,
      "GET /api/routines/rtn_1/runs": { items: [] },
      "PATCH /api/routines/rtn_1": (r: { body: { trigger?: { type: string }; name?: string } }) => {
        const first = current.trigger.type !== "webhook";
        current = { ...hooked, name: r.body.name ?? current.name, updatedAt: current.updatedAt + 1 };
        return first ? { ...current, webhook: { ...endpoint, secret, secretShown: true } } : current;
      },
      "GET /api/webhooks/hook_9": endpoint,
      "GET /api/webhooks/hook_9/deliveries": { items: [] },
    });
    const user = userEvent.setup();
    const { client: queries } = renderWithProviders(<Harness />, undefined, { path: "/routines/rtn_1" });
    await user.click(await screen.findByRole("radio", { name: "Webhook" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    const card = await screen.findByRole("region", { name: "Webhook trigger" });
    expect((within(card).getByLabelText("Signing secret") as HTMLInputElement).value).toBe(secret);
    expect(api.calls.find((c) => c.method === "PATCH")!.body).toEqual({ trigger: { type: "webhook" } });
    // The secret is not kept in the routine's cache.
    expect(JSON.stringify(queries.getQueryData(qk.routines.detail("rtn_1")))).not.toContain(secret);
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Renamed");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.calls.filter((c) => c.method === "PATCH")).toHaveLength(2));
    expect(api.calls.filter((c) => c.method === "PATCH")[1]!.body).toEqual({ name: "Renamed" });
  });

  it("customizes the signing scheme of an automatic webhook trigger and starts from ?botId", async () => {
    const api = fakeApi({
      "GET /api/bots": { items: [...bots.items, { ...bots.items[0], id: "b_juno", name: "Juno" }] },
      "GET /api/webhooks": { items: [] },
      "POST /api/routines/describe-cron": describe5,
      "POST /api/routines": (r: { body: object }) => ({ ...routine, ...r.body, id: "rtn_gh", trigger: { type: "webhook", endpointId: "hook_gh" } }),
    });
    const user = userEvent.setup();
    renderWithProviders(<RoutineEditor defaultBotId="b_juno" defaultTrigger="webhook" />);
    expect(await screen.findByDisplayValue(/Juno/)).toBeTruthy();
    await user.type(screen.getByLabelText("Name"), "On push");
    await user.type(screen.getByLabelText("What the bot should do"), "Review.");
    await user.click(screen.getByRole("button", { name: "Customize signing" }));
    await user.selectOptions(screen.getByLabelText("How senders sign requests"), "github");
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(await postedRoutine(api.calls)).toMatchObject({ botId: "b_juno", trigger: { type: "webhook", webhook: { signature: { scheme: "github" } } } });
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

  it("runs only the saved routine: Run now waits while the form has unsaved or saving changes", async () => {
    const twoBots = { items: [...bots.items, { ...bots.items[0]!, id: "b_juno", name: "Juno" }] };
    let finishSave!: () => void;
    const api = fakeApi({
      "GET /api/bots": twoBots,
      "GET /api/webhooks": { items: [] },
      "POST /api/routines/describe-cron": describe5,
      "GET /api/routines/rtn_1/runs": { items: [] },
      "PATCH /api/routines/rtn_1": (r: { body: object }) => ({ ...routine, ...r.body, updatedAt: 1 }),
      "POST /api/routines/rtn_1/run": run(0, { status: "queued", trigger: "manual" }),
    });
    // Hold the save's answer until the test releases it.
    const saved = new Promise<void>((resolve) => { finishSave = resolve; });
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await api.fetch(input, init);
      if (init?.method === "PATCH") await saved;
      return res;
    }) as typeof fetch);
    const user = userEvent.setup();
    renderWithProviders(<RoutineEditor routine={routine} />);
    const runNow = () => screen.getByRole("button", { name: "Run now" }) as HTMLButtonElement;
    // Clean form: Run now runs the saved routine, nothing to explain.
    await screen.findByText("Runs as Atlas");
    const save = screen.getByRole("button", { name: "Save", description: "No changes" });
    expect(save).toHaveProperty("disabled", true);
    expect(screen.getByText("Runs as Atlas").parentElement?.contains(screen.getByText("No changes"))).toBe(true);
    await waitFor(() => expect(runNow().disabled).toBe(false));
    expect(screen.queryByText(/Save changes to run this version/)).toBeNull();

    await user.selectOptions(screen.getByLabelText("Bot"), "b_juno");
    expect(screen.getByText("Runs as Juno")).toBeTruthy();
    expect(screen.queryByText("No changes")).toBeNull();
    expect(save.hasAttribute("aria-describedby")).toBe(false);
    expect(runNow().disabled).toBe(true);
    expect(runNow().getAttribute("aria-describedby")).toBe(screen.getByText(/Save changes to run this version/).id);

    await user.click(screen.getByRole("button", { name: "Save" }));
    // Saving but not saved yet: the server still has Atlas.
    await waitFor(() => expect(api.calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(runNow().disabled).toBe(true);
    // Switching back to the saved bot while the save is on its way does not run the version being replaced.
    await user.selectOptions(screen.getByLabelText("Bot"), "b_atlas");
    expect(runNow().disabled).toBe(true);
    expect(runNow().getAttribute("aria-describedby")).toBe(screen.getByText(/Run now runs this version once it is saved/).id);
    await user.selectOptions(screen.getByLabelText("Bot"), "b_juno");
    finishSave();
    expect(await screen.findByText("Routine saved.")).toBeTruthy();
    await waitFor(() => expect(runNow().disabled).toBe(false));
    expect(screen.queryByText(/Save changes to run this version/)).toBeNull();
    await user.click(runNow());
    expect(await screen.findByText("Run queued.")).toBeTruthy();
    const calls = api.calls.filter((c) => c.method !== "GET" && c.path !== "/api/routines/describe-cron").map((c) => `${c.method} ${c.path}`);
    expect(calls).toEqual(["PATCH /api/routines/rtn_1", "POST /api/routines/rtn_1/run"]);
    expect(api.calls.find((c) => c.method === "PATCH")!.body).toMatchObject({ botId: "b_juno" });
  });

  it("keeps Run now available when only fields that do not change the run differ", async () => {
    fakeApi({
      "GET /api/bots": bots,
      "GET /api/webhooks": { items: [] },
      "POST /api/routines/describe-cron": describe5,
      "GET /api/routines/rtn_1/runs": { items: [] },
    });
    const user = userEvent.setup();
    renderWithProviders(<RoutineEditor routine={{ ...routine, trigger: { type: "manual" } }} />);
    const runNow = () => screen.getByRole("button", { name: "Run now" }) as HTMLButtonElement;
    await waitFor(() => expect(runNow().disabled).toBe(false));
    // Visiting another trigger type edits its hidden fields; back on Manual the run is the saved one.
    await user.click(screen.getByRole("radio", { name: "Schedule" }));
    expect(runNow().disabled).toBe(true);
    await user.clear(screen.getByLabelText("Cron"));
    await user.type(screen.getByLabelText("Cron"), "0 * * * *");
    await user.click(screen.getByRole("radio", { name: "Manual" }));
    expect(runNow().disabled).toBe(false);
  });

  it("retries one press of Run now with one idempotency key and uses a new key for the next press", async () => {
    // "cut": the server accepted the press (202) but the body was cut off on the way.
    const outcomes: Array<"network" | "cut" | "ok"> = ["network", "cut", "network", "ok", "ok"];
    const api = fakeApi({
      "GET /api/bots": bots,
      "GET /api/webhooks": { items: [] },
      "POST /api/routines/describe-cron": describe5,
      "GET /api/routines/rtn_1/runs": { items: [] },
      "POST /api/routines/rtn_1/run": () => {
        const outcome = outcomes.shift();
        if (outcome === "network") throw new TypeError("Failed to fetch");
        if (outcome === "cut") return new Response('{"id":"run_', { status: 202 });
        return run(0, { status: "queued" });
      },
    });
    const user = userEvent.setup();
    renderWithProviders(<RoutineEditor routine={routine} />);
    const keys = () => api.calls.filter((c) => c.path === "/api/routines/rtn_1/run").map((c) => (c.body as { idempotencyKey: string }).idempotencyKey);
    // First press: the request never gets an answer; it is retried automatically, then reported.
    await user.click(await screen.findByRole("button", { name: "Run now" }));
    expect(await screen.findByText(/Could not reach the Botyard server/, undefined, { timeout: 5000 })).toBeTruthy();
    expect(keys()).toHaveLength(3);
    // Pressing again retries that press: the server would answer with the run it may already have queued.
    await user.click(screen.getByRole("button", { name: "Run now" }));
    expect(await screen.findByText("Run queued.")).toBeTruthy();
    // A press after an answered press is a second run.
    await waitFor(() => expect((screen.getByRole("button", { name: "Run now" }) as HTMLButtonElement).disabled).toBe(false));
    await user.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(keys()).toHaveLength(5));
    const [first, ...rest] = keys();
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(rest.slice(0, 3)).toEqual([first, first, first]);
    expect(rest[3]).toMatch(/^[0-9a-f]{32}$/);
    expect(rest[3]).not.toBe(first);
    // Only headers the server's CORS preflight allows, so the desktop and mobile apps can send it.
    for (const call of api.calls.filter((c) => c.path === "/api/routines/rtn_1/run")) {
      expect(Object.keys(call.headers).map((h) => h.toLowerCase()).filter((h) => !["accept", "authorization", "content-type"].includes(h))).toEqual([]);
    }
  }, 10_000);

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

/** Like RoutineDetailPage: the editor shows the detail query, so refreshes and saves reach it. */
function LiveEditor({ id }: { id: string }) {
  const query = useRoutineDetail(id);
  return query.data ? <RoutineEditor key={query.data.id} routine={query.data} /> : null;
}

/**
 * A fake server with the run semantics of POST /api/routines/:id/run: a repeated
 * key returns its run, a new run of a routine that changed since the version the
 * editor sent is 409 `routine_changed`. `loseReplies` drops the answers of runs
 * the server did queue.
 */
function fakeServer() {
  let stored: Routine = { ...routine, trigger: { type: "manual" }, updatedAt: 1 };
  const runs = new Map<string, RoutineRun & { prompt: string }>();
  const state = { loseReplies: 0 };
  const api = fakeApi({
    "GET /api/bots": bots,
    "GET /api/webhooks": { items: [] },
    "POST /api/routines/describe-cron": describe5,
    "GET /api/routines/rtn_1": () => stored,
    "GET /api/routines/rtn_1/runs": () => ({ items: [...runs.values()] }),
    "PATCH /api/routines/rtn_1": (r: { body: Partial<Routine> }) => (stored = { ...stored, ...r.body, updatedAt: stored.updatedAt + 1 }),
    "POST /api/routines/rtn_1/run": (r: { body: { idempotencyKey: string; routineUpdatedAt: number } }) => {
      let queued = runs.get(r.body.idempotencyKey);
      if (!queued) {
        if (r.body.routineUpdatedAt !== stored.updatedAt) {
          return Response.json({ error: { code: "routine_changed", message: "The routine changed after this page loaded it, so the run was not started." } }, { status: 409 });
        }
        queued = { ...run(runs.size + 10, { status: "queued", trigger: "manual" }), prompt: stored.prompt };
        runs.set(r.body.idempotencyKey, queued);
      }
      if (state.loseReplies > 0) {
        state.loseReplies--;
        throw new TypeError("Failed to fetch");
      }
      return queued;
    },
  });
  return { api, state, runs, stored: () => stored };
}

describe("Run now with two editors and lost replies", () => {
  it("keeps an unconfirmed press recoverable and runs the current version after another editor changed it", async () => {
    const server = fakeServer();
    const user = userEvent.setup();
    const a = renderWithProviders(<LiveEditor id="rtn_1" />);
    const b = renderWithProviders(<LiveEditor id="rtn_1" />);
    const inA = within(a.container);
    const inB = within(b.container);
    await inA.findByDisplayValue("Summarize.");
    await inB.findByDisplayValue("Summarize.");

    // A presses Run now. The server queues it, but every answer (and the automatic retries' answers) is lost.
    server.state.loseReplies = 3;
    await user.click(inA.getByRole("button", { name: "Run now" }));
    expect(await screen.findByText(/Could not reach the Botyard server/, undefined, { timeout: 5000 })).toBeTruthy();
    expect(await inA.findByText(/last Run now could not be confirmed/)).toBeTruthy();
    expect(server.runs.size).toBe(1);

    // B changes the prompt; A then gets the refresh (as a routine.changed event would trigger).
    await user.clear(inB.getByLabelText("What the bot should do"));
    await user.type(inB.getByLabelText("What the bot should do"), "Summarize in French.");
    await user.click(inB.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(server.stored().prompt).toBe("Summarize in French."));
    await a.client.invalidateQueries({ queryKey: qk.routines.detail("rtn_1") });
    expect(await inA.findByDisplayValue("Summarize in French.")).toBeTruthy();

    // The earlier press is no longer what Run now repeats; it is listed on its own.
    expect(inA.queryByText(/last Run now could not be confirmed/)).toBeNull();
    expect(inA.getByText(/could not be confirmed, and the routine has changed since/)).toBeTruthy();
    // Run now runs what A shows: a second run, of the new prompt.
    await user.click(inA.getByRole("button", { name: "Run now" }));
    expect(await screen.findByText("Run queued.")).toBeTruthy();
    expect([...server.runs.values()].map((r) => r.prompt)).toEqual(["Summarize.", "Summarize in French."]);
    // Checking the earlier press finds the run it queued, without starting another.
    await user.click(inA.getByRole("button", { name: "Check earlier run" }));
    expect(await screen.findByText(/went through/)).toBeTruthy();
    expect(server.runs.size).toBe(2);
    await waitFor(() => expect(inA.queryByText(/could not be confirmed/)).toBeNull());
  }, 15_000);

  it("reports an unconfirmed press that never arrived as not queued once the routine changed", async () => {
    const server = fakeServer();
    const user = userEvent.setup();
    const a = renderWithProviders(<LiveEditor id="rtn_1" />);
    const inA = within(a.container);
    await inA.findByDisplayValue("Summarize.");
    // The request never reaches the server.
    server.api.fetch.mockImplementationOnce(async () => { throw new TypeError("Failed to fetch"); });
    server.api.fetch.mockImplementationOnce(async () => { throw new TypeError("Failed to fetch"); });
    server.api.fetch.mockImplementationOnce(async () => { throw new TypeError("Failed to fetch"); });
    await user.click(inA.getByRole("button", { name: "Run now" }));
    expect(await screen.findByText(/Could not reach the Botyard server/, undefined, { timeout: 5000 })).toBeTruthy();
    // Another editor changes the routine and A is refreshed.
    await client.routines.update("rtn_1", { prompt: "Summarize in French." });
    await a.client.invalidateQueries({ queryKey: qk.routines.detail("rtn_1") });
    expect(await inA.findByDisplayValue("Summarize in French.")).toBeTruthy();
    await user.click(inA.getByRole("button", { name: "Check earlier run" }));
    expect(await screen.findByText(/was not queued, and the routine has changed since/)).toBeTruthy();
    expect(server.runs.size).toBe(0);
    await waitFor(() => expect(inA.queryByText(/could not be confirmed/)).toBeNull());
  }, 15_000);

  it("does not run an older version from an editor that missed the refresh, and loads the current one", async () => {
    const server = fakeServer();
    const user = userEvent.setup();
    const a = renderWithProviders(<LiveEditor id="rtn_1" />);
    const inA = within(a.container);
    await inA.findByDisplayValue("Summarize.");
    // Another editor saves; A's refresh never comes (lost event, failed refetch): A is clean and stale.
    await client.routines.update("rtn_1", { prompt: "Summarize in French." });
    expect(inA.getByDisplayValue("Summarize.")).toBeTruthy();
    await user.click(inA.getByRole("button", { name: "Run now" }));
    expect(await screen.findByText(/changed after this page loaded it/)).toBeTruthy();
    expect(server.runs.size).toBe(0);
    // The refusal loads the current version, and Run now then runs it.
    expect(await inA.findByDisplayValue("Summarize in French.")).toBeTruthy();
    await user.click(inA.getByRole("button", { name: "Run now" }));
    expect(await screen.findByText("Run queued.")).toBeTruthy();
    expect([...server.runs.values()].map((r) => r.prompt)).toEqual(["Summarize in French."]);
  });

  it("uses a new idempotency key for the first Run now after the editor saves a change", async () => {
    const server = fakeServer();
    const user = userEvent.setup();
    const a = renderWithProviders(<LiveEditor id="rtn_1" />);
    const inA = within(a.container);
    await inA.findByDisplayValue("Summarize.");
    server.state.loseReplies = 3;
    await user.click(inA.getByRole("button", { name: "Run now" }));
    expect(await screen.findByText(/Could not reach the Botyard server/, undefined, { timeout: 5000 })).toBeTruthy();
    await user.type(inA.getByLabelText("What the bot should do"), " Briefly.");
    await user.click(inA.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Routine saved.")).toBeTruthy();
    await user.click(inA.getByRole("button", { name: "Run now" }));
    expect(await screen.findByText("Run queued.")).toBeTruthy();
    expect([...server.runs.values()].map((r) => r.prompt)).toEqual(["Summarize.", "Summarize. Briefly."]);
  }, 15_000);

  it("still retries an unconfirmed press after the editor was unmounted (error screen, navigation)", async () => {
    const server = fakeServer();
    const user = userEvent.setup();
    const first = renderWithProviders(<LiveEditor id="rtn_1" />);
    await within(first.container).findByDisplayValue("Summarize.");
    server.state.loseReplies = 3;
    await user.click(within(first.container).getByRole("button", { name: "Run now" }));
    expect(await screen.findByText(/Could not reach the Botyard server/, undefined, { timeout: 5000 })).toBeTruthy();
    first.unmount();
    const again = renderWithProviders(<LiveEditor id="rtn_1" />);
    const inAgain = within(again.container);
    await inAgain.findByDisplayValue("Summarize.");
    expect(inAgain.getByText(/last Run now could not be confirmed/)).toBeTruthy();
    await user.click(inAgain.getByRole("button", { name: "Run now" }));
    expect(await screen.findByText("Run queued.")).toBeTruthy();
    expect(server.runs.size).toBe(1);
  }, 15_000);

  it("does not report an answer for an older version as the run of the version now shown", async () => {
    const server = fakeServer();
    const user = userEvent.setup();
    const a = renderWithProviders(<LiveEditor id="rtn_1" />);
    const inA = within(a.container);
    await inA.findByDisplayValue("Summarize.");
    // The answer to A's press is delayed until A shows a newer version.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fake = server.api.fetch.getMockImplementation()!;
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await fake(input, init);
      if (String(input).endsWith("/run")) await gate;
      return res;
    }) as typeof fetch);
    await user.click(inA.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(server.runs.size).toBe(1));
    await client.routines.update("rtn_1", { prompt: "Summarize in French." });
    await a.client.invalidateQueries({ queryKey: qk.routines.detail("rtn_1") });
    expect(await inA.findByDisplayValue("Summarize in French.")).toBeTruthy();
    release();
    expect(await screen.findByText(/went through, with the version from before the routine last changed/)).toBeTruthy();
    expect(screen.queryByText("Run queued.")).toBeNull();
  }, 15_000);

  /** Holds the answers to Run now until `release`. */
  function holdRunAnswers(server: ReturnType<typeof fakeServer>) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fake = server.api.fetch.getMockImplementation()!;
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await fake(input, init);
      if (String(input).endsWith("/run")) await gate;
      return res;
    }) as typeof fetch);
    return () => release();
  }

  it("keeps the key of a press that is still on its way when the editor unmounts or the tab reloads", async () => {
    const server = fakeServer();
    const user = userEvent.setup();
    const first = renderWithProviders(<LiveEditor id="rtn_1" />);
    await within(first.container).findByDisplayValue("Summarize.");
    holdRunAnswers(server); // never released: the reply is lost
    await user.click(within(first.container).getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(server.runs.size).toBe(1));
    expect(sessionStorage.getItem("botyard.routines.unconfirmedRuns")).toContain(server.runs.keys().next().value);
    first.unmount();
    setFetch(server.api.fetch as unknown as typeof fetch);
    const again = renderWithProviders(<LiveEditor id="rtn_1" />);
    const inAgain = within(again.container);
    await inAgain.findByDisplayValue("Summarize.");
    expect(inAgain.getByText(/last Run now could not be confirmed/)).toBeTruthy();
    await user.click(inAgain.getByRole("button", { name: "Run now" }));
    expect(await screen.findByText("Run queued.")).toBeTruthy();
    expect(server.runs.size).toBe(1);
  }, 15_000);

  it("does not report a late answer as the run of the version a remounted editor shows", async () => {
    const server = fakeServer();
    const user = userEvent.setup();
    // The editor goes away and comes back inside one app (toasts and query cache stay), as with the
    // detail page's error screen or navigating away and back.
    const control: { show?: (on: boolean) => void } = {};
    function Page() {
      const [on, setOn] = useState(true);
      control.show = setOn;
      return on ? <LiveEditor id="rtn_1" /> : <p>Elsewhere</p>;
    }
    const app = renderWithProviders(<Page />);
    await screen.findByDisplayValue("Summarize.");
    const release = holdRunAnswers(server);
    await user.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(server.runs.size).toBe(1));
    act(() => control.show!(false));
    await client.routines.update("rtn_1", { prompt: "Summarize in French." });
    act(() => control.show!(true));
    expect(await screen.findByDisplayValue("Summarize in French.")).toBeTruthy();
    expect(app.client.getQueryData<Routine>(qk.routines.detail("rtn_1"))?.prompt).toBe("Summarize in French.");
    release();
    expect(await screen.findByText(/went through, with the version from before the routine last changed/)).toBeTruthy();
    expect(screen.queryByText("Run queued.")).toBeNull();
  }, 15_000);

  it("gates approvalTtlSeconds validation to pause mode so hidden invalid values cannot block save", () => {
    const paused = { ...draftFrom(routine), approvalMode: "pause" as const, approvalTtlSeconds: 10 };
    expect(validateDraft(paused, "valid").approvalTtlSeconds).toMatch(/5 minutes to 7 days/);

    const denied = { ...paused, approvalMode: "deny" as const };
    expect(validateDraft(denied, "valid").approvalTtlSeconds).toBeUndefined();
  });
});
