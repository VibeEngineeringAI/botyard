/**
 * Outbound network policy for bot computers.
 *
 * A guest with `network: true` may reach the public internet and nothing
 * else: loopback, link-local (including the cloud metadata address), private,
 * carrier-grade NAT, unique-local, unspecified, multicast, reserved and
 * documentation ranges are refused, for IPv4, IPv6 and IPv4 embedded in IPv6
 * (mapped, compatible, NAT64, 6to4, Teredo, local NAT64, IPv4-translated),
 * and so are this server's own interface addresses. An admin can open specific
 * hosts or ranges with BOTYARD_COMPUTER_NET_ALLOW.
 *
 * Dynamic hostname resolutions (`allowHosts`) may open private LAN services
 * (e.g. RFC1918) for a bounded TTL, but can NEVER override `selfAddresses`,
 * loopback, unspecified, or cloud metadata / link-local endpoints unless the
 * resolved IP is also explicitly listed in `allowRanges`.
 */
import { lookup as dnsLookup } from "node:dns";
import { isIP, connect as netConnect, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import type { NetBackend, NetConnection, NetConnectionEvents } from "unkernel/node";

type Bytes = Uint8Array;
interface Range { bytes: Bytes; prefix: number }

/** What the parent process sends the VM host: plain data, so it crosses the IPC channel. */
export interface NetPolicySpec {
  /** CIDR ranges or single addresses the admin allowed (BOTYARD_COMPUTER_NET_ALLOW). */
  allowRanges: string[];
  /** Host names the admin allowed. Addresses they resolve to through the guest's lookups become reachable. */
  allowHosts: string[];
  /** This server's own addresses, refused even when public. */
  selfAddresses: string[];
}

export interface NetPolicyOptions {
  /** TTL for dynamically resolved `allowHosts` entries (default 5 minutes). */
  resolvedTtlMs?: number;
  /** Maximum cached dynamic `allowHosts` entries before LRU eviction (default 512). */
  maxResolved?: number;
  /** Monotonic clock for TTL expiration (default `performance.now`). */
  now?: () => number;
}

const DEFAULT_RESOLVED_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_RESOLVED = 512;
const DEFAULT_MAX_SOCKETS = 128;
const DEFAULT_MAX_PENDING_WRITE_BYTES = 256 * 1024;
const DEFAULT_MAX_PENDING_OPS = 64;

const BLOCKED_V4 = [
  "0.0.0.0/8", // "this network", the unspecified address
  "10.0.0.0/8",
  "100.64.0.0/10", // carrier-grade NAT
  "127.0.0.0/8",
  "169.254.0.0/16", // link-local, cloud metadata (169.254.169.254)
  "172.16.0.0/12",
  "192.0.0.0/24", // IETF protocol assignments
  "192.0.2.0/24", // documentation
  "192.88.99.0/24", // 6to4 relay anycast
  "192.168.0.0/16",
  "198.18.0.0/15", // benchmarking
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4", // multicast
  "240.0.0.0/4", // reserved, broadcast
  // Cloud host services on public addresses. Metadata services elsewhere already fall in the
  // ranges above: 169.254.169.254 (AWS, GCP, Azure IMDS, Oracle, DigitalOcean, Hetzner),
  // 169.254.170.2 (AWS ECS credentials), 169.254.0.23 (Tencent), 100.100.100.200 (Alibaba, in
  // carrier-grade NAT) and fd00:ec2::254 (AWS over IPv6, in unique-local).
  "168.63.129.16/32", // Azure WireServer: VM agent, extension settings and health probes
];
const BLOCKED_V6 = [
  "::/128", // unspecified
  "::1/128", // loopback
  "::ffff:0:0:0/96", // IPv4-translated (RFC 2765)
  "64:ff9b:1::/48", // local-use NAT64 (RFC 8215)
  "100::/64", // discard
  "2001::/32", // Teredo tunneling (RFC 4380)
  "2001:db8::/32", // documentation
  "fc00::/7", // unique-local
  "fe80::/10", // link-local
  "fec0::/10", // old site-local
  "ff00::/8", // multicast
];

/** Ranges that dynamic DNS resolution of `allowHosts` may NEVER open (prevents DNS rebinding to loopback/IMDS). */
const NEVER_ALLOW_BY_HOST_V4 = [
  "0.0.0.0/8",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "168.63.129.16/32",
  "100.100.100.200/32",
];
const NEVER_ALLOW_BY_HOST_V6 = [
  "::/128",
  "::1/128",
  "fe80::/10",
  "fd00:ec2::254/128",
];

function parseV4(text: string): Bytes | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const part = parts[i]!;
    if (!/^\d{1,3}$/.test(part) || (part.length > 1 && part.startsWith("0"))) return null;
    const value = Number(part);
    if (value > 255) return null;
    out[i] = value;
  }
  return out;
}

