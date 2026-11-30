import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Bot } from "@botyard/core";
import { describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "../../test/render.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { appPage, parseIntegrationOutcome } from "./integrations.tsx";
import { ToolCall, type ToolContext } from "./ToolCall.tsx";
import { classifyTool, toToolView } from "./tools.ts";
import type { ChatPart } from "./types.ts";

const view = (part: Record<string, unknown>) => toToolView(part as unknown as ChatPart)!;
const atlas = { id: "bot_atlas", name: "Atlas", color: "#3867C8", glyph: "circle" } as unknown as Bot;
const ctx: ToolContext = { conversationId: "c1", bot: atlas, bots: new Map([[atlas.id, atlas]]) };

const register = (over: Record<string, unknown> = {}) =>
  view({
    type: "tool-register_mcp_server",
    toolCallId: "t1",
    state: "approval-requested",
    input: {
      name: "Ferrofin",
      description: "Invoices and payouts from Ferrofin.",
      url: "https://mcp.ferrofin.example/v1/a-very-long-path/that/keeps/going?tenant=harbor-labs",
      auth: { scheme: "bearer", label: "Ferrofin API key" },
    },
    approval: { id: "ap1" },
    ...over,
  });

describe("classifyTool", () => {
  it("knows the integration tools", () => {
    expect(classifyTool("register_mcp_server", false)).toBe("integration");
    expect(classifyTool("install_marketplace_item", false)).toBe("integration");
    expect(classifyTool("find_marketplace_items", false)).toBe("lookup");
    expect(classifyTool("list_integrations", false)).toBe("lookup");
    expect(classifyTool("create_webhook", false)).toBe("creation");
  });
});

describe("approving an integration", () => {
  it("shows the server's name, full address and where the key goes", () => {
    render(<ApprovalCard view={register()} botName="Atlas" onRespond={vi.fn()} />);
    expect(screen.getByText("Atlas wants to connect a tool server")).toBeTruthy();
    expect(screen.getByText("Ferrofin")).toBeTruthy();
    expect(screen.getByText("Invoices and payouts from Ferrofin.")).toBeTruthy();
    expect(screen.getByLabelText("Server address").textContent).toBe("https://mcp.ferrofin.example/v1/a-very-long-path/that/keeps/going?tenant=harbor-labs");
    const card = screen.getByRole("region", { name: "Approval request" });
    expect(card.textContent).toContain("It needs a Ferrofin API key, sent as Bearer <key> in the Authorization header");
    expect(card.textContent).toContain("Never paste it into this chat.");
    expect(card.textContent).toContain("installs it on Atlas only, once you have added the key.");
    // Shown in the body, not repeated as raw parameters.
    expect(screen.queryByLabelText("Parameters")).toBeNull();
    expect(screen.queryByText(/not encrypted/)).toBeNull();
  });

  it("names a custom header, a plain key, an unencrypted address and extra parameters", () => {
    const v = register({
      input: { name: "Local", description: "Dev server", url: "http://10.0.0.5:8080/mcp", auth: { header: "X-Api-Key", scheme: "plain", label: "dev key" }, timeoutMs: 5000 },
    });
    render(<ApprovalCard view={v} botName="Atlas" onRespond={vi.fn()} />);
    const card = screen.getByRole("region", { name: "Approval request" });
    expect(card.textContent).toContain("It needs a dev key, sent as is in the X-Api-Key header");
    expect(screen.getByText("This address is not encrypted (http, not https).")).toBeTruthy();
    const params = screen.getByLabelText("Parameters");
    expect(within(params).getByText("5000")).toBeTruthy();
    expect(within(params).queryByText("url")).toBeNull();
  });

  it("says when no key is asked for", () => {
    render(<ApprovalCard view={register({ input: { name: "Open", description: "Public data", url: "https://open.example/mcp" } })} botName="Atlas" onRespond={vi.fn()} />);
    expect(screen.getByText("It does not ask for a key.")).toBeTruthy();
  });

  it("asks to install a Marketplace item on the bot itself", async () => {
    const onRespond = vi.fn(async () => {});
    const v = view({ type: "tool-install_marketplace_item", toolCallId: "t2", state: "approval-requested", input: { item: "Weather" }, approval: { id: "ap2" } });
    render(<ApprovalCard view={v} botName="Atlas" onRespond={onRespond} />);
    expect(screen.getByText("Atlas wants to install Weather on itself")).toBeTruthy();
    expect(screen.getByText(/Approval installs it on Atlas only/)).toBeTruthy();
    expect(screen.queryByLabelText("Parameters")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(onRespond).toHaveBeenCalledWith(true);
  });
});

describe("integration results", () => {
  const done = (name: string, input: Record<string, unknown>, output: unknown) =>
    view({ type: `tool-${name}`, toolCallId: "t3", state: "output-available", input, output, approval: { id: "ap3", approved: true } });

  it("makes adding the key the next step when one is needed", async () => {
    const v = done("register_mcp_server", { name: "Ferrofin", url: "https://mcp.ferrofin.example" }, {
      id: "bot-mcp-01kabc",
      name: "Ferrofin",
      created: true,
      outcome: "needs_secrets",
      page: "/marketplace/bot-mcp-01kabc",
      message: "Ferrofin is in the Marketplace. It needs its key before Atlas can use it.",
      secrets: [{ name: "FERROFIN_KEY", label: "Ferrofin API key" }],
    });
    renderWithProviders(<ToolCall view={v} ctx={ctx} />);
    const link = await screen.findByRole("link", { name: "Add the key in Marketplace" });
    expect(link.getAttribute("href")).toBe("/marketplace/bot-mcp-01kabc?install=true");
    expect(screen.getByText("Ferrofin is in the Marketplace. It needs its key before Atlas can use it.")).toBeTruthy();
    expect(screen.getByText("Needs a key")).toBeTruthy();
    expect(screen.getByText(/It needs Ferrofin API key\. Enter it on the Marketplace page/)).toBeTruthy();
  });

  it("links to the item once installed", async () => {
    const v = done("install_marketplace_item", { item: "weather" }, {
      id: "weather",
      name: "Weather",
      type: "mcp",
      outcome: "installed",
      page: "/marketplace/weather",
      message: "Weather is installed on Atlas.",
    });
    renderWithProviders(<ToolCall view={v} ctx={ctx} />);
    const link = await screen.findByRole("link", { name: "Open Weather in Marketplace" });
    expect(link.getAttribute("href")).toBe("/marketplace/weather");
    expect(screen.getByText("Installed")).toBeTruthy();
    expect(screen.getByText("Tool server")).toBeTruthy();
    expect(screen.getByText("Weather is installed on Atlas.")).toBeTruthy();
  });

  it("falls back to the plain block for an answer it does not understand", async () => {
    renderWithProviders(<ToolCall view={done("install_marketplace_item", { item: "weather" }, { ok: true })} ctx={ctx} />);
    expect(await screen.findByRole("region", { name: "Tool call: install_marketplace_item" })).toBeTruthy();
  });

  it("says plainly when it was denied or failed", async () => {
    const denied = view({ type: "tool-register_mcp_server", toolCallId: "t4", state: "output-denied", input: { name: "Ferrofin" }, approval: { id: "ap4", approved: false } });
    const { unmount } = renderWithProviders(<ToolCall view={denied} ctx={ctx} />);
    expect((await screen.findByRole("note")).textContent).toBe("Didn't connect Ferrofin to Atlas");
    unmount();
    const failed = view({ type: "tool-install_marketplace_item", toolCallId: "t5", state: "output-error", input: { item: "Nope" }, errorText: "No item is called Nope." });
    renderWithProviders(<ToolCall view={failed} ctx={ctx} />);
    expect((await screen.findByRole("note")).textContent).toBe("Couldn't install Nope on Atlas: No item is called Nope.");
  });

  it("shows a new webhook's address with a copy button", async () => {
    const v = done("create_webhook", { name: "Deploys" }, { id: "wh_1", name: "Deploys", created: true, url: "https://botyard.example/hooks/wh_1", page: "/webhooks/wh_1" });
    renderWithProviders(<ToolCall view={v} ctx={ctx} />);
    expect((await screen.findByLabelText("Webhook address")).textContent).toBe("https://botyard.example/hooks/wh_1");
    expect(screen.getByRole("button", { name: "Copy webhook address" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Deploys" }).getAttribute("href")).toBe("/webhooks/wh_1");
  });
});

describe("lookups", () => {
  it("lists what a Marketplace search found, collapsed until asked", async () => {
    const v = view({
      type: "tool-find_marketplace_items",
      toolCallId: "t6",
      state: "output-available",
      input: { query: "weather", type: "mcp" },
      output: {
        items: [
          { id: "weather", name: "Weather", type: "mcp", publisher: "Botyard", description: "Forecasts.", onThisBot: true, needsSecrets: [] },
          { id: "storm", name: "Storm", type: "mcp", publisher: "Acme", description: "Alerts.", onThisBot: false, needsSecrets: ["Storm token"] },
        ],
        more: true,
      },
    });
    renderWithProviders(<ToolCall view={v} ctx={ctx} />);
    const block = await screen.findByRole("region", { name: "Tool call: search Marketplace" });
    expect(block.textContent).toContain("Searched Marketplace for “weather”");
    expect(block.textContent).toContain("2+ found");
    expect(within(block).queryByRole("link")).toBeNull();
    await userEvent.click(within(block).getByRole("button", { name: "Expand" }));
    expect(within(block).getByRole("link", { name: "Storm" }).getAttribute("href")).toBe("/marketplace/storm");
    expect(within(block).getByText("On Atlas")).toBeTruthy();
    expect(within(block).getByText("Needs Storm token")).toBeTruthy();
    expect(within(block).getByText(/More items match/)).toBeTruthy();
  });

  it("summarises what the bot has and links each one", async () => {
    const v = view({
      type: "tool-list_integrations",
      toolCallId: "t7",
      state: "output-available",
      input: {},
      output: {
        skills: [{ itemId: "bot-skill-1", name: "Weekly report", description: "Writes the weekly report." }],
        mcpServers: [{ itemId: "bot-mcp-1", name: "Ferrofin", address: "https://mcp.ferrofin.example" }],
        routines: [{ id: "rt_1", name: "Digest", enabled: false, schedule: "0 9 * * *", page: "/routines/rt_1" }],
        webhooks: [],
      },
    });
    renderWithProviders(<ToolCall view={v} ctx={ctx} />);
    const block = await screen.findByRole("region", { name: "Tool call: list Atlas's skills and tools" });
    expect(block.textContent).toContain("Checked Atlas's skills and tools");
    expect(block.textContent).toContain("1 skill, 1 tool server, 1 routine, 0 webhooks");
    await userEvent.click(within(block).getByRole("button", { name: "Expand" }));
    expect(within(block).getByRole("link", { name: "Weekly report" }).getAttribute("href")).toBe("/marketplace/bot-skill-1");
    expect(within(block).getByRole("link", { name: "Digest" }).getAttribute("href")).toBe("/routines/rt_1");
    expect(within(block).getByText("Off")).toBeTruthy();
    expect(within(block).getByText("No webhooks.")).toBeTruthy();
  });
});

describe("appPage", () => {
  it("links only the app's own pages", () => {
    expect(appPage("/marketplace/bot-mcp-01k")).toEqual({ to: "/marketplace/$itemId", itemId: "bot-mcp-01k" });
    expect(appPage("/webhooks/wh_1")).toEqual({ to: "/webhooks/$endpointId", endpointId: "wh_1" });
    for (const bad of ["javascript:alert(1)", "//evil.example/marketplace/x", "https://evil.example/marketplace/x", "/settings", "/marketplace/a/b", "/marketplace/%E0%A4%A", 5]) {
      expect(appPage(bad)).toBeNull();
    }
  });

  it("uses the item's own page when the server names none", () => {
    expect(parseIntegrationOutcome({ id: "weather", outcome: "installed" })?.page).toEqual({ to: "/marketplace/$itemId", itemId: "weather" });
    expect(parseIntegrationOutcome({ id: "weather", outcome: "done" })).toBeNull();
  });
});
