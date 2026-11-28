import { act, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { Bot } from "@botyard/core";
import { fixtureBots } from "../../dev/fixtures.ts";
import { ApiError } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { MessageView } from "./MessageView.tsx";
import { resolveAuthor, type ChatMessage, type ChatPart } from "./types.ts";

// Fake fixtures only: these values exist to prove they never reach the screen.
const FAKE_AUTH = "fake-auth-value-0000";
const FAKE_NESTED = "fake-nested-value-1111";

const bots = new Map<string, Bot>(fixtureBots.map((b) => [b.id, b]));
const input = { query: "status", connection: { host: "api.example.test", authorization: FAKE_AUTH, retry: { refresh_token: FAKE_NESTED, attempts: 2 } } };

function message(part: Record<string, unknown>): ChatMessage {
  return { id: "m1", role: "assistant", parts: [part] as unknown as ChatPart[], metadata: { botId: "b_atlas", createdAt: Date.UTC(2026, 10, 25, 10, 42) } };
}
const requested = () => message({ type: "tool-mcp_status__check", toolCallId: "t1", state: "approval-requested", input, approval: { id: "ap1" } });
const responded = (approved: boolean) => message({ type: "tool-mcp_status__check", toolCallId: "t1", state: "approval-responded", input, approval: { id: "ap1", approved } });
const finished = () =>
  message({ type: "tool-mcp_status__check", toolCallId: "t1", state: "output-available", input, output: { ok: true, session: { cookie: FAKE_AUTH, user: "ops" } }, approval: { id: "ap1", approved: true } });

const deniedRow = () => message({ type: "tool-mcp_status__check", toolCallId: "t1", state: "output-denied", input, approval: { id: "ap1", approved: false } });

/** One stored approval, answered at most once, like the server's conditional write: the second answer gets a 409. */
function fakeServer() {
  let recorded: boolean | undefined;
  return {
    get recorded() {
      return recorded;
    },
    answer: async (_view: unknown, approved: boolean) => {
      if (recorded !== undefined) throw new ApiError(409, "already_answered", "This tool call is not waiting for approval.");
      recorded = approved;
    },
  };
}

/** One browser tab showing the message; `show` swaps in what an event or refetch would deliver. */
async function tab(server: ReturnType<typeof fakeServer>, initial: ChatMessage = requested()) {
  let setMessage!: (m: ChatMessage) => void;
  function Tab() {
    const [m, set] = useState(initial);
    setMessage = set;
    return <MessageView message={m} author={resolveAuthor(m, bots, "b_atlas")} bots={bots} computerName="atlas-01" onApproval={server.answer} />;
  }
  const view = renderWithProviders(<Tab />);
  await waitFor(() => expect(view.container.querySelector("[data-approval-anchor]")).toBeTruthy());
  const anchor = () => view.container.querySelector<HTMLElement>("[data-approval-anchor]")!;
  return {
    anchor,
    card: () => within(anchor()).queryByRole("region", { name: "Approval request" }),
    button: (name: "Approve" | "Deny") => within(anchor()).getByRole("button", { name }),
    show: (m: ChatMessage) => act(() => setMessage(m)),
    unmount: view.unmount,
  };
}

describe("approval resolution across tabs", () => {
  it.each([
    { first: true, second: false, label: "approve wins over deny" },
    { first: false, second: true, label: "deny wins over approve" },
  ])("$label: the losing tab shows the recorded decision, no stale failure, focus kept", async ({ first, second }) => {
    const server = fakeServer();
    const user = userEvent.setup();
    const winner = await tab(server);
    const loser = await tab(server);
    const name = (ok: boolean) => (ok ? "Approve" : "Deny");

    // Winner answers from the keyboard; its focus moves to the stable anchor, not the page body.
    winner.button(name(first)).focus();
    await user.keyboard("{Enter}");
    expect(server.recorded).toBe(first);
    expect(document.activeElement).toBe(winner.anchor());

    // The loser answers the opposite way before its event arrives and gets the 409.
    loser.button(name(second)).focus();
    await user.keyboard("{Enter}");
    expect(server.recorded).toBe(first);
    const loserCard = loser.card()!;
    expect(within(loserCard).queryByRole("alert")).toBeNull();
    expect(within(loserCard).queryByRole("button", { name: "Approve" })).toBeNull();
    expect(within(loserCard).queryByRole("button", { name: "Deny" })).toBeNull();
    expect(loserCard.textContent).toContain("Loading the recorded decision");
    expect(document.activeElement).toBe(loser.anchor());

    // The recorded decision arrives (event or refetch): both tabs agree, the loser says why it changed.
    winner.show(responded(first));
    loser.show(responded(first));
    const decided = first ? "Approved" : "Denied";
    const other = first ? "Denied" : "Approved";
    for (const t of [winner, loser]) {
      expect(within(t.card()!).getByText(decided)).toBeTruthy();
      expect(within(t.card()!).queryByText(other)).toBeNull();
      expect(within(t.card()!).queryByRole("alert")).toBeNull();
    }
    expect(loser.card()!.textContent).toContain("This is the decision that was recorded");
    expect(loser.card()!.textContent).not.toContain("not waiting for approval");
    expect(winner.card()!.textContent).not.toContain("Someone answered this first");
    expect(document.activeElement).toBe(loser.anchor());

    // The card then becomes the call's terminal row inside the same anchor; focus stays on it and the wording
    // matches what happened.
    loser.show(first ? finished() : deniedRow());
    expect(loser.card()).toBeNull();
    expect(document.activeElement).toBe(loser.anchor());
    const row = loser.anchor().textContent!;
    if (first) expect(row).toMatch(/Used check · status/);
    else {
      expect(row).toMatch(/Didn't use check · status/);
      expect(row).toContain("Denied");
      expect(row).not.toMatch(/\bUsed\b/);
    }
    winner.unmount();
    loser.unmount();
  });

  it("moves focus off a button removed by a decision from elsewhere instead of dropping it to the page", async () => {
    const server = fakeServer();
    const t = await tab(server);
    t.button("Approve").focus();
    t.show(responded(false));
    expect(within(t.card()!).getByText("Denied")).toBeTruthy();
    expect(document.activeElement).toBe(t.anchor());
    t.unmount();
  });

  it.each([
    { outcome: "result", row: finished },
    { outcome: "denial", row: deniedRow },
  ])("moves focus from an expanded parameter to the finished call's disclosure when the $outcome replaces the card", async ({ row }) => {
    const server = fakeServer();
    const t = await tab(server);
    const user = userEvent.setup();
    t.show(responded(row === finished));
    await user.click(within(t.anchor()).getByText("Show all 3 fields"));
    const full = within(t.anchor()).getByRole("region", { name: "Full value of connection" });
    full.focus();
    expect(document.activeElement).toBe(full);

    // The tool's result (or the denial) arrives later and replaces the card, the focused value with it.
    t.show(row());
    expect(t.card()).toBeNull();
    expect(full.isConnected).toBe(false);
    const disclosure = within(t.anchor()).getByRole("button", { name: "Expand" });
    expect(document.activeElement).toBe(disclosure);
    // The disclosure opens the same masked parameters.
    await user.keyboard("{Enter}");
    expect(t.anchor().textContent).toContain('"authorization": "(hidden)"');
    expect(t.anchor().textContent).not.toMatch(new RegExp(`${FAKE_AUTH}|${FAKE_NESTED}`));
    t.unmount();
  });

  it("falls back to the call itself when the finished call has nothing to expand", async () => {
    const skill = (state: string) =>
      message({ type: "tool-load_skill", toolCallId: "t5", state, input: { name: "triage", options: { depth: 2, labels: ["bug"] } }, output: { ok: true }, approval: { id: "ap5", approved: true } });
    const t = await tab(fakeServer(), skill("approval-responded"));
    const user = userEvent.setup();
    await user.click(within(t.anchor()).getByText("Show all 2 fields"));
    const disclosure = t.anchor().querySelector<HTMLElement>("summary")!;
    disclosure.focus();
    expect(document.activeElement).toBe(disclosure);

    t.show(skill("output-available"));
    expect(t.card()).toBeNull();
    expect(t.anchor().textContent).toMatch(/Loaded skill/);
    expect(document.activeElement).toBe(t.anchor());
    t.unmount();
  });

  it("leaves focus alone when the person had moved elsewhere", async () => {
    const server = fakeServer();
    const t = await tab(server);
    const outside = document.createElement("button");
    document.body.append(outside);
    t.button("Approve").focus();
    outside.focus();
    await Promise.resolve();
    t.show(responded(true));
    expect(document.activeElement).toBe(outside);
    outside.remove();
    t.unmount();
  });
});

describe("protected values after the approval", () => {
  it("masks nested auth values in the pending card, the finished call's Expand, and a reload", async () => {
    const server = fakeServer();
    const t = await tab(server);
    const user = userEvent.setup();
    await user.click(within(t.anchor()).getByText("Show all 3 fields"));
    expect(t.anchor().textContent).toContain('"authorization": "(hidden)"');
    expect(t.anchor().textContent).not.toMatch(new RegExp(`${FAKE_AUTH}|${FAKE_NESTED}`));

    t.show(finished());
    await user.click(within(t.anchor()).getByRole("button", { name: "Expand" }));
    const text = t.anchor().textContent!;
    expect(text).toContain('"refresh_token": "(hidden)"');
    expect(text).toContain('"attempts": 2');
    expect(text).toContain('"user": "ops"');
    expect(text).not.toMatch(new RegExp(`${FAKE_AUTH}|${FAKE_NESTED}`));
    t.unmount();

    // A reload renders the stored message from history: same masking.
    const reloaded = renderWithProviders(<MessageView message={finished()} author={resolveAuthor(finished(), bots, "b_atlas")} bots={bots} />);
    // The open/closed state of a call is remembered per call, so it may already be open.
    const toggle = await screen.findByRole("button", { name: /Expand|Collapse/ });
    if (toggle.textContent === "Expand") await user.click(toggle);
    expect(reloaded.container.textContent).toContain('"cookie": "(hidden)"');
    expect(reloaded.container.textContent).not.toMatch(new RegExp(`${FAKE_AUTH}|${FAKE_NESTED}`));
  });
});

describe("terminal wording after a decision", () => {
  const anchorOf = (container: HTMLElement) =>
    waitFor(() => {
      const el = container.querySelector<HTMLElement>("[data-approval-anchor]");
      if (!el) throw new Error("The call has not rendered yet.");
      return el;
    });
  const row = (part: Record<string, unknown>) => {
    const m = message(part);
    return renderWithProviders(<MessageView message={m} author={resolveAuthor(m, bots, "b_atlas")} bots={bots} computerName="atlas-01" />);
  };

  it("says a denied Gmail send did not happen", async () => {
    const view = row({ type: "tool-mcp_gmail__send_message", toolCallId: "t2", state: "output-denied", input: { to: "dana@example.test", subject: "Hi" }, approval: { id: "ap2", approved: false } });
    const anchor = await anchorOf(view.container);
    expect(anchor.textContent).toMatch(/Didn't use send_message · gmail/);
    expect(within(anchor).getByText("Denied")).toBeTruthy();
    expect(anchor.textContent).not.toMatch(/\bUsed\b|\bUsing\b/);
  });

  it("says a sent Gmail message was used", async () => {
    const view = row({ type: "tool-mcp_gmail__send_message", toolCallId: "t3", state: "output-available", input: { to: "dana@example.test" }, output: { id: "msg_1" }, approval: { id: "ap3", approved: true } });
    const anchor = await anchorOf(view.container);
    expect(anchor.textContent).toMatch(/Used send_message · gmail/);
    expect(anchor.textContent).not.toContain("Denied");
  });

  it.each([
    [{ type: "tool-computer_exec", input: { command: "rm -rf build" } }, /Didn't run command on atlas-01/, /Ran command/],
    [{ type: "tool-computer_write_file", input: { path: "/srv/a.txt", content: "x" } }, /Didn't write \/srv\/a\.txt/, /Wrote/],
    [{ type: "tool-computer_read_file", input: { path: "/srv/a.txt" } }, /Didn't read \/srv\/a\.txt/, /\bRead \//],
    [{ type: "tool-load_skill", input: { name: "triage" } }, /Didn't load skill triage\s*· denied/, /Loaded skill/],
  ])("denied %o says it did not happen", async (part, said, notSaid) => {
    const view = row({ ...part, toolCallId: "t4", state: "output-denied", approval: { id: "ap4", approved: false } });
    const anchor = await anchorOf(view.container);
    expect(anchor.textContent).toMatch(said);
    expect(anchor.textContent).not.toMatch(notSaid);
  });
});
