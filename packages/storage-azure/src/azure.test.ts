import { describe, expect, it } from "vitest";
import { ConditionFailedError, encodeCursor, StorageError } from "@botyard/core";
import { buildQuery, itemId } from "./cosmos.ts";
import { metadataKey, metadataName } from "./blob.ts";
import { azure } from "./common.ts";

function samples(alphabet: string, maxLength: number) {
  const values = [...alphabet, alphabet[0]!.repeat(maxLength)];
  let state = 731;
  function next() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  }
  for (let i = 0; i < 500; i++) {
    values.push(Array.from({ length: 1 + (next() % maxLength) }, () => alphabet[next() % alphabet.length]).join(""));
  }
  return values;
}
describe("Azure storage", () => {
  it("maps every generated sort key to a safe reversible Cosmos id", () => {
    for (const key of samples("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789#_-.:@/", 512)) {
      const encoded = itemId(key);
      expect(encoded).toMatch(/^[a-zA-Z0-9_-]{1,1023}$/);
      expect(Buffer.from(encoded, "base64url").toString()).toBe(key);
    }
  });
  it("maps metadata names reversibly to case-insensitive C# identifiers", () => {
    for (const key of samples("abcdefghijklmnopqrstuvwxyz0123456789-", 64)) {
      expect(metadataName(key)).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(metadataKey(metadataName(key))).toBe(key);
    }
  });
  it("binds range, prefix, clock and cursor values independently", () => {
    const spec = buildQuery(
      "p",
      { prefix: "a#", from: "a#1", to: "a#9", cursor: encodeCursor("a#7"), reverse: true, limit: 5 },
      1234,
    );
    expect(spec.query).toContain("c.sk < @after ORDER BY c.sk DESC");
    expect(Object.fromEntries(spec.parameters!.map((p) => [p.name, p.value]))).toEqual({
      "@pk": "p",
      "@prefix": "a#",
      "@end": "a#\x7f",
      "@fromKey": "a#1",
      "@toKey": "a#9",
      "@after": "a#7",
      "@count": 6,
      "@now": 1234,
    });
    expect(buildQuery("p", { cursor: encodeCursor("s") }, 0).query).toContain("c.sk > @after ORDER BY c.sk ASC");
    expect(() => buildQuery("p", { cursor: "?" }, 0)).toThrow(StorageError);
  });
  it("maps exhausted throttling and omits sensitive service error details", async () => {
    const fail = (e: unknown) =>
      azure("list blobs", async () => {
        throw e;
      });
    await expect(fail({ cause: { code: 429, message: "secret" } })).rejects.toMatchObject({
      code: "throttled",
      message: "Azure could not list blobs (HTTP 429).",
    });
    await expect(fail({ statusCode: 403 })).rejects.toBeInstanceOf(StorageError);
    const condition = new ConditionFailedError();
    await expect(fail(condition)).rejects.toBe(condition);
  });
});
