import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Bot } from "@botyard/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setFetch } from "../../lib/api.ts";
import { setApiBaseUrl, setSessionToken } from "../../lib/connection.ts";
import { resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { parseSharedFile } from "./SharedFile.tsx";
import { ToolCall, type ToolContext } from "./ToolCall.tsx";
import { classifyTool, toToolView, type ToolView } from "./tools.ts";

afterEach(() => {
  resetFetch();
  setApiBaseUrl(null);
  setSessionToken(null);
  vi.restoreAllMocks();
});

const fileId = "file_01k00000000000000000000000";
const route = `/api/conversations/c_current/files/${fileId}`;
const ctx = { conversationId: "c_current", bots: new Map(), bot: { name: "Danny Go" } as Bot, computerName: "danny-01" };
const shared = (output: Record<string, unknown>, state = "output-available", extra: Record<string, unknown> = {}) => toToolView({
  type: "tool-computer_share_file", toolCallId: "call", state,
  input: { path: "/home/bot/videos/Big Buck Bunny [aqz-KE-bpKQ].mp4" }, output, ...extra,
} as never)!;
const video = { fileId, name: "Big Buck Bunny [aqz-KE-bpKQ].mp4", mediaType: "video/mp4", bytes: 50_541_363 };
const media = (tag: "video" | "audio") => document.querySelector<HTMLMediaElement>(tag);
const download = () => screen.queryByRole("link", { name: /^Download / });

/** Renders one tool call and waits for it: the test router renders after the first tick. Every state is a labelled section. */
async function show(view: ToolView, context: ToolContext = ctx) {
  const rendered = renderWithProviders(<ToolCall view={view} ctx={context} />);
  await screen.findByRole("region");
  return rendered;
}

/** Every request the page made to the server, as the test's fetch saw it. */
function server(answer: () => Response) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => answer());
  setFetch(fetch);
  return fetch;
}

it("is the tool's own kind, not a command", async () => {
  expect(classifyTool("computer_share_file", false)).toBe("shared-file");
});

