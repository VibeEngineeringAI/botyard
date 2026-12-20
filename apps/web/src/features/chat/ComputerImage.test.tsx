import { screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { setFetch } from "../../lib/api.ts";
import { setApiBaseUrl, setSessionToken } from "../../lib/connection.ts";
import { resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { ToolCall } from "./ToolCall.tsx";
import { toToolView } from "./tools.ts";

afterEach(() => {
  resetFetch();
  vi.restoreAllMocks();
});

const imageId = "img_01k00000000000000000000000";
const view = toToolView({
  type: "dynamic-tool", toolCallId: "call", toolName: "computer_show_image", state: "output-available",
  input: { path: "plot.png" }, output: { imageId, alt: "Daily run times", url: "https://untrusted.invalid/plot.png" },
})!;
const ctx = { conversationId: "c_current", bots: new Map() };

it.each(["cookie", "bearer"])("uses the current chat and %s credentials and revokes the display URL", async mode => {
  if (mode === "bearer") {
    setApiBaseUrl("https://botyard.example");
    setSessionToken("device-session");
  }
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("image bytes", { headers: { "content-type": "image/png" } }));
  setFetch(fetch);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:image-preview");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const component = renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  expect((await screen.findByRole("img", { name: "Daily run times" })).getAttribute("src")).toBe("blob:image-preview");
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe((mode === "bearer" ? "https://botyard.example" : "") + `/api/conversations/c_current/images/${imageId}`);
  expect(init!.credentials).toBe(mode === "bearer" ? "omit" : "include");
  expect(new Headers(init!.headers).get("authorization")).toBe(mode === "bearer" ? "Bearer device-session" : null);
  component.unmount();
  expect(revoke).toHaveBeenCalledWith("blob:image-preview");
});

it("shows an unavailable image when access was revoked", async () => {
  setFetch(async () => new Response(null, { status: 404 }));
  renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  expect(await screen.findByText("This image could not be loaded.")).toBeTruthy();
  expect(screen.queryByRole("img")).toBeNull();
});