function parseV6(text: string): Bytes | null {
  let input = text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1) : text;
  const zone = input.indexOf("%");
  if (zone !== -1) input = input.slice(0, zone);
  if (isIP(input) !== 6) return null;
  // A trailing dotted quad (::ffff:1.2.3.4) becomes two groups.
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(input);
  if (dotted) {
    const v4 = parseV4(dotted[1]!);
    if (!v4) return null;
    input = input.slice(0, -dotted[1]!.length) + ((v4[0]! << 8) | v4[1]!).toString(16) + ":" + ((v4[2]! << 8) | v4[3]!).toString(16);
  }
  const [head, tail] = input.split("::") as [string, string | undefined];
  const groups = (s: string | undefined) => (s ? s.split(":") : []);
  const left = groups(head);
  const right = groups(tail);
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  const all = [...left, ...Array<string>(fill).fill("0"), ...right];
  if (all.length !== 8) return null;
  const out = new Uint8Array(16);
  all.forEach((group, i) => {
    const value = parseInt(group, 16);
    out[i * 2] = value >> 8;
    out[i * 2 + 1] = value & 0xff;
  });
  return out;
}

/** The address as bytes (4 for IPv4, 16 for IPv6), or null when it is not an IP address. */
export function parseAddress(text: string): Bytes | null {
  return parseV4(text) ?? parseV6(text);
}

function parseRange(text: string): Range | null {
  const [address, bits, extra] = text.trim().split("/");
  if (extra !== undefined || !address) return null;
  const bytes = parseAddress(address);
  if (!bytes) return null;
  const max = bytes.length * 8;
  if (bits !== undefined && !/^\d{1,3}$/.test(bits)) return null;
  const prefix = bits === undefined ? max : Number(bits);
  if (prefix > max) return null;
  return { bytes, prefix };
}

function inRange(bytes: Bytes, range: Range): boolean {
  if (bytes.length !== range.bytes.length) return false;
  const full = Math.floor(range.prefix / 8);
  for (let i = 0; i < full; i++) if (bytes[i] !== range.bytes[i]) return false;
  const rest = range.prefix % 8;
  if (!rest) return true;
  const mask = (0xff << (8 - rest)) & 0xff;
  return (bytes[full]! & mask) === (range.bytes[full]! & mask);
}

function bytesKey(bytes: Bytes): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex");
}

const v4Blocked = BLOCKED_V4.map((r) => parseRange(r)!);
const v6Blocked = BLOCKED_V6.map((r) => parseRange(r)!);
const v4NeverByHost = NEVER_ALLOW_BY_HOST_V4.map((r) => parseRange(r)!);
const v6NeverByHost = NEVER_ALLOW_BY_HOST_V6.map((r) => parseRange(r)!);

