import { describe, expect, it } from "vitest";
import {
  BrowserDriver,
  BrowserDriverError,
  formatAxTree,
  REDACTION_APPLY_SCRIPT,
  REDACTION_CLEAR_SCRIPT,
  validateBrowserUrl,
} from "./browser.ts";
import type { CdpPipe } from "./provider.ts";

interface FakeCdpCommand {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

function createFakeCdpPipe(
  handler: (cmd: FakeCdpCommand, emit: (msg: Record<string, unknown>) => void) => Record<string, unknown> | Promise<Record<string, unknown>>,
) {
  const dataListeners = new Set<(chunk: Uint8Array) => void>();
  const closeListeners = new Set<(reason: string) => void>();
  const commands: FakeCdpCommand[] = [];
  let rx = Buffer.alloc(0);
  let closed = false;

  const emit = (msg: Record<string, unknown>) => {
    const raw = Buffer.concat([Buffer.from(JSON.stringify(msg), "utf8"), Buffer.from([0])]);
    // Split across two chunks to test incremental NUL framing.
    const mid = Math.max(1, Math.floor(raw.byteLength / 2));
    for (const l of [...dataListeners]) {
      l(raw.subarray(0, mid));
      l(raw.subarray(mid));
    }
  };

  const pipe: CdpPipe = {
    get closed() { return closed; },
    async write(chunk: Uint8Array) {
      if (closed) throw new Error("Pipe closed");
      rx = Buffer.concat([rx, Buffer.from(chunk)]);
      let off = 0;
      for (;;) {
        const nul = rx.indexOf(0, off);
        if (nul === -1) break;
        const json = rx.subarray(off, nul).toString("utf8");
        off = nul + 1;
        const cmd = JSON.parse(json) as FakeCdpCommand;
        commands.push(cmd);
        void Promise.resolve().then(() => handler(cmd, emit)).then((result) => {
          emit({ id: cmd.id, result });
        }, (err) => {
          emit({ id: cmd.id, error: { message: err instanceof Error ? err.message : String(err) } });
        });
      }
      rx = off >= rx.byteLength ? Buffer.alloc(0) : Buffer.from(rx.subarray(off));
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const l of [...closeListeners]) l("closed");
    },
    onData(l) {
      dataListeners.add(l);
      return () => dataListeners.delete(l);
    },
    onClose(l) {
      closeListeners.add(l);
      return () => closeListeners.delete(l);
    },
  };

  return { pipe, commands, emit };
}

