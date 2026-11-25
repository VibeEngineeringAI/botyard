import { randomInt } from "node:crypto";
import { expect, it } from "vitest";
import { assertKey } from "@botyard/core";
import { keyId } from "./firestore.ts";

it("encodes allowed keys reversibly in byte order within the Firestore ID limit", () => {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#_-.:@/";
  const keys = [".", "..", "__reserved__", "/", "//", "a", "a/", "a/b", "z".repeat(512), ...alphabet];
  for (let i = 0; i < 2000; i++) {
    keys.push(Array.from({ length: randomInt(1, 513) }, () => alphabet[randomInt(alphabet.length)]).join(""));
  }
  for (const k of keys) {
    assertKey(k);
    const id = keyId(k);
    expect(id).toMatch(/^[0-9a-f]{2,1024}$/);
    expect(Buffer.from(id, "hex").toString()).toBe(k);
  }
  expect(keys.map(keyId).sort()).toEqual(keys.sort((a, b) => Buffer.from(a).compare(Buffer.from(b))).map(keyId));
});
