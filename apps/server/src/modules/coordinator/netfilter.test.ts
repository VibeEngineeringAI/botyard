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
});