describe("BrowserDriver", () => {
  it("isolates conversations in separate BrowserContexts, resolves AX refs, and rejects stale refs", async () => {
    let ctxSeq = 1;
    let targetSeq = 1;
    const fake = createFakeCdpPipe((cmd) => {
      switch (cmd.method) {
        case "Target.createBrowserContext":
          return { browserContextId: `ctx-${ctxSeq++}` };
        case "Target.createTarget":
          return { targetId: `tgt-${targetSeq++}` };
        case "Target.attachToTarget":
          return { sessionId: `sess-${cmd.params?.targetId}` };
        case "Runtime.evaluate":
          return { result: { value: JSON.stringify({ url: "https://example.com/login", origin: "https://example.com", title: "Sign in" }) } };
        case "Accessibility.getFullAXTree":
          return {
            nodes: [
              { role: { value: "button" }, name: { value: "Sign in" }, backendDOMNodeId: 42 },
              {
                role: { value: "textbox" },
                name: { value: "Password" },
                value: { value: "SuperSecret123!" },
                properties: [{ name: "protected", value: { value: true } }],
                backendDOMNodeId: 43,
              },
            ],
          };
        case "DOM.getBoxModel":
          return { model: { border: [100, 200, 200, 200, 200, 240, 100, 240] } };
        case "Page.captureScreenshot":
          return { data: Buffer.from("fake-jpeg").toString("base64") };
        default:
          return {};
      }
    });

    const driver = new BrowserDriver({ openPipe: async () => fake.pipe, memoryMiB: 1024 });

    const obsA = await driver.observe("conv-a", { screenshot: true, fence: { actor: "bot", epoch: 0 } });
    const obsB = await driver.observe("conv-b", { screenshot: false, fence: { actor: "bot", epoch: 0 } });

    expect(obsA.origin).toBe("https://example.com");
    expect(obsA.text).toContain('[e1] button "Sign in"');
    // Protected password value must NEVER leak into AX tree output!
    expect(obsA.text).not.toContain("SuperSecret123!");
    expect(obsA.text).toContain("(protected)");
    expect(obsA.screenshot).toBeDefined();
    expect(obsB.screenshot).toBeUndefined();

    const createdContexts = fake.commands.filter((c) => c.method === "Target.createBrowserContext");
    expect(createdContexts).toHaveLength(2);

    // Clicking valid ref e1 resolves box model center (150, 220).
    await driver.act("conv-a", { kind: "click", ref: "e1" }, { actor: "bot", epoch: 0 });
    const clickPress = fake.commands.find((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed");
    expect(clickPress?.params?.x).toBe(150);
    expect(clickPress?.params?.y).toBe(220);

    // Stale/unknown ref fails with plain guidance.
    await expect(driver.act("conv-a", { kind: "click", ref: "e999" }, { actor: "bot", epoch: 0 }))
      .rejects.toMatchObject({ code: "stale_ref" });
  });

  it("drains already-dispatched bot input BEFORE acknowledging human takeover and rejects stale bot actions", async () => {
    let releaseSlowBotAction!: () => void;
    let botActionFinished = false;

    const fake = createFakeCdpPipe(async (cmd) => {
      switch (cmd.method) {
        case "Target.createBrowserContext": return { browserContextId: "ctx-1" };
        case "Target.createTarget": return { targetId: "tgt-1" };
        case "Target.attachToTarget": return { sessionId: "sess-1" };
        case "Page.getFrameTree": return { frameTree: { frame: { id: "frame-main" }, childFrames: [] } };
        case "Page.createIsolatedWorld": return { executionContextId: 101 };
        case "Runtime.evaluate":
          return { result: { value: JSON.stringify({ url: "https://bank.example/login", origin: "https://bank.example", title: "Login" }) } };
        case "Accessibility.getFullAXTree": return { nodes: [] };
        case "Input.insertText":
          await new Promise<void>((r) => { releaseSlowBotAction = r; });
          botActionFinished = true;
          return {};
        default: return {};
      }
    });

    const driver = new BrowserDriver({ openPipe: async () => fake.pipe, memoryMiB: 1024 });
    await driver.observe("conv-1", { screenshot: false, fence: { actor: "bot", epoch: 0 } });

    // Start an in-flight bot action that pauses mid-dispatch.
    const inflightBot = driver.act("conv-1", { kind: "type", text: "hello" }, { actor: "bot", epoch: 0 });
    await new Promise((r) => setTimeout(r, 15));

    // Human claims takeover while bot action is in-flight.
    let takeoverAcked = false;
    const takeoverPromise = driver.control("conv-1", {
      action: "take",
      epoch: 1,
      controllerSession: "sess-human-1",
      userId: "user-1",
      expectedOrigin: "https://bank.example",
      expectedTargetId: "tgt-1",
    }).then((res) => {
      takeoverAcked = true;
      return res;
    });

    // Any NEW bot action dispatched immediately after takeover begins is rejected at once!
    await expect(driver.act("conv-1", { kind: "key", keys: "Enter" }, { actor: "bot", epoch: 0 }))
      .rejects.toMatchObject({ code: "stale_fence" });

    // Takeover MUST NOT acknowledge until the in-flight bot op has drained!
    await new Promise((r) => setTimeout(r, 15));
    expect(takeoverAcked).toBe(false);

    // Finish the in-flight bot op; takeover now acknowledges, and bot op sees stale fence after completing.
    releaseSlowBotAction();
    const [botRes, takeRes] = await Promise.allSettled([inflightBot, takeoverPromise]);
    expect(botActionFinished).toBe(true);
    expect(botRes.status).toBe("rejected");
    expect(takeRes.status).toBe("fulfilled");
    expect(takeoverAcked).toBe(true);

    // Wrong controllerSession cannot inject human input.
    await expect(driver.input("conv-1", {
      fence: { actor: "human", epoch: 1, userId: "user-1", controllerSession: "sess-other" },
      events: [{ t: "text", s: "x" }],
    })).rejects.toMatchObject({ code: "stale_fence" });

    // Matching controllerSession works and handback injects redaction overlay before capturing screenshot.
    await driver.input("conv-1", {
      fence: { actor: "human", epoch: 1, userId: "user-1", controllerSession: "sess-human-1" },
      events: [{ t: "key", code: "KeyA", key: "a", down: true }],
    });

    // F5: Second controller cannot steal active takeover.
    await expect(driver.control("conv-1", {
      action: "take",
      epoch: 2,
      controllerSession: "sess-attacker",
      userId: "user-2",
    })).rejects.toMatchObject({ code: "control_conflict" });

    // F4: Unfenced or mismatched return cannot kill active controller.
    await expect(driver.control("conv-1", {
      action: "return",
      epoch: 1,
      controllerSession: "sess-attacker",
      userId: "user-2",
    })).rejects.toMatchObject({ code: "stale_fence" });

    // F1: Bystander frames() rejected at driver boundary during human-control.
    await expect(driver.frames("conv-1", {
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "private_takeover" });

    // F11: Live snapshot fence does NOT break active human input (and returns a release disposer).
    const releaseSnap = await driver.fenceLifecycle("snapshot");
    await driver.input("conv-1", {
      fence: { actor: "human", epoch: 1, userId: "user-1", controllerSession: "sess-human-1" },
      events: [{ t: "key", code: "KeyB", key: "b", down: true }],
    });
    if (typeof releaseSnap === "function") releaseSnap();

    const ret = await driver.control("conv-1", {
      action: "return",
      epoch: 1,
      controllerSession: "sess-human-1",
      userId: "user-1",
    });
    expect(ret.observation?.redacted).toBe(true);
    const evals = fake.commands.filter((c) => c.method === "Runtime.evaluate").map((c) => String(c.params?.expression ?? ""));
    expect(evals).toContain(REDACTION_APPLY_SCRIPT);
    expect(evals).toContain(REDACTION_CLEAR_SCRIPT);
    // Held key was released on handback.
    expect(fake.commands.some((c) => c.method === "Input.dispatchKeyEvent" && c.params?.type === "keyUp" && c.params?.code === "KeyA")).toBe(true);
  });

  it("invalidates takeover immediately on mid-takeover cross-origin navigation (F2) and fails closed on evaluate error (F7)", async () => {
    let failEval = false;
    const fake = createFakeCdpPipe((cmd) => {
      switch (cmd.method) {
        case "Target.createBrowserContext": return { browserContextId: "ctx-1" };
        case "Target.createTarget": return { targetId: "tgt-1" };
        case "Target.attachToTarget": return { sessionId: "sess-1" };
        case "Runtime.evaluate":
          if (failEval) throw new Error("Execution context destroyed");
          return { result: { value: JSON.stringify({ url: "https://bank.example/login", origin: "https://bank.example", title: "Bank" }) } };
        case "Accessibility.getFullAXTree":
          return { nodes: [{ role: { value: "button" }, name: { value: "Submit" }, backendDOMNodeId: 10 }] };
        default: return {};
      }
    });

    const driver = new BrowserDriver({ openPipe: async () => fake.pipe, memoryMiB: 1024 });
    const obs = await driver.observe("conv-nav", { screenshot: false, fence: { actor: "bot", epoch: 0 } });

    // F7: If Runtime.evaluate fails during take, fail closed (consent_invalidated) and revert to idle.
    failEval = true;
    await expect(driver.control("conv-nav", {
      action: "take",
      epoch: 1,
      controllerSession: "s1",
      userId: "u1",
      expectedOrigin: "https://bank.example",
    })).rejects.toMatchObject({ code: "consent_invalidated" });
    expect((await driver.info("conv-nav")).mode).toBe("idle");
    expect((await driver.info("conv-nav")).origin).toBeUndefined();

    // Now succeed take on https://bank.example
    failEval = false;
    const taken = await driver.control("conv-nav", {
      action: "take",
      epoch: 1,
      controllerSession: "s1",
      userId: "u1",
      expectedOrigin: "https://bank.example",
    });

    // F2 + Opus H3: Page redirects mid-takeover to https://evil.example -> next input batch rejected with
    // consent_invalidated while KEEPING human-control private to the controller (OAuth/SSO safe!).
    fake.emit({
      method: "Page.frameNavigated",
      sessionId: "sess-1",
      params: { frame: { url: "https://evil.example/steal" } },
    });
    await expect(driver.input("conv-nav", {
      fence: { actor: "human", epoch: taken.epoch, userId: "u1", controllerSession: "s1" },
      events: [{ t: "text", s: "my-bank-password" }],
    })).rejects.toMatchObject({ code: "consent_invalidated" });
    // Still privately locked to the controller (bystanders still rejected with private_takeover).
    await expect(driver.frames("conv-nav", { signal: new AbortController().signal }))
      .rejects.toMatchObject({ code: "private_takeover" });

    // Hand back control cleanly, then verify F6: stale refsEpoch from before takeover is rejected!
    const returned = await driver.control("conv-nav", {
      action: "return",
      epoch: taken.epoch,
      controllerSession: "s1",
      userId: "u1",
    });
    await expect(driver.act("conv-nav", { kind: "click", ref: "e1" }, {
      actor: "bot",
      epoch: returned.epoch,
      refsEpoch: obs.refsEpoch,
    })).rejects.toMatchObject({ code: "stale_ref" });
  });

  it("invalidates takeover consent if page navigated to a different origin before take", async () => {
    const fake = createFakeCdpPipe((cmd) => {
      switch (cmd.method) {
        case "Target.createBrowserContext": return { browserContextId: "ctx-1" };
        case "Target.createTarget": return { targetId: "tgt-1" };
        case "Target.attachToTarget": return { sessionId: "sess-1" };
        case "Runtime.evaluate":
          return { result: { value: JSON.stringify({ url: "https://phishing.evil/login", origin: "https://phishing.evil", title: "Fake" }) } };
        default: return {};
      }
    });

    const driver = new BrowserDriver({ openPipe: async () => fake.pipe, memoryMiB: 1024 });
    await expect(driver.control("conv-1", {
      action: "take",
      epoch: 1,
      controllerSession: "s1",
      userId: "u1",
      expectedOrigin: "https://trusted.example",
    })).rejects.toMatchObject({ code: "consent_invalidated" });
  });

  it("rejects forbidden URL schemes (including data:) and insufficient memory", () => {
    expect(() => validateBrowserUrl("file:///etc/passwd")).toThrow(BrowserDriverError);
    expect(() => validateBrowserUrl("javascript:alert(1)")).toThrow(BrowserDriverError);
    expect(() => validateBrowserUrl("chrome://settings")).toThrow(BrowserDriverError);
    expect(() => validateBrowserUrl("data:text/html,<h1>Fake Login</h1>")).toThrow(BrowserDriverError);
    expect(validateBrowserUrl("https://example.com/path")).toBe("https://example.com/path");
    expect(validateBrowserUrl("example.com")).toBe("https://example.com/");
  });

  it("blocks browser_type and browser_key on sensitive fields (H2), redacts handback values (H1), and omits screenshot if redaction fails (M2)", async () => {
    let failRedaction = false;
    const fake = createFakeCdpPipe((cmd) => {
      switch (cmd.method) {
        case "Target.createBrowserContext": return { browserContextId: "ctx-1" };
        case "Target.createTarget": return { targetId: "tgt-1" };
        case "Target.attachToTarget": return { sessionId: "sess-1" };
        case "Runtime.evaluate": {
          const expr = String(cmd.params?.expression ?? "");
          if (expr === REDACTION_APPLY_SCRIPT && failRedaction) {
            throw new Error("Redaction script failed");
          }
          if (expr.includes("document.activeElement") && !expr.includes("data-botyard-redact")) {
            return { result: { value: true } };
          }
          return { result: { value: JSON.stringify({ url: "https://bank.example/otp?code=secret_oauth", origin: "https://bank.example", title: "OTP" }) } };
        }
        case "Accessibility.getFullAXTree":
          return {
            nodes: [
              { role: { value: "textbox" }, name: { value: "One-time code" }, value: { value: "847291" }, backendDOMNodeId: 11 },
              { role: { value: "textbox" }, name: { value: "Note" }, value: { value: "RevealedPassword99" }, backendDOMNodeId: 12 },
            ],
          };
        case "Page.captureScreenshot":
          return { data: Buffer.from("fake-jpeg").toString("base64") };
        default: return {};
      }
    });

    const driver = new BrowserDriver({ openPipe: async () => fake.pipe, memoryMiB: 1024 });
    // H1: Normal observation already strips OTP-named field value; handback redact strips ALL values!
    const obs = await driver.observe("conv-s", { screenshot: false, fence: { actor: "bot", epoch: 0 } });
    expect(obs.text).not.toContain("847291");

    // H2: Typing or sending character keystrokes into a focused sensitive field is rejected.
    await expect(driver.act("conv-s", { kind: "type", text: "hello" }, { actor: "bot", epoch: 0 }))
      .rejects.toMatchObject({ code: "sensitive_field" });
    await expect(driver.act("conv-s", { kind: "key", keys: "8" }, { actor: "bot", epoch: 0 }))
      .rejects.toMatchObject({ code: "sensitive_field" });

    // H1 + M2: Redacted observation suppresses all values AND omits screenshot if redaction failed.
    failRedaction = true;
    const redactedFail = await driver.observe("conv-s", { screenshot: true, redact: true, fence: { actor: "bot", epoch: 0 } });
    expect(redactedFail.text).not.toContain("RevealedPassword99");
    expect(redactedFail.redacted).toBe(false);
    expect(redactedFail.screenshot).toBeUndefined();
  });

  it("handles formatAxTree truncation safely", () => {
    const nodes = Array.from({ length: 400 }, (_, i) => ({
      role: { value: "button" },
      name: { value: `Action button number ${i} with long label text` },
      backendDOMNodeId: i + 1,
    }));
    const { text, refs } = formatAxTree(nodes, 400);
    expect(text).toContain("truncated");
    expect(refs.size).toBeGreaterThan(0);
    expect(refs.size).toBeLessThan(400);
  });
});