describe("a finished share", () => {
  it.each(["video/mp4", "video/webm", "video/quicktime", "Video/MP4; codecs=avc1"])("plays %s inline, with its name, size and a download", async (mediaType) => {
    const fetch = server(() => new Response(null, { status: 500 }));
    await show(shared({ ...video, mediaType }));
    const player = media("video")!;
    expect(player.getAttribute("src")).toBe(route);
    expect(player.controls).toBe(true);
    expect(player.hasAttribute("playsinline")).toBe(true);
    expect(player.getAttribute("preload")).toBe("metadata");
    expect(screen.getByText(video.name)).toBeTruthy();
    expect(screen.getByText("48 MiB")).toBeTruthy();
    const link = download()!;
    expect(link.getAttribute("href")).toBe(route);
    expect(link.getAttribute("download")).toBe(video.name);
    expect(link.getAttribute("target")).toBeNull();
    // The player and the link load from the server themselves: nothing is downloaded through script.
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["audio/mpeg", "audio/mp4", "audio/ogg"])("plays %s with an audio player that loads nothing until asked", async (mediaType) => {
    await show(shared({ fileId, name: "Episode 12.mp3", mediaType, bytes: 2048 }));
    const player = media("audio")!;
    expect(player.getAttribute("src")).toBe(route);
    expect(player.controls).toBe(true);
    expect(player.getAttribute("preload")).toBe("none");
    expect(media("video")).toBeNull();
    expect(screen.getByText("Episode 12.mp3")).toBeTruthy();
    expect(screen.getByText("2.0 KiB")).toBeTruthy();
    expect(download()!.getAttribute("download")).toBe("Episode 12.mp3");
  });

  it.each(["application/pdf", "application/octet-stream", "video/x-matroska", "image/png", "text/html"])("offers %s as a download only", async (mediaType) => {
    await show(shared({ fileId, name: "report.bin", mediaType, bytes: 0 }));
    expect(document.querySelector("video, audio, img, iframe, object, embed")).toBeNull();
    expect(screen.getByText("report.bin")).toBeTruthy();
    expect(screen.getByText("0 B")).toBeTruthy();
    expect(download()!.getAttribute("href")).toBe(route);
  });

  it("names the chat it is shown in, never one named by the tool", async () => {
    await show(shared({ ...video, conversationId: "c_other", url: "https://untrusted.invalid/a.mp4" }), { ...ctx, conversationId: "c/odd id" });
    expect(media("video")!.getAttribute("src")).toBe(`/api/conversations/c%2Fodd%20id/files/${fileId}`);
  });

  it("leaves out a size the tool did not report", async () => {
    await show(shared({ ...video, bytes: "big" }));
    expect(media("video")).toBeTruthy();
    expect(screen.queryByText(/MiB|NaN/)).toBeNull();
  });

  it("shows the name as text, whatever it holds", async () => {
    const name = `<img src=x onerror="alert(1)"><script>alert(2)</script>.mp4`;
    await show(shared({ ...video, name }));
    expect(document.querySelector("img, script")).toBeNull();
    expect(screen.getByText(name).textContent).toBe(name);
    expect(download()!.getAttribute("download")).toBe(name);
    expect(media("video")!.getAttribute("src")).toBe(route);
  });
});

describe("an output that is not a shared file", () => {
  it.each([
    ["a path instead of an id", "../../../api/auth/logout"],
    ["an id that is too short", "file_01k0000000000000000000000"],
    ["an image id", "img_01k00000000000000000000000"],
    ["letters ids never use", "file_01K00000000000000000000000"],
    ["an id with a query", `${fileId}?download=1`],
    ["an address", "https://untrusted.invalid/file.mp4"],
    ["a number", 42],
    ["nothing", undefined],
  ])("builds no player and no link from %s", async (_, badId) => {
    const fetch = server(() => new Response(null, { status: 500 }));
    await show(shared({ ...video, fileId: badId }));
    expect(document.querySelector("video, audio, a")).toBeNull();
    expect(screen.getByRole("region", { name: "Tool call: computer_share_file" })).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("needs a name and a type as well", async () => {
    expect(parseSharedFile(video)).toEqual(video);
    expect(parseSharedFile({ ...video, name: "  " })).toBeNull();
    expect(parseSharedFile({ ...video, name: ["a.mp4"] })).toBeNull();
    expect(parseSharedFile({ ...video, mediaType: undefined })).toBeNull();
    expect(parseSharedFile("file")).toBeNull();
    expect(parseSharedFile(null)).toBeNull();
  });

  it("builds nothing outside a chat", async () => {
    await show(shared(video), { bots: new Map() });
    expect(document.querySelector("video, audio, a")).toBeNull();
  });
});

describe("a player that fails", () => {
  it.each([404, 403, 410])("says the file is gone after a %i and stops offering the download", async (status) => {
    const fetch = server(() => new Response(null, { status }));
    await show(shared(video));
    fireEvent.error(media("video")!);
    expect(await screen.findByText("This file is no longer available.")).toBeTruthy();
    expect(media("video")).toBeNull();
    expect(download()).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByText(video.name)).toBeTruthy();
    // One small request with the session, to learn whether the file is still there.
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(route);
    expect(new Headers(init!.headers).get("range")).toBe("bytes=0-0");
    expect(init!.credentials).toBe("include");
  });

  it.each([206, 200, 416])("keeps the download when the file is there (%i) but this browser cannot play it", async (status) => {
    server(() => new Response(null, { status }));
    await show(shared(video));
    fireEvent.error(media("video")!);
    expect(await screen.findByText("This video can't be played in this browser. Download it to watch it.")).toBeTruthy();
    expect(media("video")).toBeNull();
    expect(download()!.getAttribute("href")).toBe(route);
  });

  it("says the same for audio", async () => {
    server(() => new Response(null, { status: 206 }));
    await show(shared({ ...video, name: "talk.m4a", mediaType: "audio/mp4" }));
    fireEvent.error(media("audio")!);
    expect(await screen.findByText("This audio can't be played in this browser. Download it to listen to it.")).toBeTruthy();
    expect(download()!.getAttribute("download")).toBe("talk.m4a");
  });

  it.each([
    ["the server is unwell", () => new Response(null, { status: 503 }), 4],
    ["the server cannot be reached", () => { throw new TypeError("Failed to fetch"); }, 4],
    ["the connection dropped while playing", () => new Response(null, { status: 206 }), 2],
  ])("offers to try again when %s, and shows the player again", async (_, answer, code) => {
    server(answer);
    await show(shared(video));
    const first = media("video")!;
    Object.defineProperty(first, "error", { value: { code } });
    fireEvent.error(first);
    expect(await screen.findByText("This video could not be loaded right now.")).toBeTruthy();
    expect(download()!.getAttribute("href")).toBe(route);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(media("video")).toBeTruthy());
    expect(media("video")).not.toBe(first);
    expect(screen.queryByText("This video could not be loaded right now.")).toBeNull();
  });
});

it("offers no player or link where the session is a token a media element cannot send", async () => {
  setApiBaseUrl("https://botyard.example");
  setSessionToken("device-session");
  const fetch = server(() => new Response(null, { status: 500 }));
  await show(shared(video));
  expect(document.querySelector("video, audio, a")).toBeNull();
  expect(screen.getByText(video.name)).toBeTruthy();
  expect(screen.getByText("48 MiB")).toBeTruthy();
  expect(screen.getByText("Open this chat in a web browser to play or download this file.")).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
});

describe("a share that has not finished", () => {
  it.each(["input-streaming", "input-available"])("says the file is being copied (%s)", async (state) => {
    await show(shared(undefined as never, state));
    const block = screen.getByRole("region", { name: "Tool call: share file from danny-01" });
    expect(block.textContent).toContain("Copying Big Buck Bunny [aqz-KE-bpKQ].mp4 from Danny Go's computer…");
    expect(block.textContent).toContain("Running");
    expect(document.querySelector("video, audio, a")).toBeNull();
  });

  it("uses the name the bot chose, and does not need a path yet", async () => {
    const view = toToolView({ type: "tool-computer_share_file", toolCallId: "call", state: "input-streaming", input: { path: "/tmp/a/", name: "Holiday.mp4" } } as never)!;
    const { unmount } = await show(view);
    expect(screen.getByRole("region").textContent).toContain("Copying Holiday.mp4 from");
    unmount();
    await show({ ...view, input: { path: "/tmp/a/" } }, { bots: new Map() });
    expect(screen.getByRole("region", { name: "Tool call: share file" }).textContent).toContain("Copying file from the bot's computer…");
  });

  it("shows why a share failed, in the server's words", async () => {
    const sentence = "This conversation already holds 5120 MiB of shared files, which is its limit.";
    await show(shared(undefined as never, "output-error", { errorText: sentence }));
    const block = screen.getByRole("region", { name: "Tool call: share file from danny-01" });
    expect(block.textContent).toContain("Couldn't share Big Buck Bunny [aqz-KE-bpKQ].mp4");
    expect(block.textContent).toContain("Error");
    expect(screen.getByText(sentence)).toBeTruthy();
    expect(document.querySelector("video, audio, a")).toBeNull();
  });

  it("says a denied share did not happen", async () => {
    await show(shared(undefined as never, "output-denied"));
    expect(screen.getByRole("region").textContent).toContain("Didn't share Big Buck Bunny [aqz-KE-bpKQ].mp4");
  });
});
