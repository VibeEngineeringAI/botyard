import { render, screen, within } from "@testing-library/react";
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

  const calendar = view({
    type: "tool-mcp_calendar__create_event",
    toolCallId: "t6",
    state: "approval-requested",
    input: {
      title: "Quarterly review",
      start: "2026-12-01T09:00",
      end: "2026-12-01T10:00",
      attendees: ["dana@harborlabs.dev", "lee@harborlabs.dev"],
      location: "Room 4",
      timezone: "Asia/Tokyo",
      reminders: { minutes: [10, 60], method: "email" },
      notes: `Agenda:\n${"Review the numbers. ".repeat(20)}`,
    },
    approval: { id: "ap2" },
  });

  it("lists every parameter, including the sixth and later ones", () => {
    render(<ApprovalCard view={calendar} botName="Atlas" onRespond={vi.fn()} />);
    const params = screen.getByLabelText("Parameters");
    for (const key of ["title", "start", "end", "attendees", "location", "timezone", "reminders", "notes"]) {
      expect(within(params).getByText(key)).toBeTruthy();
    }
    expect(within(params).getByText("Asia/Tokyo")).toBeTruthy();
    expect(within(params).getByText("dana@harborlabs.dev, lee@harborlabs.dev")).toBeTruthy();
  });

  it("collapses long and nested values and opens them from the keyboard", async () => {
    const onRespond = vi.fn(async () => {});
    render(<ApprovalCard view={calendar} botName="Atlas" onRespond={onRespond} />);
    const notes = screen.getByText(/Show all \d+ characters/).closest("details")!;
    const nested = screen.getByText("Show all 2 fields").closest("details")!;
    expect(notes.open).toBe(false);
    expect(nested.open).toBe(false);
    // Closed: a one-line preview only.
    expect(screen.queryByRole("region", { name: /Full value/ })).toBeNull();
    expect(nested.textContent).toContain('{"minutes":[10,60],"method":"email"}');

    // Native <summary> elements: the browser toggles them with Enter and Space; check they sit in the tab order in reading order.
    const user = userEvent.setup();
    await user.tab();
    expect(document.activeElement).toBe(nested.querySelector("summary"));
    await user.tab();
    expect(document.activeElement).toBe(notes.querySelector("summary"));
    await user.click(notes.querySelector("summary")!);
    expect(notes.open).toBe(true);
    expect(screen.getByText("Hide full notes")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Full value of notes" }).textContent).toBe(calendar.input.notes);

    // Tab on through the opened value to the decision buttons and approve with the keyboard.
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Full value of notes" }));
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Approve" }));
    await user.keyboard("{Enter}");
    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(onRespond).toHaveBeenCalledWith(true);
  });

  it("denies from the keyboard and never answers twice while sending", async () => {
    let resolve!: () => void;
    const onRespond = vi.fn(() => new Promise<void>((r) => (resolve = r)));
    render(<ApprovalCard view={calendar} botName="Atlas" onRespond={onRespond} />);
    const user = userEvent.setup();
    screen.getByRole("button", { name: "Deny" }).focus();
    await user.keyboard("{Enter}");
    await user.click(screen.getByRole("button", { name: "Approve" }));
    await user.keyboard("{Enter}");
    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(onRespond).toHaveBeenCalledWith(false);
    resolve();
  });

  it("does not answer until a button is pressed", async () => {
    const onRespond = vi.fn(async () => {});
    render(<ApprovalCard view={calendar} botName="Atlas" onRespond={onRespond} />);
    const user = userEvent.setup();
    await user.click(screen.getByText("Show all 2 fields"));
    expect(screen.getByRole("region", { name: "Full value of reminders" }).textContent).toContain('"method": "email"');
    await user.click(screen.getByText("Asia/Tokyo"));
    expect(onRespond).not.toHaveBeenCalled();
  });

  it("hides protected values, also inside nested objects, but says they are there", async () => {
    const secret = view({
      type: "tool-mcp_vault__connect",
      toolCallId: "t7",
      state: "approval-requested",
      input: { host: "db.internal", password: "hunter2-very-secret", apiKey: "sk-live-123", max_tokens: 400, options: { user: "ops", access_token: "tok-abc", nested: [{ client_secret: "cs-xyz" }] } },
      approval: { id: "ap3" },
    });
    const { container } = render(<ApprovalCard view={secret} botName="Atlas" onRespond={vi.fn()} />);
    expect(container.textContent).not.toMatch(/hunter2|sk-live|tok-abc|cs-xyz/);
    expect(screen.getAllByText("Hidden (protected value)")).toHaveLength(2);
    expect(screen.getByText("400")).toBeTruthy();
    await userEvent.click(screen.getByText("Show all 3 fields"));
    const full = screen.getByRole("region", { name: "Full value of options" }).textContent!;
    expect(full).toContain('"user": "ops"');
    expect(full).toContain('"access_token": "(hidden)"');
    expect(full).toContain('"client_secret": "(hidden)"');
    expect(container.textContent).not.toMatch(/hunter2|sk-live|tok-abc|cs-xyz/);
  });

  it("keeps the command and body separate and still lists other text-like parameters", () => {
    const run = view({
      type: "tool-computer_exec",
      toolCallId: "t8",
      state: "approval-requested",
      input: { command: "ls -la", cwd: "/srv", text: "first", message: "second also matters" },
      approval: { id: "ap4" },
    });
    render(<ApprovalCard view={run} botName="Atlas" onRespond={vi.fn()} />);
    expect(screen.getByText("$ ls -la")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Tool request text" }).textContent).toBe("first");
    expect(screen.getByText("second also matters")).toBeTruthy();
    expect(screen.getByText("/srv")).toBeTruthy();
  });

  it("shows UTC for a scheduled routine without a timezone", () => {
    const routine = view({ type: "tool-create_routine", toolCallId: "t9", state: "approval-requested", input: { name: "Digest", cron: "0 9 * * *", prompt: "Summarise" }, approval: { id: "ap5" } });
    render(<ApprovalCard view={routine} botName="Atlas" onRespond={vi.fn()} />);
    expect(screen.getByText("UTC")).toBeTruthy();
    expect(screen.getByText("0 9 * * *")).toBeTruthy();
  });

  it("hides secret keys in their other spellings but keeps flags and counts visible", async () => {
    const v = view({
      type: "tool-mcp_api__call",
      toolCallId: "t10",
      state: "approval-requested",
      input: { secret_key: "sk_live_1", cookies: "sid=abc", API_KEY: "k-1", refreshToken: "rt-1", require_password: true, max_tokens: 50, headers: { "x-secret-key": "s2", Authorization: "Bearer b-1" }, secrets: { db: "pw-1" } },
      approval: { id: "ap6" },
    });
    const { container } = render(<ApprovalCard view={v} botName="Atlas" onRespond={vi.fn()} />);
    await userEvent.click(screen.getByText("Show all 2 fields"));
    expect(container.textContent).not.toMatch(/sk_live_1|sid=abc|k-1|rt-1|s2|b-1|pw-1/);
    expect(screen.getAllByText("Hidden (protected value)")).toHaveLength(5);
    expect(screen.getByText("true")).toBeTruthy();
    expect(screen.getByText("50")).toBeTruthy();
  });

  it("replaces an empty timezone on a scheduled routine with UTC once", () => {
    const routine = view({ type: "tool-create_routine", toolCallId: "t11", state: "approval-requested", input: { name: "Digest", cron: "0 9 * * *", timezone: "", prompt: "Summarise" }, approval: { id: "ap7" } });
    render(<ApprovalCard view={routine} botName="Atlas" onRespond={vi.fn()} />);
    expect(screen.getAllByText("timezone")).toHaveLength(1);
    expect(screen.getByText("UTC")).toBeTruthy();
  });

  it("does not inline string lists with blank or multi-line items", () => {
    const v = view({ type: "tool-mcp_notes__save", toolCallId: "t12", state: "approval-requested", input: { tags: [""], lines: ["a\nb", "c"] }, approval: { id: "ap8" } });
    render(<ApprovalCard view={v} botName="Atlas" onRespond={vi.fn()} />);
    expect(screen.getByText('[""]')).toBeTruthy();
    expect(screen.getAllByText("Show all 1 item").length + screen.getAllByText("Show all 2 items").length).toBe(2);
  });

  it("names a mail search as itself, never as sending, with nested folder details listed", async () => {
    const search = view({
      type: "tool-mcp_gmail__search_messages",
      toolCallId: "t13",
      state: "approval-requested",
      input: { query: "from:dana invoice", maxResults: 25, folder: { name: "Finance", path: ["Inbox", "Finance", "2026"], includeSubfolders: true } },
      approval: { id: "ap9" },
    });
    const { unmount } = render(<ApprovalCard view={search} botName="Atlas" onRespond={vi.fn()} />);
    expect(screen.getByText("Atlas wants to use search_messages from gmail")).toBeTruthy();
    expect(screen.queryByText(/send an email/)).toBeNull();
    expect(screen.getByText("from:dana invoice")).toBeTruthy();
    expect(screen.getByText("25")).toBeTruthy();
    await userEvent.click(screen.getByText("Show all 3 fields"));
    const folder = screen.getByRole("region", { name: "Full value of folder" }).textContent!;
    expect(folder).toContain('"name": "Finance"');
    expect(folder).toContain('"2026"');
    expect(folder).toContain('"includeSubfolders": true');
    unmount();

    render(<ApprovalCard view={email} botName="Atlas" onRespond={vi.fn()} />);
    expect(screen.getByText("Atlas wants to send an email")).toBeTruthy();
  });

  it.each([
    ["mcp_gmail__reply_to_message", "Atlas wants to reply to an email"],
    ["mcp_gmail__create_draft", "Atlas wants to save an email draft"],
    ["mcp_gmail__delete_message", "Atlas wants to use delete_message from gmail"],
    ["mcp_outlook__send_mail", "Atlas wants to send an email"],
    ["mcp_crm__send_message", "Atlas wants to use send_message from crm"],
  ])("labels %s by its actual operation", (name, title) => {
    render(<ApprovalCard view={view({ type: `tool-${name}`, toolCallId: "t14", state: "approval-requested", input: {}, approval: { id: "ap10" } })} botName="Atlas" onRespond={vi.fn()} />);
    expect(screen.getByText(title)).toBeTruthy();
  });
});
