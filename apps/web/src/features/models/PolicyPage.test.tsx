import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelPolicy, PolicyPreview } from "@botyard/core";
import { renderWithProviders } from "../../test/render.tsx";
import { apiError, mockApi, resetFetch, type Handler } from "../bots/testApi.ts";
import { PolicyEditor } from "./PolicyPage.tsx";
import { atlas, balanced, haiku, policy, sonnet, tiny } from "./testkit.ts";

afterEach(resetFetch);

const fast = policy("pol_fast", "Fast", { tasks: { chat: { simple: ["pf_haiku"], standard: [], complex: [] } } });

function server(extra: Record<string, Handler> = {}) {
  return mockApi({
    "GET /api/models/profiles": () => ({ items: [haiku, sonnet, tiny] }),
    "GET /api/models/policies": () => ({ items: [balanced, fast] }),
    "GET /api/bots": () => ({ items: [atlas] }),
    ...extra,
  });
}

const render = (p: ModelPolicy, tab?: "models" | "complexity" | "compaction" | "try") => renderWithProviders(<PolicyEditor policy={p} initialTab={tab} />);

describe("PolicyEditor", () => {
  it("saves only what changed in the matrix", async () => {
    const api = server({ "PATCH /api/models/policies/pol_fast": (body) => ({ ...fast, ...(body as object), updatedAt: 2 }) });
    render(fast);
    const save = await screen.findByRole("button", { name: "Save" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    await userEvent.selectOptions(await screen.findByRole("combobox", { name: "Add a model to Chat · Complex" }), "pf_sonnet");
    await userEvent.click(save);
    await waitFor(() =>
      expect(api.writes()).toEqual([
        { method: "PATCH", path: "/api/models/policies/pol_fast", body: { tasks: { chat: { simple: ["pf_haiku"], standard: [], complex: ["pf_sonnet"] } } } },
      ]),
    );
    expect(await screen.findByText("Policy saved.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("saves complexity settings, and blocks saving while one is out of range", async () => {
    const api = server({ "PATCH /api/models/policies/pol_fast": (body) => ({ ...fast, ...(body as object), updatedAt: 2 }) });
    render(fast, "complexity");
    const recent = await screen.findByRole("textbox", { name: "Recent messages looked at" });
    await userEvent.clear(recent);
    await userEvent.type(recent, "40");
    expect(await screen.findByText("Fix the highlighted setting to save.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.clear(recent);
    await userEvent.type(recent, "10");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]!.body).toEqual({ complexity: { ...fast.complexity, recentTurns: 10 } });
  });

  it("makes a policy the default; the default offers no such action", async () => {
    const api = server({ "POST /api/models/policies/pol_fast/default": () => ({ ...fast, isDefault: true, updatedAt: 2 }) });
    render(fast);
    await userEvent.click(await screen.findByRole("button", { name: "Make default" }));
    await waitFor(() => expect(api.writes()).toEqual([{ method: "POST", path: "/api/models/policies/pol_fast/default", body: {} }]));
    expect(await screen.findByText("Fast is now the workspace default.")).toBeTruthy();
    expect(screen.getByText("Default")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Make default" })).toBeNull();
  });

  it("names the bots that use it and shows the server's refusal to delete", async () => {
    server({ "DELETE /api/models/policies/pol_balanced": () => apiError(409, "conflict", "Balanced is the default policy.") });
    render(balanced);
    expect(await screen.findByText("Used by Atlas.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "More policy actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete policy" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Balanced?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete policy" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Balanced is the default policy.");
  });

  it("tries a request against the policy and explains the result", async () => {
    const preview: PolicyPreview = {
      assessment: {
        score: 0.78,
        tier: "complex",
        rawTier: "complex",
        previousTier: undefined,
        method: "judge",
        reasons: ["multi-step-request", "contains-code", "judge-raised"],
        signals: {
          requestChars: 1840,
          hasCode: true,
          hasAttachment: false,
          multiStep: true,
          recentToolCalls: 2,
          recentToolFailures: 1,
          dissatisfaction: false,
          previousIncomplete: false,
          recentConversationTiers: [],
          recentEscalationRate: 0,
          judgeScore: 0.81,
        },
        basedOn: { messages: 1, conversations: 0 },
      },
      candidates: [
        { profileId: "pf_sonnet", provider: "prv_or", model: "anthropic/claude-sonnet-5.5" },
        { provider: "prv_demo", model: "demo" },
      ],
    };
    const api = server({ "POST /api/models/policies/pol_balanced/preview": () => preview });
    render(balanced, "try");
    expect(await screen.findByText(/The text is used once to work out the score and is not stored\./)).toBeTruthy();
    await userEvent.type(screen.getByRole("textbox", { name: "Request" }), "Split this module and add tests");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "As bot (optional)" }), "bot_atlas");
    await userEvent.click(screen.getByRole("button", { name: "Try it" }));
    await waitFor(() => expect(api.writes()[0]).toEqual({ method: "POST", path: "/api/models/policies/pol_balanced/preview", body: { text: "Split this module and add tests", task: "chat", botId: "bot_atlas" } }));

    const result = await screen.findByRole("region", { name: "Result" });
    expect(within(result).getByRole("img", { name: /Complexity score 0\.78 on a scale of 0 to 1\. Standard from 0\.35, complex from 0\.70\./ })).toBeTruthy();
    expect(within(result).getByText("Tier").parentElement!.textContent).toContain("TierComplex");
    expect(within(result).getByText("Scored with the judge model")).toBeTruthy();
    expect(within(result).getByText("The request asks for several steps")).toBeTruthy();
    expect(within(result).getByText("The judge model rated it harder")).toBeTruthy();
    expect(within(result).getByText("Judge score")).toBeTruthy();
    const tried = within(result)
      .getByRole("heading", { name: "Models it would try, in order" })
      .parentElement!.querySelectorAll("li");
    expect([...tried].map((li) => li.textContent)).toEqual(["1Sonnetanthropic/claude-sonnet-5.5Tried first", "2Built-in demo modeldemoFallback"]);
  });

  it("counts every bot the default really routes: pinned bots and bots whose policy is gone included", async () => {
    const pinned = { ...atlas, id: "bot_pinned", name: "Pinned", modelPolicyId: undefined, routing: { primary: { provider: "prv_demo", model: "demo" }, fallbacks: [] } };
    const orphan = { ...atlas, id: "bot_orphan", name: "Orphan", modelPolicyId: "pol_deleted" };
    const onFast = { ...atlas, id: "bot_fast", name: "Quick", modelPolicyId: "pol_fast" };
    mockApi({
      "GET /api/models/profiles": () => ({ items: [haiku, sonnet, tiny] }),
      "GET /api/models/policies": () => ({ items: [balanced, fast] }),
      "GET /api/bots": () => ({ items: [atlas, pinned, orphan, onFast] }),
    });
    render(balanced);
    expect(await screen.findByText("Used by Atlas, Pinned, Orphan.")).toBeTruthy();
    expect(screen.getByText(/every bot without a policy of its own uses it, with any pinned model as the last resort/)).toBeTruthy();
  });

  it("counts its bots before a just-created policy reaches the list", async () => {
    const fresh = policy("pol_new", "Fresh", { isDefault: true });
    mockApi({
      "GET /api/models/profiles": () => ({ items: [haiku] }),
      "GET /api/models/policies": () => ({ items: [] }),
      "GET /api/bots": () => ({ items: [{ ...atlas, modelPolicyId: undefined }] }),
    });
    render(fresh);
    expect(await screen.findByText("Used by Atlas.")).toBeTruthy();
  });

  it("marks a result out of date when the inputs change or the policy is saved, and runs it again", async () => {
    let calls = 0;
    const api = server({
      "POST /api/models/policies/pol_fast/preview": () => ({ ...simplePreview, candidates: [{ profileId: "pf_haiku", provider: "prv_or", model: "anthropic/claude-haiku-5.5" }], n: ++calls }),
      "PATCH /api/models/policies/pol_fast": (body) => ({ ...fast, ...(body as object), updatedAt: 2 }),
    });
    render(fast);
    // An unsaved edit, then over to Try it.
    await userEvent.selectOptions(await screen.findByRole("combobox", { name: "Add a model to Chat · Complex" }), "pf_sonnet");
    await userEvent.click(screen.getByRole("tab", { name: "Try it" }));
    expect(screen.getByText(/save first to try your changes/)).toBeTruthy();
    await userEvent.type(screen.getByRole("textbox", { name: "Request" }), "hi there");
    await userEvent.click(screen.getByRole("button", { name: "Try it" }));
    const result = await screen.findByTestId("preview-result");
    expect(result.textContent).toContain("Chat · no bot · Fast");
    expect(result.hasAttribute("data-stale")).toBe(false);
    expect(screen.queryByText(/Out of date/)).toBeNull();

    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Task" }), "tool-use");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "As bot (optional)" }), "bot_atlas");
    expect((await screen.findByText(/Out of date/)).textContent).toBe("Out of date: the task and the bot changed since this result. Try it again to see what happens now.");
    expect(screen.getByTestId("preview-result").getAttribute("data-stale")).toBe("true");
    // Back to what it was asked with: current again.
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Task" }), "chat");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "As bot (optional)" }), "");
    await waitFor(() => expect(screen.queryByText(/Out of date/)).toBeNull());

    // Saving the edit removes the "save first" note: the old result must not pass for the new policy.
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByText(/Out of date/)).textContent).toContain("the saved policy changed");
    expect(screen.queryByText(/save first to try your changes/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText(/Out of date/)).toBeNull());
    expect(api.writes().filter((w) => w.path.endsWith("/preview"))).toHaveLength(2);
  });

  it("says which policy the chosen bot really runs on, and when nothing would answer", async () => {
    server({ "POST /api/models/policies/pol_fast/preview": () => ({ ...simplePreview, candidates: [] }) });
    render(fast, "try");
    await userEvent.type(await screen.findByRole("textbox", { name: "Request" }), "hi");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "As bot (optional)" }), "bot_atlas");
    await userEvent.click(screen.getByRole("button", { name: "Try it" }));
    const result = await screen.findByTestId("preview-result");
    expect(result.textContent).toContain("Chat · as Atlas · Fast. Atlas actually runs on Balanced; this shows what it would get on Fast.");
    expect(within(result).getByRole("status").textContent).toMatch(/^None\. This policy has no enabled model for this task/);
  });

  it("says light work ignores the tier", async () => {
    server({ "POST /api/models/policies/pol_fast/preview": () => simplePreview });
    render(fast, "try");
    await userEvent.type(await screen.findByRole("textbox", { name: "Request" }), "hi");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Task" }), "title");
    await userEvent.click(screen.getByRole("button", { name: "Try it" }));
    expect(await screen.findByText("Title is light work: it always uses its Standard list, whatever the tier below says.")).toBeTruthy();
  });
});

const simplePreview: PolicyPreview = {
  assessment: {
    score: 0.1,
    tier: "simple",
    rawTier: "simple",
    method: "heuristic",
    reasons: ["short-simple-request"],
    signals: {
      requestChars: 8,
      hasCode: false,
      hasAttachment: false,
      multiStep: false,
      recentToolCalls: 0,
      recentToolFailures: 0,
      dissatisfaction: false,
      previousIncomplete: false,
      recentConversationTiers: [],
      recentEscalationRate: 0,
    },
    basedOn: { messages: 0, conversations: 0 },
  },
  candidates: [],
};
