import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PendingApprovalItem } from "@botyard/core";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { ApprovalCard } from "../chat/ApprovalCard.tsx";
import { toToolView } from "../chat/tools.ts";
import { approvalDecision } from "../chat/useConversationChat.ts";
import type { ChatPart } from "../chat/types.ts";
import { ApprovalsPage } from "./ApprovalsPage.tsx";

afterEach(resetFetch);

const now = Date.now();

const routineItem: PendingApprovalItem = {
  conversationId: "conv_rtn_1",
  conversationKind: "run",
  conversationTitle: "Nightly Deploy — 2026-11-29",
  messageId: "msg_1",
  botId: "bot_atlas",
  botName: "Atlas",
  kind: "tool_approval",
  generation: 1,
  requestedAt: now - 60_000,
  expiresAt: now + 3_600_000,
  source: {
    kind: "routine",
    routineId: "rtn_1",
    runId: "run_1",
    name: "Nightly Deploy",
    trigger: "schedule",
  },
  calls: [
    {
      toolCallId: "tc_1",
      approvalId: "ap_1",
      approvalHash: "abcdef0123456789",
      toolName: "computer_exec",
      summary: "Run command: deploy.sh",
    },
  ],
};

const unsignedWebhookItem: PendingApprovalItem = {
  conversationId: "conv_hook_1",
  conversationKind: "run",
  conversationTitle: "Public Hook",
  messageId: "msg_2",
  botId: "bot_atlas",
  botName: "Atlas",
  kind: "tool_approval",
  generation: 1,
  requestedAt: now - 30_000,
  expiresAt: now + 1_800_000,
  source: {
    kind: "webhook",
    endpointId: "hook_1",
    deliveryId: "dlv_1",
    name: "Public Trigger",
    signatureScheme: "none",
  },
  calls: [
    {
      toolCallId: "tc_2",
      approvalId: "ap_2",
      approvalHash: "1234567890abcdef",
      toolName: "computer_exec",
      summary: "Run command: echo hello",
    },
  ],
};

const takeoverItem: PendingApprovalItem = {
  conversationId: "conv_direct_1",
  conversationKind: "direct",
  conversationTitle: "Billing chat",
  messageId: "msg_3",
  botId: "bot_atlas",
  botName: "Atlas",
  kind: "human_takeover",
  generation: 1,
  requestedAt: now - 10_000,
  calls: [],
  takeover: {
    id: "tk_1",
    reason: "Sign in to billing portal",
    instructions: "Complete 2FA in the browser panel.",
    url: "https://billing.example.com/login",
    requestedAt: now - 10_000,
  },
};

describe("ApprovalsPage & ApprovalCard provenance", () => {
  it("lists pending tool approvals and human takeovers, filters by kind, warns on unsigned webhooks, and cancels a paused run", async () => {
    const api = mockApi({
      "GET /api/approvals": () => ({ items: [routineItem, unsignedWebhookItem, takeoverItem] }),
      "POST /api/conversations/conv_rtn_1/approvals/cancel": () => ({ ok: true }),
    });
    renderWithProviders(<ApprovalsPage />);

    expect(await screen.findByText("Routine · Nightly Deploy")).toBeTruthy();
    expect(screen.getByText("Webhook · Public Trigger (unsigned)")).toBeTruthy();
    expect(screen.getByText(/Triggered by an unsigned public webhook/i)).toBeTruthy();
    expect(screen.getByText("Takeover needed")).toBeTruthy();
    expect(screen.getByText("Sign in to billing portal")).toBeTruthy();

    // Filter to chats only -> hides background runs, keeps human takeover in direct chat.
    const filterGroup = screen.getByRole("group", { name: "Filter pending actions" });
    expect(filterGroup).toBeTruthy();
    const allBtn = screen.getByRole("button", { name: "All (3)" });
    const chatsBtn = screen.getByRole("button", { name: "Chats (1)" });
    expect(allBtn.getAttribute("aria-pressed")).toBe("true");
    expect(chatsBtn.getAttribute("aria-pressed")).toBe("false");

    await userEvent.click(chatsBtn);
    expect(chatsBtn.getAttribute("aria-pressed")).toBe("true");
    expect(allBtn.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByText("Routine · Nightly Deploy")).toBeNull();
    expect(screen.getByText("Sign in to billing portal")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Review in thread" }).className).toContain("touch-target");

    // Back to All and cancel the routine run.
    await userEvent.click(allBtn);
    const cancelButtons = screen.getAllByRole("button", { name: "Cancel run" });
    await userEvent.click(cancelButtons[0]!);
    await waitFor(() =>
      expect(api.calls.some((c) => c.method === "POST" && c.path === "/api/conversations/conv_rtn_1/approvals/cancel")).toBe(true),
    );
  });

  it("shows webhook provenance warning on ApprovalCard, Expiring… at remaining=0, and echoes botyardApprovalHash in approvalDecision", () => {
    const view = toToolView({
      type: "tool-computer_exec",
      toolCallId: "tc_99",
      state: "approval-requested",
      input: { command: "echo test" },
      approval: { id: "ap_99" },
      botyardApprovalHash: "deadbeef12345678",
    } as unknown as ChatPart)!;

    expect(view.approvalHash).toBe("deadbeef12345678");
    expect(approvalDecision(view, true)).toEqual({
      toolCallId: "tc_99",
      approvalId: "ap_99",
      approvalHash: "deadbeef12345678",
      approved: true,
    });

    const { rerender } = render(
      <ApprovalCard
        view={view}
        botName="Atlas"
        source={unsignedWebhookItem.source}
        expiresAt={now + 600_000}
        onRespond={vi.fn(async () => {})}
      />,
    );
    expect(screen.getByText("Webhook · Public Trigger (unsigned)")).toBeTruthy();
    expect(screen.getByText(/Triggered by an unsigned public webhook/i)).toBeTruthy();
    expect(screen.getByText(/Expires in/i)).toBeTruthy();

    rerender(
      <ApprovalCard
        view={view}
        botName="Atlas"
        source={unsignedWebhookItem.source}
        expiresAt={now - 1_000}
        onRespond={vi.fn(async () => {})}
      />,
    );
    expect(screen.getByText("Expiring…")).toBeTruthy();
  });
});
