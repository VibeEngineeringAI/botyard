import { createServer, type AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createNetPolicy, filteredBackend, parseNetAllow, type NetPolicy } from "./netfilter.ts";

const none = { allowRanges: [], allowHosts: [], selfAddresses: [] };

describe("guest network policy", () => {
  const policy = createNetPolicy({ ...none, selfAddresses: ["203.0.114.7", "2a01:4f8::7"] });
  const blocked = [
    // IPv4 loopback, unspecified, private, CGNAT, link-local and the metadata address
    "127.0.0.1", "127.255.255.254", "0.0.0.0", "0.1.2.3", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.255",
    "169.254.169.254", "169.254.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.10", "192.0.0.8", "198.18.0.1",
    // multicast, reserved and broadcast
    "224.0.0.1", "239.255.255.250", "240.0.0.1", "255.255.255.255",
    // IPv6 loopback, unspecified, link-local, unique-local, multicast
    "::1", "::", "fe80::1", "febf::1", "fc00::1", "fd12:3456::1", "ff02::1", "[::1]", "fe80::1%eth0",
    // IPv4 inside IPv6: mapped (both spellings), compatible, NAT64, 6to4
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe", "::ffff:10.1.2.3", "::127.0.0.1",
    "64:ff9b::10.0.0.1", "64:ff9b::a9fe:a9fe", "2002:c0a8:0101::1", "2002:7f00:1::",
    // this server's own public addresses
    "203.0.114.7", "2a01:4f8::7", "::ffff:203.0.114.7",
    // anything that is not an address
    "localhost", "example.org", "1.2.3", "01.2.3.4", "",
  ];
  const open = ["1.1.1.1", "8.8.8.8", "93.184.215.14", "100.63.255.255", "100.128.0.0", "172.15.255.255", "172.32.0.0",
    "192.169.0.1", "169.255.0.1", "223.255.255.255", "2606:4700:4700::1111", "2a00:1450:4001::200e", "::ffff:8.8.8.8",
    "64:ff9b::8.8.8.8", "2002:0808:0808::1", "203.0.114.8"];

  it.each(blocked)("refuses %s", (address) => {
    expect(policy.check(address)).not.toBeNull();
  });
  it.each(open)("allows the public address %s", (address) => {
    expect(policy.check(address)).toBeNull();
  });

  it.each([
    ["Azure WireServer", "168.63.129.16"], ["Azure WireServer, mapped into IPv6", "::ffff:168.63.129.16"],
    ["the shared metadata address", "169.254.169.254"], ["AWS ECS credentials", "169.254.170.2"], ["Tencent metadata", "169.254.0.23"],
    ["Alibaba metadata", "100.100.100.200"], ["AWS metadata over IPv6", "fd00:ec2::254"],
  ])("refuses the cloud host service %s (%s)", (_name, address) => {
    expect(policy.check(address)).not.toBeNull();
  });
  it("leaves the Azure WireServer's neighbours open", () => {
    expect(policy.check("168.63.129.15")).toBeNull();
    expect(policy.check("168.63.129.17")).toBeNull();
  });

  it("lets an admin open specific hosts and ranges, and nothing next to them", () => {
    const { allowRanges, allowHosts } = parseNetAllow(" 192.168.1.50 , 10.20.0.0/16,fd00:1::/64, models.lan ");
    expect(allowHosts).toEqual(["models.lan"]);
    const allowed = createNetPolicy({ allowRanges, allowHosts, selfAddresses: ["192.168.1.50"] });
    expect(allowed.check("192.168.1.50")).toBeNull(); // the admin's choice wins over "this server"
    expect(allowed.check("::ffff:192.168.1.50")).toBeNull();
    expect(allowed.check("192.168.1.51")).not.toBeNull();
    expect(allowed.check("10.20.255.1")).toBeNull();
    expect(allowed.check("10.21.0.1")).not.toBeNull();
    expect(allowed.check("fd00:1::5")).toBeNull();
    expect(allowed.check("fd00:2::5")).not.toBeNull();
    // A host name opens the addresses it resolved to, and only for that name.
    expect(allowed.check("192.168.7.7")).not.toBeNull();
    allowed.noteResolved("evil.example", ["192.168.7.7"]);
    expect(allowed.check("192.168.7.7")).not.toBeNull();
    allowed.noteResolved("Models.LAN.", ["192.168.7.7"]);
    expect(allowed.check("192.168.7.7")).toBeNull();
    expect(() => parseNetAllow("10.0.0.0/33")).toThrow("BOTYARD_COMPUTER_NET_ALLOW");
    expect(() => parseNetAllow("http://x")).toThrow("BOTYARD_COMPUTER_NET_ALLOW");
    // A range wide enough to switch the filter off is refused.
    for (const broad of ["0.0.0.0/0", "::/0", "10.0.0.0/7", "fc00::/7", "0.0.0.0/1"]) {
      expect(() => parseNetAllow(broad), broad).toThrow("too broad");
    }
    expect(parseNetAllow("10.0.0.0/8,fd00:abcd::/32").allowRanges).toEqual(["10.0.0.0/8", "fd00:abcd::/32"]);
  });
});

