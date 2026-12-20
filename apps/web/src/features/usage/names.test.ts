import { describe, expect, it } from "vitest";
import { lookUp, nameBook } from "./names.ts";

const list = { items: [{ id: "u_1", name: "Ada" }] };

describe("lookUp", () => {
  it("names what the list names, whatever state the list is in", () => {
    expect(lookUp(nameBook(list, false, "idle"), "u_1", "Removed person")).toEqual({ label: "Ada" });
    expect(lookUp(nameBook({ ...list, cursor: "c" }, false, "idle"), "u_1", "Removed person")).toEqual({ label: "Ada" });
    expect(lookUp(nameBook(list, true, "idle"), "u_1", "Removed person")).toEqual({ label: "Ada" });
  });

  it("says an id is gone only after a whole list answered without it", () => {
    expect(lookUp(nameBook(list, false, "idle"), "u_2", "Removed person")).toEqual({ label: "Removed person" });
    expect(lookUp(nameBook({ items: [] }, false, "idle"), "u_2", "Removed person")).toEqual({ label: "Removed person" });
  });

  it("keeps the id while the list is loading, failed, or only one page of more", () => {
    expect(lookUp(nameBook(undefined, false, "fetching"), "u_2", "Removed person")).toEqual({ label: "u_2", sub: "Looking up the name…" });
    expect(lookUp(nameBook(undefined, true, "idle"), "u_2", "Removed person")).toEqual({ label: "u_2", sub: "Name not available right now" });
    // A refetch that failed leaves an older list that may predate the id.
    expect(lookUp(nameBook(list, true, "idle"), "u_2", "Removed person")).toEqual({ label: "u_2", sub: "Name not available right now" });
    expect(lookUp(nameBook({ ...list, cursor: "c" }, false, "idle"), "u_2", "Removed person")).toEqual({ label: "u_2", sub: "Name not available right now" });
  });

  it("does not trust an older list while a fresher one is on its way or waiting for the network", () => {
    expect(lookUp(nameBook(list, false, "fetching"), "u_2", "Removed person")).toEqual({ label: "u_2", sub: "Looking up the name…" });
    expect(lookUp(nameBook(undefined, false, "paused"), "u_2", "Removed person")).toEqual({ label: "u_2", sub: "Name not available right now" });
    expect(lookUp(nameBook(list, false, "paused"), "u_2", "Removed person")).toEqual({ label: "u_2", sub: "Name not available right now" });
  });
});
