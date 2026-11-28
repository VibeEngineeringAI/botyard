/** What anonymous callers can make the server do, and what disabling an account stops. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { addressBucket } from "../../lib/security.ts";
import { ADMIN, startAuth, type AuthHarness } from "./test-helpers.ts";

const passwords = await vi.hoisted(async () => ({ hashes: 0 }));
vi.mock("./passwords.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./passwords.ts")>();
  return {
    ...original,
    hashPassword: (...args: Parameters<typeof original.hashPassword>) => {
      passwords.hashes++;
      return original.hashPassword(...args);
    },
  };
});

const harnesses: AuthHarness[] = [];
async function start(...args: Parameters<typeof startAuth>) {
  const harness = await startAuth(...args);
  harnesses.push(harness);
  return harness;
}
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.close()));
});

describe("client addresses", () => {
  it("count IPv6 per /64 and IPv4 one by one", () => {
    expect(addressBucket("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(addressBucket("2001:0db8:0001:0002::1")).toBe("2001:db8:1:2::/64");
    expect(addressBucket("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(addressBucket("::1")).toBe("0:0:0:0::/64");
    expect(addressBucket("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(addressBucket("::ffff:192.0.2.7")).toBe("192.0.2.7");
    expect(addressBucket("64:ff9b::192.0.2.7")).toBe("64:ff9b:0:0::/64");
    expect(addressBucket("192.0.2.7")).toBe("192.0.2.7");
    expect(addressBucket("unknown")).toBe("unknown");
  });

  it("from one IPv6 /64 share one sign-in budget", async () => {
    const h = await start({ env: { BOTYARD_TRUST_PROXY: "1" } });
    const from = (address: string) => h.client().request("POST", "/api/auth/login", { email: ADMIN.email, password: "wrong password" }, { "x-forwarded-for": address });
    for (let i = 1; i <= 10; i++) expect((await from(`2001:db8:1:2::${i.toString(16)}`)).status).toBe(401);
    // A new address in the same /64 is the same caller...
    expect((await from("2001:db8:1:2:ffff::1")).status).toBe(429);
    // ...one in the next /64 is not.
    expect((await from("2001:db8:1:3::1")).status).toBe(401);
  });
});

describe("setup", () => {
  it("does not hash a password unless setup is open and the code is right", async () => {
    const h = await start({ env: { BOTYARD_ADMIN_EMAIL: "", BOTYARD_ADMIN_PASSWORD: "" } });
    const body = (code: string) => ({ code, email: "first@example.org", name: "First", password: "first admin password" });
    passwords.hashes = 0;
    expect((await h.client().request("POST", "/api/auth/setup", body("WRONG-CODE"))).status).toBe(403);
    expect(passwords.hashes).toBe(0);
    expect((await h.client().request("POST", "/api/auth/setup", body(h.setupCodes[0]!))).status).toBe(200);
    expect(passwords.hashes).toBe(1);
    const done = await h.client().request("POST", "/api/auth/setup", body(h.setupCodes[0]!));
    expect(done.status).toBe(409);
    expect(done.json.error.code).toBe("setup_done");
    expect(passwords.hashes).toBe(1);
  });
});

describe("disabling an account", () => {
  it("stops what the person owns, like deleting it, and enabling it again does not restart anything", async () => {
    const h = await start();
    const stopped: string[] = [];
    h.ctx.userDeletedHooks.push(async (userId) => void stopped.push(userId));
    const admin = await h.login(ADMIN.email, ADMIN.password);
    const member = await h.createUser(admin, { email: "m@example.org", password: "member password 1" });
    expect((await admin.request("PATCH", `/api/users/${member.id}`, { name: "Renamed" })).status).toBe(200);
    expect(stopped).toEqual([]);
    expect((await admin.request("PATCH", `/api/users/${member.id}`, { disabled: true })).status).toBe(200);
    expect(stopped).toEqual([member.id]);
    // Saving it disabled again, or enabling it, runs nothing more.
    expect((await admin.request("PATCH", `/api/users/${member.id}`, { disabled: true })).status).toBe(200);
    expect((await admin.request("PATCH", `/api/users/${member.id}`, { disabled: false })).status).toBe(200);
    expect(stopped).toEqual([member.id]);
    expect((await admin.request("DELETE", `/api/users/${member.id}`)).status).toBe(200);
    expect(stopped).toEqual([member.id, member.id]);
  });
});
