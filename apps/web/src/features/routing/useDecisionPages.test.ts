import { describe, expect, it } from "vitest";
import { idTime as coreIdTime, idTimePart, newId } from "@botyard/core";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { idTime } from "./useDecisionPages.ts";

const PREFIX = "BOTYARD_WEBLOAD_IDTIME";
const CHARS = "0123456789abcdefghjkmnpqrstvwxyz_ABCXYZ-io!";

describe("idTime", () => {
  it("reads the time out of ids core makes", () => {
    expect(idTime(newId("rd", 1_765_000_000_123))).toBe(1_765_000_000_123);
    expect(idTime(`rd_${idTimePart(0)}abc`)).toBe(0);
  });

  it("agrees with core's idTime on random ids and on strings that are not ids", async () => {
    const params = simulationParams(PREFIX, { runs: 5, steps: 200 });
    await forEachSeed(PREFIX, params, (_seed, random) => {
      for (let step = 0; step < params.steps; step++) {
        const id =
          random() < 0.5
            ? newId(pickOne(random, ["rd", "msg", "a_b"]), pickInt(random, 2 ** 45))
            : Array.from({ length: pickInt(random, 40) }, () => pickOne(random, [...CHARS])).join("");
        expect(idTime(id), id).toBe(coreIdTime(id));
      }
    });
  });
});
