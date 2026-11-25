import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAuthDeepLink } from "./native.ts";
import { beginSsoFlow, challengeFor, hasPendingSsoFlow, sha256, SSO_FLOW_MAX_AGE_MS, takeSsoFlow } from "./sso.ts";

afterEach(() => {
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

describe("sha256 fallback (the desktop app has no WebCrypto digest)", () => {
  it.each(["", "abc", "a".repeat(55), "a".repeat(56), "a".repeat(64), "x".repeat(1000), "ünïcødé ✓"])("matches node for %j", (text) => {
    const bytes = new TextEncoder().encode(text);
    expect(hex(sha256(bytes))).toBe(createHash("sha256").update(bytes).digest("hex"));
  });

  it("gives the same challenge with and without WebCrypto", async () => {
    const verifier = "v".repeat(43);
    const expected = createHash("sha256").update(verifier).digest("base64url");
    expect(await challengeFor(verifier)).toBe(expected);
    vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    expect(await challengeFor(verifier)).toBe(expected);
  });
});

describe("pending flow", () => {
  it("keeps a fresh verifier per flow and hands it out once", async () => {
    await beginSsoFlow("/chats/c1");
    const a = takeSsoFlow();
    expect(a?.redirect).toBe("/chats/c1");
    expect(a?.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(takeSsoFlow()).toBeNull();
    await beginSsoFlow("/chats");
    expect(takeSsoFlow()?.verifier).not.toBe(a?.verifier);
  });

  it("forgets a flow that was never finished", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    await beginSsoFlow("/chats");
    vi.setSystemTime(1_000_000 + SSO_FLOW_MAX_AGE_MS + 1);
    expect(hasPendingSsoFlow()).toBe(false);
  });

  it("never redirects off the app after signing in", async () => {
    await beginSsoFlow("//evil.example.com/x");
    expect(takeSsoFlow()?.redirect).toBe("/chats");
  });
});

describe("parseAuthDeepLink (mobile appUrlOpen)", () => {
  it("reads a code or a failure", () => {
    expect(parseAuthDeepLink("botyard://auth?code=abcDEF123_-xyz")).toEqual({ code: "abcDEF123_-xyz" });
    expect(parseAuthDeepLink("botyard://auth/?code=abcDEF123_-xyz")).toEqual({ code: "abcDEF123_-xyz" });
    expect(parseAuthDeepLink("botyard://auth?authError=sso_cancelled")).toEqual({ authError: "sso_cancelled" });
  });
  it.each([
    "botyard://auth",
    "botyard://auth?code=short",
    "botyard://auth?code=abc12345&next=//evil",
    "botyard://auth?code=abc12345&code=def67890",
    "botyard://auth?authError=Not%20a%20code",
    "botyard://user@auth?code=abc12345",
    "botyard://auth/x?code=abc12345",
    "botyard://chats?code=abc12345",
    "https://auth?code=abc12345",
  ])("ignores %s", (url) => expect(parseAuthDeepLink(url)).toBeNull());
});
