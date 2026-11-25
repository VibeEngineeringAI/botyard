import { expectTypeOf, it } from "vitest";
import type { Conversation } from "@botyard/core";
import { api } from "../../lib/api.ts";

it("accepts each documented conversation kind in the list filter", () => {
  type Filter = NonNullable<Parameters<typeof api.conversations.list>[0]>;
  expectTypeOf<Conversation["kind"]>().toExtend<NonNullable<Filter["kind"]>>();
});
