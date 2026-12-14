/**
 * Every route the server registers is public, admin-only or needs a signed-in
 * user, exactly as the rules in @botyard/core say, and every [admin] route the
 * API contract documents is covered by those rules. A route added later cannot
 * end up unprotected without failing here.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isAdminRoute, isPublicRoute } from "@botyard/core";
import { MODULES } from "./app.ts";
import { ADMIN, startAuth, type AuthHarness, type Client } from "./modules/auth/test-helpers.ts";

const concrete = (path: string) => path.replace(/:[A-Za-z0-9_]+(\{[^}]*\})?/g, "x").replace(/\*/g, "x");

/** Routes documented in the header of packages/core/src/api.ts, with what the contract says about them. */
function documentedRoutes() {
  const source = readFileSync(fileURLToPath(import.meta.resolve("@botyard/core").replace(/index\.ts$/, "api.ts")), "utf8");
  const header = source.slice(0, source.indexOf("*/"));
  const routes: { method: string; path: string; admin: boolean; public: boolean }[] = [];
  let sectionAdmin = false;
  const adminPrefixes: string[] = [];
  for (const line of header.split("\n")) {
    const section = /^\s*\*\s+\[(\w+)\](.*)$/.exec(line);
    if (section) {
      sectionAdmin = /every route is \[admin\]/.test(section[2]!);
      continue;
    }
    const prefix = /\(all (\/\S+) routes are \[admin\]\)/.exec(line);
    if (prefix) adminPrefixes.push(prefix[1]!);
    const route = /^\s*\*\s+(GET|POST|PUT|PATCH|DELETE)\s+(\/\S+)(.*)$/.exec(line);
    if (!route) continue;
    const [, method, documentedPath, rest] = route as unknown as [string, string, string, string];
    // A query a route takes is documented with it (`POST /api/library?name=<file name>`); the route is the path.
    const path = documentedPath.replace(/\?.*$/, "");
    routes.push({
      method,
      path,
      admin: sectionAdmin || rest.includes("[admin]") || adminPrefixes.some((p) => path === p || path.startsWith(`${p}/`)),
      public: /\(public/.test(rest),
    });
  }
  return routes;
}

describe("the route rules in @botyard/core", () => {
  const documented = documentedRoutes();

  it("cover every documented route", () => {
    expect(documented.length).toBeGreaterThan(60);
    for (const route of documented) {
      const path = concrete(route.path);
      expect(isAdminRoute(route.method, path), `${route.method} ${route.path} admin`).toBe(route.admin);
      if (route.public) expect(isPublicRoute(path), `${route.method} ${route.path} public`).toBe(true);
      if (isPublicRoute(path)) expect(route.admin, `${route.method} ${route.path} is public and admin`).toBe(false);
    }
    expect(documented.filter((r) => r.admin).length).toBeGreaterThan(25);
  });

  it("make only the documented public routes public", () => {
    const publicOnes = documented.filter((r) => isPublicRoute(concrete(r.path))).map((r) => `${r.method} ${r.path}`);
    expect(publicOnes.sort()).toEqual(
      [
        "GET /api/health",
        "GET /api/health/live",
        "GET /api/health/ready",
        "GET /api/auth/config",
        "POST /api/auth/setup",
        "POST /api/auth/login",
        "GET /api/auth/oidc/start",
        "GET /api/auth/oidc/callback",
        "POST /api/auth/exchange",
        "POST /hooks/:endpointId",
        "POST /internal/events/wake",
        "GET /api/library/download/:token",
      ].sort(),
    );
  });
});

describe("every registered route", () => {
  let h: AuthHarness;
  let admin: Client;
  let member: Client;
  let anonymous: Client;
  let routes: { method: string; path: string }[];

  beforeAll(async () => {
    h = await startAuth({ modules: MODULES, env: { BOTYARD_COMPUTERS: "mock" } });
    admin = await h.bearer(ADMIN.email, ADMIN.password);
    await h.createUser(admin, { email: "member@example.org", password: "member password 1" });
    member = await h.bearer("member@example.org", "member password 1");
    anonymous = h.client({ origin: null });
    const seen = new Set<string>();
    routes = h.app.routes
      .filter((r) => r.method !== "ALL" && r.method !== "OPTIONS")
      .filter((r) => !seen.has(`${r.method} ${r.path}`) && seen.add(`${r.method} ${r.path}`));
  }, 60_000);
  afterAll(() => h?.close());

  async function call(client: Client, method: string, path: string) {
    if (path === "/api/events") {
      // A stream: only the status matters.
      const headers: Record<string, string> = client.bearer ? { authorization: `Bearer ${client.bearer}` } : {};
      const res = await h.app.request(path, { headers });
      await res.body?.cancel();
      return { status: res.status, code: undefined };
    }
    const res = await client.request(method, path, method === "GET" || method === "DELETE" ? undefined : {});
    return { status: res.status, code: res.json?.error?.code as string | undefined };
  }

  it("is registered and documented", () => {
    expect(routes.length).toBeGreaterThan(50);
    const documented = new Set(documentedRoutes().map((r) => `${r.method} ${r.path}`));
    const undocumented = routes.map((r) => `${r.method} ${r.path}`).filter((r) => !documented.has(r));
    expect(undocumented, "routes missing from the api.ts header").toEqual([]);
  });

  it("answers 401 without credentials unless it is public", async () => {
    for (const route of routes) {
      const path = concrete(route.path);
      const { status } = await call(anonymous, route.method, path);
      if (isPublicRoute(path)) expect(status, `${route.method} ${route.path}`).not.toBe(401);
      else expect(status, `${route.method} ${route.path}`).toBe(401);
    }
  }, 60_000);

  it("answers 403 to members exactly on admin routes", async () => {
    for (const route of routes) {
      const path = concrete(route.path);
      if (route.method === "POST" && (path === "/api/auth/logout" || path === "/api/auth/logout-all")) continue; // would end the member's session
      const { status, code } = await call(member, route.method, path);
      const label = `${route.method} ${route.path} -> ${status} ${code}`;
      if (isAdminRoute(route.method, path)) {
        expect(status, label).toBe(403);
        expect(code, label).toBe("forbidden");
      } else {
        expect(status, label).not.toBe(401);
        expect(code, label).not.toBe("forbidden");
      }
    }
  }, 60_000);

  it("lets admins through everywhere", async () => {
    for (const route of routes) {
      const path = concrete(route.path);
      if (route.method === "POST" && (path === "/api/auth/logout" || path === "/api/auth/logout-all")) continue;
      const { status, code } = await call(admin, route.method, path);
      expect(status, `${route.method} ${route.path} -> ${status} ${code}`).not.toBe(401);
      expect(code, `${route.method} ${route.path}`).not.toBe("forbidden");
    }
  }, 60_000);
});
