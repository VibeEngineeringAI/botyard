import { expect, it } from "vitest";
import { BLOCKED_TRACKER_HOSTS, trackerHostResolverRules } from "./tracker-hosts.ts";

/** Chromium's MatchPattern for host rules: `*` any run of characters, `?` one, case-insensitive. */
function matches(host: string, pattern: string) {
  const source = pattern.toLowerCase().replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${source}$`).test(host.toLowerCase());
}

function blocked(host: string) {
  return trackerHostResolverRules.split(", ").some(rule => {
    const [verb, pattern, target] = rule.split(" ");
    return verb === "MAP" && target === "~NOTFOUND" && matches(host, pattern!);
  });
}

it("lists plain lowercase host names, once each, that need no quoting in sh", () => {
  expect(BLOCKED_TRACKER_HOSTS.length).toBeGreaterThan(20);
  expect(new Set(BLOCKED_TRACKER_HOSTS).size).toBe(BLOCKED_TRACKER_HOSTS.length);
  for (const host of BLOCKED_TRACKER_HOSTS) expect(host).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/);
  // Inside double quotes in sh, only these would be special.
  expect(trackerHostResolverRules).not.toMatch(/["$`\\!]/);
});

it("makes each tracker host and its subdomains fail DNS and leaves other hosts alone", () => {
  expect(trackerHostResolverRules.split(", ")).toHaveLength(BLOCKED_TRACKER_HOSTS.length * 2);
  for (const host of BLOCKED_TRACKER_HOSTS) {
    expect(blocked(host), host).toBe(true);
    expect(blocked(`a.${host}`), host).toBe(true);
    expect(blocked(`a.b.${host}`), host).toBe(true);
    // A host that only ends in the same letters, or has the name as a label inside it, is not a tracker.
    expect(blocked(`not${host}`), host).toBe(false);
    expect(blocked(`${host}.example.org`), host).toBe(false);
  }
  for (const host of ["www.googletagmanager.com", "region1.google-analytics.com", "stats.g.doubleclick.net", "browser-intake-datadoghq.com", "o1.ingest.sentry.io", "bam.nr-data.net"]) {
    expect(blocked(host), host).toBe(true);
  }
  for (const host of ["example.com", "google.com", "www.google.com", "facebook.com", "www.facebook.net", "segment.com", "api.segment.com", "github.com", "localhost", "10.0.2.2", "registry.npmjs.org", "dl-cdn.alpinelinux.org"]) {
    expect(blocked(host), host).toBe(false);
  }
});
