import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { toToolView } from "./tools.ts";
import type { ChatPart } from "./types.ts";

const view = (part: Record<string, unknown>) => toToolView(part as unknown as ChatPart)!;
const email = view({
  type: "tool-mcp_gmail__send_message",
  toolCallId: "t5",
  state: "approval-requested",
  input: { to: "dana@harborlabs.dev", subject: "Fix verified", body: "Hi Dana — it passed." },
  approval: { id: "ap1", requestReason: "Sending mail needs your OK." },
});

describe("ApprovalCard", () => {
  it("describes the call and approves", async () => {
    const onRespond = vi.fn(async () => {});
    render(<ApprovalCard view={email} botName="Atlas" onRespond={onRespond} />);
    expect(screen.getByText("Atlas wants to send an email")).toBeTruthy();
    expect(screen.getByText("dana@harborlabs.dev")).toBeTruthy();
    expect(screen.getByText("Hi Dana — it passed.")).toBeTruthy();
    expect(screen.getByText("Sending mail needs your OK.")).toBeTruthy();
    expect(screen.getByText("gmail ·", { exact: false })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(onRespond).toHaveBeenCalledWith(true);
  });

  it("disables both buttons while sending and shows a failure inline", async () => {
    let reject!: (e: Error) => void;
    const onRespond = vi.fn(() => new Promise<void>((_, r) => (reject = r)));
    render(<ApprovalCard view={email} botName="Atlas" onRespond={onRespond} />);
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect((screen.getByRole("button", { name: "Deny" }) as HTMLButtonElement).disabled).toBe(true);
    reject(new Error("This approval was already answered."));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "This approval was already answered.");
    expect((screen.getByRole("button", { name: "Deny" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows the decision and no buttons once answered", () => {
    const answered = view({ ...email, type: "tool-mcp_gmail__send_message", state: "approval-responded", input: email.input, toolCallId: "t5", approval: { id: "ap1", approved: false, reason: "Not today" } });
    render(<ApprovalCard view={answered} botName="Atlas" onRespond={vi.fn()} />);
    expect(screen.getByText("Denied")).toBeTruthy();
    expect(screen.getByText("Reason: Not today")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
