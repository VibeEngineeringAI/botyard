import { afterEach, describe, expect, it, vi } from "vitest";
import { preparePicture } from "./picture.ts";

afterEach(() => vi.unstubAllGlobals());

describe("preparePicture", () => {
  it("stops after decoding when the session that picked the file has ended", async () => {
    const close = vi.fn();
    let decoded!: (bitmap: unknown) => void;
    vi.stubGlobal("createImageBitmap", () => new Promise((resolve) => (decoded = resolve)));
    const ended = new AbortController();
    const prepared = preparePicture(new Blob([new Uint8Array([1])]), ended.signal);
    ended.abort(new DOMException("The session changed.", "AbortError"));
    decoded({ width: 10, height: 10, close });
    await expect(prepared).rejects.toMatchObject({ name: "AbortError" });
    // The decoded image is still released.
    expect(close).toHaveBeenCalled();
  });

  it("does not start for a session that has already ended", async () => {
    const decode = vi.fn();
    vi.stubGlobal("createImageBitmap", decode);
    await expect(preparePicture(new Blob([]), AbortSignal.abort())).rejects.toBeDefined();
    expect(decode).not.toHaveBeenCalled();
  });
});
