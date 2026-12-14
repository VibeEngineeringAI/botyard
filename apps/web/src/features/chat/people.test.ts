import { describe, expect, it } from "vitest";
import { ConversationInput } from "@botyard/core";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { isServerEmail, MAX_PEOPLE_BY_EMAIL } from "./people.ts";

const PREFIX = "BOTYARD_WEBLOAD_EMAIL";
const serverRule = ConversationInput.shape.memberEmails.unwrap();
const serverAccepts = (email: string) => serverRule.safeParse([email]).success;

// Pieces that sit near the edges of the email pattern: dots in odd places, quotes, plus signs, hyphens, digits-only TLDs.
const PIECES = ["a", "Z", "0", "9", ".", "..", "-", "_", "+", "'", "@", "@@", "example", "com", "c", "co", "x-y", "1", " ", "é", "\"", "(", "%"];

describe("isServerEmail", () => {
  it("agrees with the server's schema on edge cases", () => {
    for (const email of ["a@b", "x@y.c", "x@y.co", "sam@example.com", "first.last+tag@sub.example.org", "sam@@example.com", ".a@b.co", "a.@b.co", "a..b@c.co", "o'neil@x.io", "a@-b.co", "a@b-.co", "a@b.c0", ""]) {
      expect(isServerEmail(email), email).toBe(serverAccepts(email));
    }
  });

  it("agrees with the server's schema on random strings built from risky pieces", async () => {
    const params = simulationParams(PREFIX, { runs: 5, steps: 400 });
    await forEachSeed(PREFIX, params, (_seed, random) => {
      for (let step = 0; step < params.steps; step++) {
        const local = Array.from({ length: pickInt(random, 4) }, () => pickOne(random, PIECES)).join("");
        const domain = Array.from({ length: pickInt(random, 5) }, () => pickOne(random, PIECES)).join("");
        const email = random() < 0.8 ? `${local}@${domain}` : `${local}${domain}`;
        expect(isServerEmail(email), JSON.stringify(email)).toBe(serverAccepts(email));
      }
    });
  });

  it("caps a request at the schema's limit", () => {
    const many = Array.from({ length: MAX_PEOPLE_BY_EMAIL + 1 }, (_, i) => `p${i}@example.com`);
    expect(serverRule.safeParse(many.slice(0, MAX_PEOPLE_BY_EMAIL)).success).toBe(true);
    expect(serverRule.safeParse(many).success).toBe(false);
  });
});