/** The IPv4 address an IPv6 address carries (mapped, compatible, NAT64, 6to4), or null. */
function embeddedV4(bytes: Bytes): Bytes | null {
  if (bytes.length !== 16) return null;
  const zeros = (from: number, to: number) => bytes.slice(from, to).every((b) => b === 0);
  if (zeros(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return bytes.slice(12); // ::ffff:a.b.c.d
  if (zeros(0, 12) && !zeros(12, 16)) return bytes.slice(12); // ::a.b.c.d (deprecated)
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && zeros(4, 12)) return bytes.slice(12); // 64:ff9b::/96
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return bytes.slice(2, 6); // 2002::/16
  return null;
}

export interface NetPolicy {
  /** Why the address may not be reached, or null when it may. */
  check(address: string): string | null;
  /** Whether the admin opened this address (by range, or as an allowed host's resolved address). */
  allowed(address: string): boolean;
  /** Records the addresses an allowed host name resolved to. */
  noteResolved(name: string, addresses: string[]): void;
}

export function createNetPolicy(spec: NetPolicySpec, options: NetPolicyOptions = {}): NetPolicy {
  const resolvedTtlMs = options.resolvedTtlMs ?? DEFAULT_RESOLVED_TTL_MS;
  const maxResolved = options.maxResolved ?? DEFAULT_MAX_RESOLVED;
  const now = options.now ?? (() => performance.now());

  const allow = spec.allowRanges.map((text) => {
    const range = parseRange(text);
    if (!range) throw new Error(`BOTYARD_COMPUTER_NET_ALLOW has an entry that is not an address or CIDR range: ${text}`);
    return range;
  });
  const self = spec.selfAddresses.map(parseAddress).filter((b): b is Bytes => b !== null);
  const hosts = new Set(spec.allowHosts.map((h) => h.toLowerCase().replace(/\.$/, "")));
  const resolved = new Map<string, number>();

  const explicitlyAllowed = (bytes: Bytes) => allow.some((r) => inRange(bytes, r));
  const isSelf = (bytes: Bytes) => self.some((s) => s.length === bytes.length && s.every((b, i) => b === bytes[i]));
  const isNeverByHost = (bytes: Bytes): boolean => {
    if (isSelf(bytes)) return true;
    if (bytes.length === 4) return v4NeverByHost.some((r) => inRange(bytes, r));
    const inner = embeddedV4(bytes);
    if (inner) return isNeverByHost(inner);
    return v6NeverByHost.some((r) => inRange(bytes, r));
  };
  const dynamicallyAllowed = (bytes: Bytes): boolean => {
    const key = bytesKey(bytes);
    const expiresAt = resolved.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= now()) {
      resolved.delete(key);
      return false;
    }
    // Refresh LRU order on hit.
    resolved.delete(key);
    resolved.set(key, expiresAt);
    return true;
  };

  function classify(bytes: Bytes): string | null {
    // Explicit admin CIDR/IP ranges always take precedence.
    if (explicitlyAllowed(bytes)) return null;
    // Server's own addresses are always blocked unless explicitly in allowRanges.
    if (isSelf(bytes)) return "this server";
    if (bytes.length === 4) {
      if (v4NeverByHost.some((r) => inRange(bytes, r))) return "a private or reserved address";
      if (dynamicallyAllowed(bytes)) return null;
      return v4Blocked.some((r) => inRange(bytes, r)) ? "a private or reserved address" : null;
    }
    const inner = embeddedV4(bytes);
    if (inner) return classify(inner);
    if (v6NeverByHost.some((r) => inRange(bytes, r))) return "a private or reserved address";
    if (dynamicallyAllowed(bytes)) return null;
    return v6Blocked.some((r) => inRange(bytes, r)) ? "a private or reserved address" : null;
  }

  return {
    check(address) {
      const bytes = parseAddress(address);
      if (!bytes) return "not an IP address";
      return classify(bytes);
    },
    allowed(address) {
      const bytes = parseAddress(address);
      if (!bytes) return false;
      if (explicitlyAllowed(bytes)) return true;
      const inner = embeddedV4(bytes);
      if (inner && explicitlyAllowed(inner)) return true;
      if (isNeverByHost(bytes)) return false;
      return dynamicallyAllowed(bytes) || (inner !== null && dynamicallyAllowed(inner));
    },
    noteResolved(name, addresses) {
      if (!hosts.has(name.toLowerCase().replace(/\.$/, ""))) return;
      const current = now();
      const expiresAt = current + resolvedTtlMs;
      for (const address of addresses) {
        const bytes = parseAddress(address);
        if (!bytes || isNeverByHost(bytes)) continue;
        const key = bytesKey(bytes);
        resolved.delete(key);
        resolved.set(key, expiresAt);
      }
      // Prune expired entries first if we exceeded the cap, then evict LRU.
      if (resolved.size > maxResolved) {
        for (const [key, exp] of resolved) {
          if (exp <= current) resolved.delete(key);
        }
        while (resolved.size > maxResolved) {
          const oldest = resolved.keys().next().value;
          if (oldest === undefined) break;
          resolved.delete(oldest);
        }
      }
    },
  };
}

/** Splits BOTYARD_COMPUTER_NET_ALLOW (or another allow-list in its syntax, named `name`) into ranges and host names, rejecting anything else. */
export function parseNetAllow(value: string | undefined, name = "BOTYARD_COMPUTER_NET_ALLOW"): Pick<NetPolicySpec, "allowRanges" | "allowHosts"> {
  const allowRanges: string[] = [];
  const allowHosts: string[] = [];
  for (const raw of (value ?? "").split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    const range = parseRange(entry);
    if (range) {
      // A range this wide would switch the filter off, cloud metadata and this server included.
      const narrowest = range.bytes.length === 4 ? 8 : 32;
      if (range.prefix < narrowest) {
        throw new Error(`${name}: ${entry} is too broad. Use /${narrowest} or narrower, and list only the hosts bots need.`);
      }
      allowRanges.push(entry);
    }
    else if (/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.?$/i.test(entry)) allowHosts.push(entry);
    else throw new Error(`${name} must list host names, addresses or CIDR ranges (got ${entry}).`);
  }
  return { allowRanges, allowHosts };
}

