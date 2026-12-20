import { describe, expect, it } from "vitest";
import { ConditionFailedError, MemoryDocumentStore, MemoryObjectStore, type ObjectStore } from "@botyard/core";
import { describeDocumentStore, describeObjectStore } from "@botyard/core/testing";
import { Faults, faultyDocumentStore, faultyObjectStore, InjectedFault } from "./index.ts";

// With no faults set, the wrappers are invisible: they pass the storage contract.
describeDocumentStore("faulty wrapper, no faults", async ({ now }) => faultyDocumentStore(new MemoryDocumentStore({ now }), new Faults()));
describeObjectStore("faulty wrapper, no faults", async ({ now }) => faultyObjectStore(new MemoryObjectStore({ now }), new Faults()));

const bytes = (s: string) => new TextEncoder().encode(s);

describe("Faults", () => {
  it("fail changes nothing, ambiguous changes and throws, times lapses", async () => {
    const faults = new Faults();
    const objects = faultyObjectStore(new MemoryObjectStore(), faults);
    faults.inject("objects.put", { mode: "fail", times: 1 });
    await expect(objects.put("k", bytes("one"))).rejects.toBeInstanceOf(InjectedFault);
    expect(await objects.head("k")).toBeNull();
    faults.inject("objects.put", "ambiguous");
    await expect(objects.put("k", bytes("two"))).rejects.toBeInstanceOf(InjectedFault);
    expect(new TextDecoder().decode(await (await objects.get("k"))!.bytes())).toBe("two");
    faults.clear();
    await objects.put("k", bytes("three"));
    expect(faults.calls.map((c) => c.outcome)).toEqual(["fail", "ok", "ambiguous", "ok", "ok"]);
    expect(faults.count("objects.put")).toBe(3);
  });

  it("matches keys and hangs until released", async () => {
    const faults = new Faults();
    const docs = faultyDocumentStore(new MemoryDocumentStore(), faults);
    faults.inject("docs.put", { mode: "hang", match: (key: string) => key.startsWith("p1 ") });
    await docs.put("p2", "s", { ok: true });
    const hung = docs.put("p1", "s", { ok: true });
    await Promise.resolve();
    expect(faults.hanging).toBe(1);
    faults.release();
    await expect(hung).rejects.toBeInstanceOf(InjectedFault);
    expect(await docs.get("p1", "s")).toBeNull();
  });

  it("cancels the body of a rejected streamed put", async () => {
    const faults = new Faults().inject("objects.put", "fail");
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ pull: (c) => c.enqueue(bytes("x")), cancel: () => void (cancelled = true) });
    await expect(faultyObjectStore(new MemoryObjectStore(), faults).put("k", body)).rejects.toBeInstanceOf(InjectedFault);
    expect(cancelled).toBe(true);
  });

  it("pauses a call to force an interleaving", async () => {
    const faults = new Faults();
    const docs = faultyDocumentStore(new MemoryDocumentStore(), faults);
    const gate = faults.pause("docs.put");
    const first = docs.put("p", "s", { who: "first" });
    await gate.reached;
    await docs.put("p", "s", { who: "second" });
    gate.open();
    await first;
    expect((await docs.get<{ who: string }>("p", "s"))!.data.who).toBe("first");
  });

  it("treats times: 0 as affecting zero calls and rejects invalid times", async () => {
    const faults = new Faults();
    const docs = faultyDocumentStore(new MemoryDocumentStore(), faults);
    faults.inject("docs.put", { mode: "fail", times: 0 });
    await expect(docs.put("p", "s", { ok: true })).resolves.toMatchObject({ data: { ok: true } });
    expect(() => faults.inject("docs.put", { mode: "fail", times: -1 })).toThrow(RangeError);
    expect(() => faults.inject("docs.put", { mode: "fail", times: 1.5 })).toThrow(RangeError);
  });

  it("logs error outcome when the underlying call throws under an ambiguous fault", async () => {
    const faults = new Faults();
    const docs = faultyDocumentStore(new MemoryDocumentStore(), faults);
    faults.inject("docs.put", "ambiguous");
    await expect(docs.put("p", "missing", { v: 1 }, { condition: "exists" })).rejects.toBeInstanceOf(ConditionFailedError);
    expect(faults.calls.at(-1)).toEqual({ op: "docs.put", key: "p missing", outcome: "error" });
    expect(faults.count("docs.put", "ambiguous")).toBe(0);
  });

  it("does not cancel a streamed put body while hung until release() is called", async () => {
    const faults = new Faults().inject("objects.put", "hang");
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ pull: (c) => c.enqueue(bytes("x")), cancel: () => void (cancelled = true) });
    const pending = faultyObjectStore(new MemoryObjectStore(), faults).put("k", body);
    await Promise.resolve();
    expect(faults.hanging).toBe(1);
    expect(cancelled).toBe(false);
    faults.release();
    await expect(pending).rejects.toBeInstanceOf(InjectedFault);
    expect(cancelled).toBe(true);
  });

  it("cancels the returned ReadableStream when an ambiguous fault discards objects.get", async () => {
    const faults = new Faults();
    const base = new MemoryObjectStore();
    await base.put("k", bytes("payload"));
    let cancelled = false;
    const inner: ObjectStore = {
      ...base,
      put: (k, b, o) => base.put(k, b, o),
      head: (k) => base.head(k),
      delete: (k) => base.delete(k),
      list: (p, o) => base.list(p, o),
      signedUrl: () => base.signedUrl(),
      ping: () => base.ping(),
      close: () => base.close(),
      get: async (k) => {
        const res = await base.get(k);
        if (!res) return null;
        const data = await res.bytes();
        return {
          ...res,
          body: new ReadableStream<Uint8Array>({
            start(c) { c.enqueue(data); },
            cancel() { cancelled = true; },
          }),
        };
      },
    };
    const objects = faultyObjectStore(inner, faults);
    faults.inject("objects.get", "ambiguous");
    await expect(objects.get("k")).rejects.toBeInstanceOf(InjectedFault);
    expect(cancelled).toBe(true);
  });

  it("clear('') does not wipe unrelated ops and pause combines cleanly with faults", async () => {
    const faults = new Faults();
    const docs = faultyDocumentStore(new MemoryDocumentStore(), faults);
    faults.inject("docs.put", "fail");
    faults.clear("");
    await expect(docs.put("p", "s", { v: 1 })).rejects.toBeInstanceOf(InjectedFault);

    faults.clear();
    const gate = faults.pause("docs.put");
    const paused = docs.put("p", "1", { v: 1 });
    await gate.reached;
    faults.inject("docs.put", { mode: "fail", times: 1 });
    gate.open();
    await expect(paused).rejects.toBeInstanceOf(InjectedFault);
    await expect(docs.put("p", "2", { v: 2 })).resolves.toMatchObject({ data: { v: 2 } });
  });
});
