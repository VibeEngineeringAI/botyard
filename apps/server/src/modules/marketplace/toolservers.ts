/**
 * Tool servers (MCP over HTTP) from remote registries are reached from the
 * server's own network, so their addresses must be public and use https. An
 * admin can open hosts or ranges with BOTYARD_MCP_ALLOW (the syntax of
 * BOTYARD_COMPUTER_NET_ALLOW), plain http included. Built-in items ship with
 * the server and are not checked.
 *
 * The URL is checked when a registry is read and when an item is installed; the
 * addresses its name resolves to are checked again each time it is handed to a
 * bot (results kept for a few seconds). Every request to a remote tool server
 * goes through `toolServerFetch`, which resolves the name once, checks the
 * address and connects to exactly that address, so a name that changes its
 * answer between the check and the connection gets nowhere.
 */
import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import type { MarketplaceItem } from "@botyard/core";
import { createNetPolicy, localAddresses, parseNetAllow, type NetPolicy } from "../coordinator/netfilter.ts";
import { BUILTIN_SOURCE } from "./catalog.ts";

export type Resolve = (host: string) => Promise<string[]>;
type Item = Pick<MarketplaceItem, "source" | "mcp">;

const systemResolve: Resolve = async (host) => (await lookup(host, { all: true })).map((entry) => entry.address);
const rule = "tools from a registry must be on the public internet";

export interface ToolServerGuardOptions {
  /** BOTYARD_MCP_ALLOW. */
  allow?: string | undefined;
  /** Addresses that are this server. Default: this machine's interface addresses. */
  selfAddresses?: string[];
  resolve?: Resolve;
  now: () => number;
  /** How long a name's resolved addresses are trusted. */
  cacheMs: number;
}

export class ToolServerGuard {
  private readonly policy: NetPolicy;
  private readonly hosts: Set<string>;
  private readonly resolve: Resolve;
  private readonly now: () => number;
  private readonly cacheMs: number;
  private readonly resolved = new Map<string, { at: number; problem: Promise<string | null> }>();

  constructor(options: ToolServerGuardOptions) {
    const allow = parseNetAllow(options.allow, "BOTYARD_MCP_ALLOW");
    this.policy = createNetPolicy({ ...allow, selfAddresses: options.selfAddresses ?? localAddresses() });
    this.hosts = new Set(allow.allowHosts.map(hostKey));
    this.resolve = options.resolve ?? systemResolve;
    this.now = options.now;
    this.cacheMs = options.cacheMs;
  }

  /** Why the item's tool server may not be used, judged from its URL alone; null when it may. */
  urlProblem(item: Item): string | null {
    if (!checked(item)) return null;
    const url = URL.parse(item.mcp.url);
    if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return "A tool server's address must be an https URL.";
    const host = hostKey(url.hostname);
    if (this.hosts.has(host) || (isIP(host) && this.policy.allowed(host))) return null;
    if (url.protocol !== "https:") return `The tool server's address uses plain http; ${rule} and use https.`;
    if (isIP(host)) {
      const reason = this.policy.check(host);
      return reason ? `The tool server's address is ${reason}; ${rule}.` : null;
    }
    if (host === "localhost" || host.endsWith(".localhost")) return `The tool server's address is this server; ${rule}.`;
    return null;
  }

  /** The same, and the addresses the server's name resolves to now. */
  async problem(item: Item): Promise<string | null> {
    const fixed = this.urlProblem(item);
    if (fixed || !checked(item)) return fixed;
    const host = hostKey(new URL(item.mcp.url).hostname);
    if (isIP(host) || this.hosts.has(host)) return null;
    const cached = this.resolved.get(host);
    if (cached && this.now() - cached.at < this.cacheMs) return cached.problem;
    const problem = this.resolve(host).then(
      (addresses) => {
        const inside = addresses.map((address) => this.policy.check(address)).find((reason) => reason !== null);
        return inside ? `The tool server's name points to ${inside}; ${rule}.` : null;
      },
      // A name that does not resolve cannot be connected to either.
      () => null,
    );
    this.resolved.set(host, { at: this.now(), problem });
    return problem;
  }

  /** The one address a connection to `hostname` may use; throws why there is none. */
  async addressFor(hostname: string): Promise<string> {
    const host = hostKey(hostname);
    const addresses = isIP(host) ? [host] : await this.resolve(host);
    if (!addresses.length) throw new ToolServerRefused(`The tool server's name ${host} has no address.`);
    if (this.hosts.has(host)) return addresses[0]!;
    for (const address of addresses) {
      const reason = this.policy.allowed(address) ? null : this.policy.check(address);
      if (reason) throw new ToolServerRefused(`The tool server's address is ${reason}; ${rule}.`);
    }
    return addresses[0]!;
  }
}

export class ToolServerRefused extends Error {}

/**
 * A `fetch` for remote tool servers that applies the guard to every request and
 * connects to the address it checked. TLS still verifies the certificate against
 * the URL's host name. Redirects are not followed (the next host would be unchecked).
 */
export function toolServerFetch(options: { allow: string | undefined; resolve?: Resolve }): typeof fetch {
  const guard = new ToolServerGuard({ allow: options.allow, now: Date.now, cacheMs: 0, ...(options.resolve ? { resolve: options.resolve } : {}) });
  return async (input, init) => {
    const request = new Request(input, init);
    const problem = guard.urlProblem({ source: "", mcp: { transport: "http", url: request.url, headers: {} } });
    if (problem) throw new ToolServerRefused(problem);
    const url = new URL(request.url);
    const address = await guard.addressFor(url.hostname);
    const family = isIP(address);
    const pinned = ((_name: string, lookupOptions: { all?: boolean }, callback: (...args: unknown[]) => void) => {
      if (lookupOptions.all) callback(null, [{ address, family }]);
      else callback(null, address, family);
    }) as LookupFunction;
    const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    return new Promise<Response>((resolve, reject) => {
      const outgoing = send(url, { method: request.method, headers: Object.fromEntries(request.headers), lookup: pinned, signal: request.signal }, (incoming) => {
        // This runs inside the HTTP parser's callback: anything thrown here would be uncaught and end the process.
        try {
          answer(incoming);
        } catch (error) {
          incoming.destroy();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
      const answer = (incoming: IncomingMessage) => {
        const status = incoming.statusCode ?? 502;
        // Node accepts any three-digit status; a Response only 200-599.
        if (status < 200 || status > 599) {
          incoming.destroy();
          reject(new ToolServerRefused(`The tool server answered with status ${status}, which is not valid.`));
          return;
        }
        if (status >= 300 && status < 400 && request.redirect !== "manual") {
          incoming.resume();
          reject(new ToolServerRefused("The tool server answered with a redirect, which is not followed."));
          return;
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          for (const entry of value === undefined ? [] : [value].flat()) headers.append(name, entry);
        }
        const empty = status === 204 || status === 304 || request.method === "HEAD";
        if (empty) incoming.resume();
        resolve(new Response(empty ? null : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>), { status, statusText: incoming.statusMessage ?? "", headers }));
      };
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  };
}

/** A remote tool server from a registry. */
function checked(item: Item): item is Item & { mcp: { transport: "http"; url: string } } {
  return item.source !== BUILTIN_SOURCE && item.mcp?.transport === "http";
}

function hostKey(host: string) {
  return host.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}