/** Every address on this machine's interfaces. */
export function localAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((i) => i.address));
}

const CONNECT_TIMEOUT_MS = 20_000;

function refused(ev: NetConnectionEvents, reason: string): NetConnection {
  let live = true;
  queueMicrotask(() => {
    if (live) ev.onClose(Object.assign(new Error(`Connection refused: ${reason}.`), { code: "ECONNREFUSED" }));
  });
  return { write() {}, end() {}, destroy() { live = false; }, pause() {}, resume() {}, buffered: 0 };
}

type Lookup = (name: string) => Promise<string[]>;
const systemLookup: Lookup = (name) => new Promise((resolve, reject) => {
  dnsLookup(name, { all: true, family: 4 }, (error, addresses) => (error ? reject(error) : resolve(addresses.map((a) => a.address))));
});

type PendingOp =
  | { kind: "write"; chunks: Uint8Array[] }
  | { kind: "end" }
  | { kind: "pause" }
  | { kind: "resume" };

/**
 * A network backend for the guest that enforces `policy` on every connection.
 * Host sockets carry the traffic, as unkernel's `directBackend()` does.
 * unkernel 0.3 forwards guest UDP only through `udp()`. Omitting it keeps outbound UDP blocked.
 */
export function filteredBackend(
  policy: NetPolicy,
  options: { lookup?: Lookup; maxSockets?: number; maxPendingWriteBytes?: number; maxPendingOps?: number } = {},
): NetBackend {
  const rawResolve = options.lookup ?? systemLookup;
  const inflightDns = new Map<string, Promise<string[]>>();
  // Coalesce simultaneous identical DNS queries without caching stale results (preserves DNS-rebinding safety).
  const resolve: Lookup = (name) => {
    const key = name.toLowerCase().replace(/\.$/, "");
    let work = inflightDns.get(key);
    if (!work) {
      let inner: Promise<string[]>;
      try {
        inner = rawResolve(name);
      } catch (error) {
        return Promise.reject(error);
      }
      work = inner.finally(() => {
        if (inflightDns.get(key) === work) inflightDns.delete(key);
      });
      inflightDns.set(key, work);
    }
    return work;
  };
  const maxSockets = options.maxSockets ?? DEFAULT_MAX_SOCKETS;
  const maxPendingWriteBytes = options.maxPendingWriteBytes ?? DEFAULT_MAX_PENDING_WRITE_BYTES;
  const maxPendingOps = options.maxPendingOps ?? DEFAULT_MAX_PENDING_OPS;
  const sockets = new Set<Socket>();
  const pending = new Set<() => void>();
  let backendClosed = false;

  function open({ host, port }: { host: string; port: number }, ev: NetConnectionEvents): NetConnection {
    if (backendClosed) return refused(ev, "backend closed");
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return refused(ev, "invalid port");
    if (sockets.size + pending.size >= maxSockets) return refused(ev, "too many open connections");
    if (!isIP(host)) {
      // Reserve a socket slot for the entire lifetime of the async DNS lookup so slow or cancelled
      // lookups cannot bypass maxSockets to spawn unbounded concurrent DNS queries.
      let inner: NetConnection | undefined;
      let destroyed = false;
      let queuedBytes = 0;
      let pendingOps = 0;
      let slotReleased = false;
      const queued: PendingOp[] = [];

      const cancelPending = () => {
        if (destroyed) return;
        destroyed = true;
        queued.length = 0;
        queuedBytes = 0;
        pendingOps = 0;
        inner?.destroy();
      };
      pending.add(cancelPending);

      const releaseSlot = () => {
        if (slotReleased) return;
        slotReleased = true;
        pending.delete(cancelPending);
      };

      const failPending = (error: Error) => {
        if (destroyed) return;
        destroyed = true;
        queued.length = 0;
        queuedBytes = 0;
        pendingOps = 0;
        ev.onClose(error);
      };

      let lookupPromise: Promise<string[]>;
      try {
        lookupPromise = resolve(host);
      } catch (error) {
        lookupPromise = Promise.reject(error);
      }

      void lookupPromise.then((addresses) => {
        // Release the pending slot only once DNS has settled, right before synchronous handoff.
        releaseSlot();
        if (destroyed || backendClosed) return;
        policy.noteResolved(host, addresses);
        const address = addresses.find((a) => isIP(a) !== 0 && policy.check(a) === null);
        inner = address ? open({ host: address, port }, ev) : refused(ev, "the name has no public address");
        queuedBytes = 0;
        pendingOps = 0;
        for (const op of queued.splice(0)) {
          if (destroyed || backendClosed) break;
          if (op.kind === "write") {
            const payload = op.chunks.length === 1 ? op.chunks[0]! : Buffer.concat(op.chunks);
            inner.write(payload);
          } else if (op.kind === "end") {
            inner.end();
          } else if (op.kind === "pause") {
            inner.pause();
          } else {
            inner.resume();
          }
        }
      }, () => {
        releaseSlot();
        if (backendClosed) {
          cancelPending();
          return;
        }
        failPending(Object.assign(new Error("Name not found."), { code: "ENOTFOUND" }));
      }).finally(releaseSlot);

      const reservePendingOp = (): boolean => {
        pendingOps++;
        if (pendingOps > maxPendingOps) {
          failPending(Object.assign(new Error("Pending operation limit exceeded."), { code: "ENOBUFS" }));
          return false;
        }
        return true;
      };

      const queueControl = (kind: "end" | "pause" | "resume", run: (c: NetConnection) => void) => () => {
        if (destroyed || backendClosed) return;
        if (inner) {
          run(inner);
          return;
        }
        if (!reservePendingOp()) return;
        const last = queued[queued.length - 1];
        if (last?.kind === kind) return;
        queued.push({ kind });
      };

      return {
        write: (data) => {
          if (destroyed || backendClosed) return;
          if (inner) {
            inner.write(data);
            return;
          }
          if (!reservePendingOp()) return;
          queuedBytes += data.byteLength;
          if (queuedBytes > maxPendingWriteBytes) {
            failPending(Object.assign(new Error("Pending write buffer limit exceeded."), { code: "ENOBUFS" }));
            return;
          }
          if (data.byteLength === 0) return;
          const copy = data.slice();
          const last = queued[queued.length - 1];
          if (last?.kind === "write") last.chunks.push(copy);
          else queued.push({ kind: "write", chunks: [copy] });
        },
        end: queueControl("end", (c) => c.end()),
        destroy: cancelPending,
        pause: queueControl("pause", (c) => c.pause()),
        resume: queueControl("resume", (c) => c.resume()),
        get buffered() { return inner ? inner.buffered : queuedBytes; },
      };
    }
    const reason = policy.check(host);
    if (reason) return refused(ev, reason);
    const socket = netConnect({ host, port, allowHalfOpen: true, noDelay: true });
    sockets.add(socket);
    let closed = false;
    const timer = setTimeout(() => socket.destroy(new Error("connect timeout")), CONNECT_TIMEOUT_MS);
    socket.on("connect", () => { clearTimeout(timer); ev.onConnect(); });
    socket.on("data", (b: Buffer) => ev.onData(new Uint8Array(b.buffer, b.byteOffset, b.byteLength)));
    socket.on("end", () => ev.onEnd());
    socket.on("drain", () => ev.onDrain());
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(timer);
      sockets.delete(socket);
      if (closed) return;
      closed = true;
      ev.onClose(socket.errored ?? null);
    });
    return {
      write: (data) => { socket.write(data); },
      end: () => { socket.end(); },
      destroy: () => { closed = true; socket.destroy(); },
      pause: () => { socket.pause(); },
      resume: () => { socket.resume(); },
      get buffered() { return socket.writableLength; },
    };
  }
  return {
    connect: open,
    async lookup(name) {
      const addresses = await resolve(name);
      policy.noteResolved(name, addresses);
      // Names that only point inside answer "not found", so the guest fails fast instead of timing out.
      const reachable = addresses.filter((a) => policy.check(a) === null);
      if (!reachable.length) throw Object.assign(new Error("Name not found."), { code: "ENOTFOUND" });
      return reachable;
    },
    close() {
      backendClosed = true;
      for (const cancel of [...pending]) cancel();
      pending.clear();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
    },
  };
}