function closeEvent(policy: NetPolicy, host: string, port: number, lookup?: (name: string) => Promise<string[]>) {
  return new Promise<{ connected: boolean; error: Error | null; data: string }>((resolve) => {
    let connected = false;
    let data = "";
    const backend = filteredBackend(policy, lookup ? { lookup } : {});
    const connection = backend.connect({ host, port }, {
      onConnect: () => { connected = true; connection.end(); },
      onData: (bytes) => { data += Buffer.from(bytes).toString(); },
      onEnd() {},
      onDrain() {},
      onClose: (error) => resolve({ connected, error, data }),
    });
  });
}

describe("filtered backend", () => {
  it("exposes neither the UDP nor the ping forwarding hook", () => {
    const backend = filteredBackend(createNetPolicy(none));
    // unkernel 0.3 only forwards guest UDP through udp(), so omitting it keeps outbound UDP blocked.
    expect(backend).not.toHaveProperty("udp");
    expect(backend).not.toHaveProperty("ping");
  });

  it("refuses a loopback listener and the guest's view of a name that points inside", async () => {
    const server = createServer((socket) => socket.end("hello"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const strict = createNetPolicy(none);
      const refused = await closeEvent(strict, "127.0.0.1", port);
      expect(refused.connected).toBe(false);
      expect(refused.error?.message).toContain("refused");

      // DNS answers for the guest leave internal addresses out; a name with only those is "not found".
      const backend = filteredBackend(strict, { lookup: async () => ["10.0.0.5", "1.1.1.1"] });
      expect(await backend.lookup("mixed.example")).toEqual(["1.1.1.1"]);
      const inside = filteredBackend(strict, { lookup: async () => ["127.0.0.1"] });
      await expect(inside.lookup("rebind.example")).rejects.toMatchObject({ code: "ENOTFOUND" });

      // A name passed to connect is resolved once and the checked address is the one used.
      let lookups = 0;
      const rebinding = async () => (lookups++ === 0 ? ["127.0.0.1"] : ["1.1.1.1"]);
      const byName = await closeEvent(strict, "rebind.example", port, rebinding);
      expect(byName.connected).toBe(false);
      expect(lookups).toBe(1);

      // With the admin's allow-list the same listener is reachable, by address and by name.
      const allowed = createNetPolicy({ ...none, allowRanges: ["127.0.0.1"] });
      expect(await closeEvent(allowed, "127.0.0.1", port)).toMatchObject({ connected: true, data: "hello" });
      lookups = 0;
      const named = await closeEvent(allowed, "model.internal", port, async () => { lookups++; return ["127.0.0.1"]; });
      expect(named).toMatchObject({ connected: true, data: "hello" });
      expect(lookups).toBe(1);
    } finally {
      server.close();
    }
  });

  it("prevents allowHosts DNS rebinding to self, loopback, or cloud metadata while allowing private LAN hosts", () => {
    const policy = createNetPolicy({
      allowRanges: [],
      allowHosts: ["partner.example"],
      selfAddresses: ["203.0.114.7", "2a01:4f8::7"],
    });
    const forbidden = [
      "203.0.114.7",
      "2a01:4f8::7",
      "127.0.0.1",
      "::1",
      "::ffff:127.0.0.1",
      "169.254.169.254",
      "::ffff:169.254.169.254",
      "168.63.129.16",
      "100.100.100.200",
      "fd00:ec2::254",
      "fe80::1",
      "0.0.0.0",
    ];
    policy.noteResolved("partner.example", [...forbidden, "192.168.50.10"]);
    for (const addr of forbidden) {
      expect(policy.check(addr), addr).not.toBeNull();
      expect(policy.allowed(addr), addr).toBe(false);
    }
    // Private RFC1918 LAN service resolved via allowHosts remains allowed.
    expect(policy.check("192.168.50.10")).toBeNull();
    expect(policy.allowed("192.168.50.10")).toBe(true);
  });

  it("expires dynamically resolved allowHosts entries after TTL and enforces LRU cap", () => {
    let clock = 1000;
    const policy = createNetPolicy(
      { allowRanges: [], allowHosts: ["svc.lan"], selfAddresses: [] },
      { resolvedTtlMs: 5000, maxResolved: 2, now: () => clock },
    );
    policy.noteResolved("svc.lan", ["10.0.0.1", "10.0.0.2"]);
    expect(policy.check("10.0.0.1")).toBeNull();
    expect(policy.check("10.0.0.2")).toBeNull();

    // Touch 10.0.0.1 so 10.0.0.2 becomes LRU, then insert 10.0.0.3.
    expect(policy.check("10.0.0.1")).toBeNull();
    policy.noteResolved("svc.lan", ["10.0.0.3"]);
    expect(policy.check("10.0.0.1")).toBeNull();
    expect(policy.check("10.0.0.3")).toBeNull();
    expect(policy.check("10.0.0.2")).not.toBeNull();

    // Advance past TTL: remaining entries expire.
    clock += 6000;
    expect(policy.check("10.0.0.1")).not.toBeNull();
    expect(policy.check("10.0.0.3")).not.toBeNull();
  });

  it("blocks Teredo, local NAT64, and IPv4-translated IPv6 transition prefixes", () => {
    const policy = createNetPolicy(none);
    const transitionAddresses = [
      "2001::1",
      "2001:0:4136:e378:8000:63bf:3fff:fdd2",
      "64:ff9b:1::10.0.0.1",
      "64:ff9b:1::8.8.8.8",
      "::ffff:0:127.0.0.1",
      "::ffff:0:169.254.169.254",
      "::ffff:0:8.8.8.8",
    ];
    for (const addr of transitionAddresses) {
      expect(policy.check(addr), addr).not.toBeNull();
    }
  });

  it("records allowHosts resolutions during direct hostname connect()", async () => {
    const policy = createNetPolicy({ allowRanges: [], allowHosts: ["models.lan"], selfAddresses: [] });
    let capturedMessage = "";
    await new Promise<void>((resolve) => {
      const backend = filteredBackend(policy, { lookup: async () => ["192.168.77.7"] });
      const conn = backend.connect({ host: "models.lan", port: 9 }, {
        onConnect() { conn.destroy(); resolve(); },
        onData() {},
        onEnd() {},
        onDrain() {},
        onClose(error) { capturedMessage = error?.message ?? ""; resolve(); },
      });
      // Give async lookup a tick, then close so we don't wait for TCP connect timeout.
      setTimeout(() => { conn.destroy(); resolve(); }, 50);
    });
    expect(policy.check("192.168.77.7")).toBeNull();
    expect(capturedMessage).not.toContain("no public address");
  });

  it("caps concurrent open sockets per VM to prevent FD exhaustion", async () => {
    const server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const policy = createNetPolicy({ ...none, allowRanges: ["127.0.0.1"] });
    const backend = filteredBackend(policy, { maxSockets: 2 });
    try {
      const openConn = () => new Promise<{ conn: ReturnType<typeof backend.connect>; error: Error | null }>((resolve) => {
        const conn = backend.connect({ host: "127.0.0.1", port }, {
          onConnect: () => resolve({ conn, error: null }),
          onData() {},
          onEnd() {},
          onDrain() {},
          onClose: (error) => resolve({ conn, error }),
        });
      });
      const first = await openConn();
      const second = await openConn();
      expect(first.error).toBeNull();
      expect(second.error).toBeNull();

      const third = await openConn();
      expect(third.error?.message).toContain("too many open connections");

      first.conn.destroy();
      await new Promise((resolve) => setTimeout(resolve, 25));
      const fourth = await openConn();
      expect(fourth.error).toBeNull();
    } finally {
      backend.close?.();
      server.close();
    }
  });

  it("reserves maxSockets slots while DNS lookup is pending and releases them on failure or handoff", async () => {
    const server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const policy = createNetPolicy({ ...none, allowRanges: ["127.0.0.1"] });

    const deferreds: { resolve: (addrs: string[]) => void; reject: (err: Error) => void }[] = [];
    const lookup = () => new Promise<string[]>((resolve, reject) => {
      deferreds.push({ resolve, reject });
    });
    const backend = filteredBackend(policy, { maxSockets: 2, lookup });

    try {
      const connectEvents = (host: string) => {
        let onConnectResolve!: () => void;
        let onCloseResolve!: (err: Error | null) => void;
        const connected = new Promise<void>((r) => { onConnectResolve = r; });
        const closed = new Promise<Error | null>((r) => { onCloseResolve = r; });
        const conn = backend.connect({ host, port }, {
          onConnect: () => onConnectResolve(),
          onData() {},
          onEnd() {},
          onDrain() {},
          onClose: (err) => onCloseResolve(err),
        });
        return { conn, connected, closed };
      };

      // Two pending DNS lookups fill maxSockets=2 before any TCP socket opens.
      const p1 = connectEvents("slow-1.example");
      const p2 = connectEvents("slow-2.example");
      expect(deferreds).toHaveLength(2);

      // A third connect (both by hostname and by IP) must be refused immediately.
      const overflowHost = connectEvents("slow-3.example");
      expect((await overflowHost.closed)?.message).toContain("too many open connections");
      expect(deferreds).toHaveLength(2); // lookup was never called for refused open

      const overflowIp = connectEvents("127.0.0.1");
      expect((await overflowIp.closed)?.message).toContain("too many open connections");

      // Failing one pending DNS lookup frees its slot.
      deferreds[1]!.reject(new Error("dns fail"));
      expect((await p2.closed)?.message).toContain("Name not found");

      // Now a new pending open fits alongside p1.
      const p3 = connectEvents("slow-4.example");
      expect(deferreds).toHaveLength(3);

      // Resolving both pending opens transitions them cleanly into 2 live sockets without double-counting.
      deferreds[0]!.resolve(["127.0.0.1"]);
      deferreds[2]!.resolve(["127.0.0.1"]);
      await Promise.all([p1.connected, p3.connected]);

      // Still at maxSockets=2, so another connect must be refused.
      const overflowLive = connectEvents("127.0.0.1");
      expect((await overflowLive.closed)?.message).toContain("too many open connections");
    } finally {
      backend.close?.();
      server.close();
    }
  });

  it("caps queued write bytes while DNS resolution is pending and releases the slot on overflow", async () => {
    let accepted = 0;
    const server = createServer(() => { accepted++; });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const policy = createNetPolicy({ ...none, allowRanges: ["127.0.0.1"] });

    let resolveDns!: (addrs: string[]) => void;
    const backend = filteredBackend(policy, {
      maxSockets: 1,
      lookup: () => new Promise<string[]>((resolve) => { resolveDns = resolve; }),
    });

    try {
      let closeError: Error | null | undefined;
      const conn = backend.connect({ host: "slow-buffer.example", port }, {
        onConnect() {},
        onData() {},
        onEnd() {},
        onDrain() {},
        onClose: (err) => { closeError = err; },
      });

      // Exactly 256 KiB is allowed while pending.
      conn.write(new Uint8Array(128 * 1024));
      conn.write(new Uint8Array(128 * 1024));
      expect(closeError).toBeUndefined();
      expect(conn.buffered).toBe(256 * 1024);

      // Writing 1 more byte exceeds the 256 KiB pending cap and destroys the pending open.
      conn.write(new Uint8Array(1));
      expect(closeError).toBeInstanceOf(Error);
      expect((closeError as Error & { code?: string }).code).toBe("ENOBUFS");
      expect(conn.buffered).toBe(0);

      // Late DNS resolution must NOT open a TCP socket.
      resolveDns(["127.0.0.1"]);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(accepted).toBe(0);

      // The maxSockets=1 slot was freed, so a fresh IP connection now succeeds.
      const connected = await new Promise<boolean>((resolve) => {
        const fresh = backend.connect({ host: "127.0.0.1", port }, {
          onConnect: () => { fresh.destroy(); resolve(true); },
          onData() {},
          onEnd() {},
          onDrain() {},
          onClose: () => resolve(false),
        });
      });
      expect(connected).toBe(true);
    } finally {
      backend.close?.();
      server.close();
    }
  });

  it("cancels pending DNS opens on close() so late DNS responses never open a TCP socket", async () => {
    let accepted = 0;
    const server = createServer(() => { accepted++; });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const policy = createNetPolicy({ ...none, allowRanges: ["127.0.0.1"] });

    let resolveDns!: (addrs: string[]) => void;
    const backend = filteredBackend(policy, {
      lookup: () => new Promise<string[]>((resolve) => { resolveDns = resolve; }),
    });

    try {
      let connected = false;
      backend.connect({ host: "late-dns.example", port }, {
        onConnect: () => { connected = true; },
        onData() {},
        onEnd() {},
        onDrain() {},
        onClose() {},
      });

      backend.close?.();
      resolveDns(["127.0.0.1"]);
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(connected).toBe(false);
      expect(accepted).toBe(0);
    } finally {
      server.close();
    }
  });

  it("keeps the pending DNS slot reserved after cancellation until DNS settles", async () => {
    let accepted = 0;
    const server = createServer(() => { accepted++; });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const policy = createNetPolicy({ ...none, allowRanges: ["127.0.0.1"] });

    const deferreds: { resolve: (addrs: string[]) => void; reject: (err: Error) => void }[] = [];
    const backend = filteredBackend(policy, {
      maxSockets: 1,
      lookup: () => new Promise<string[]>((resolve, reject) => {
        deferreds.push({ resolve, reject });
      }),
    });

    try {
      const openEvent = (host: string) => {
        let onConnectResolve!: () => void;
        let onCloseResolve!: (err: Error | null) => void;
        const connected = new Promise<void>((r) => { onConnectResolve = r; });
        const closed = new Promise<Error | null>((r) => { onCloseResolve = r; });
        const conn = backend.connect({ host, port }, {
          onConnect: () => onConnectResolve(),
          onData() {},
          onEnd() {},
          onDrain() {},
          onClose: (err) => onCloseResolve(err),
        });
        return { conn, connected, closed };
      };

      // Open a hostname connection and immediately cancel it while DNS is still unsettled.
      const first = openEvent("slow-cancel.example");
      expect(deferreds).toHaveLength(1);
      first.conn.destroy();

      // Cancelling must NOT free the slot while the underlying lookup promise is unsettled.
      const blockedHost = openEvent("spawn-flood.example");
      expect((await blockedHost.closed)?.message).toContain("too many open connections");
      expect(deferreds).toHaveLength(1);

      const blockedIp = openEvent("127.0.0.1");
      expect((await blockedIp.closed)?.message).toContain("too many open connections");

      // Once DNS resolves for the cancelled open, no TCP socket is opened and the slot is freed.
      deferreds[0]!.resolve(["127.0.0.1"]);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(accepted).toBe(0);

      // Now a new open fits, and cancelling + DNS rejection also holds the slot until rejection.
      const second = openEvent("slow-reject.example");
      expect(deferreds).toHaveLength(2);
      second.conn.destroy();

      const stillBlocked = openEvent("spawn-flood-2.example");
      expect((await stillBlocked.closed)?.message).toContain("too many open connections");
      expect(deferreds).toHaveLength(2);

      deferreds[1]!.reject(new Error("dns timeout"));
      await new Promise((resolve) => setTimeout(resolve, 25));

      const finalConn = openEvent("127.0.0.1");
      await finalConn.connected;
      finalConn.conn.destroy();
    } finally {
      backend.close?.();
      server.close();
    }
  });

  it("caps pending zero-byte writes and control ops with ENOBUFS and coalesces normal pending writes", async () => {
    const received: string[] = [];
    const server = createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => { buf += chunk.toString(); });
      socket.on("end", () => { received.push(buf); socket.end(); });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const policy = createNetPolicy({ ...none, allowRanges: ["127.0.0.1"] });

    const deferreds: { resolve: (addrs: string[]) => void }[] = [];
    const backend = filteredBackend(policy, {
      maxSockets: 4,
      maxPendingOps: 4,
      lookup: () => new Promise<string[]>((resolve) => {
        deferreds.push({ resolve });
      }),
    });

    try {
      // 1. Flooding zero-byte writes exceeds maxPendingOps and aborts cleanly with ENOBUFS.
      let zeroByteErr: (Error & { code?: string }) | null | undefined;
      const zeroConn = backend.connect({ host: "zero-flood.example", port }, {
        onConnect() {},
        onData() {},
        onEnd() {},
        onDrain() {},
        onClose: (err) => { zeroByteErr = err; },
      });
      for (let i = 0; i < 4; i++) zeroConn.write(new Uint8Array(0));
      expect(zeroByteErr).toBeUndefined();
      zeroConn.write(new Uint8Array(0));
      expect(zeroByteErr).toBeInstanceOf(Error);
      expect(zeroByteErr?.code).toBe("ENOBUFS");

      // 2. Flooding control ops (pause/resume/end) exceeds maxPendingOps and aborts with ENOBUFS.
      let controlErr: (Error & { code?: string }) | null | undefined;
      const controlConn = backend.connect({ host: "control-flood.example", port }, {
        onConnect() {},
        onData() {},
        onEnd() {},
        onDrain() {},
        onClose: (err) => { controlErr = err; },
      });
      controlConn.pause();
      controlConn.resume();
      controlConn.pause();
      controlConn.resume();
      expect(controlErr).toBeUndefined();
      controlConn.end();
      expect(controlErr).toBeInstanceOf(Error);
      expect(controlErr?.code).toBe("ENOBUFS");

      // 3. Normal pending writes within maxPendingOps coalesce and flush in order after DNS resolves.
      let normalDone!: () => void;
      const finished = new Promise<void>((r) => { normalDone = r; });
      const normalConn = backend.connect({ host: "coalesce.example", port }, {
        onConnect() {},
        onData() {},
        onEnd() {},
        onDrain() {},
        onClose: () => normalDone(),
      });
      normalConn.write(Buffer.from("hel"));
      normalConn.write(Buffer.from("lo "));
      normalConn.write(Buffer.from("world"));
      normalConn.end();

      // Resolve all 3 DNS lookups; only the healthy connection should deliver data.
      for (const d of deferreds) d.resolve(["127.0.0.1"]);
      await finished;
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(received).toEqual(["hello world"]);
    } finally {
      backend.close?.();
      server.close();
    }
  });

  it("coalesces simultaneous identical DNS lookups without caching settled results", async () => {
    const policy = createNetPolicy(none);
    const calls: string[] = [];
    const deferreds: Array<(addrs: string[]) => void> = [];
    const backend = filteredBackend(policy, {
      lookup: (name) => {
        calls.push(name);
        return new Promise<string[]>((resolve) => { deferreds.push(resolve); });
      },
    });
    try {
      const a = backend.lookup!("News.YCombinator.com.");
      const b = backend.lookup!("news.ycombinator.com");
      const c = backend.lookup!("other.example");
      expect(calls).toEqual(["News.YCombinator.com.", "other.example"]);

      deferreds[0]!(["93.184.215.14"]);
      deferreds[1]!(["1.1.1.1"]);
      await expect(Promise.all([a, b, c])).resolves.toEqual([["93.184.215.14"], ["93.184.215.14"], ["1.1.1.1"]]);

      // After settlement, a fresh lookup invokes the resolver again so DNS-rebinding protection holds.
      const d = backend.lookup!("news.ycombinator.com");
      expect(calls).toHaveLength(3);
      deferreds[2]!(["8.8.8.8"]);
      await expect(d).resolves.toEqual(["8.8.8.8"]);
    } finally {
      backend.close?.();
    }
  });
});
