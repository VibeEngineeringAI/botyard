import { MemoryDocumentStore } from "@botyard/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestApp } from "../../app.ts";
import { createAuthModule } from "./index.ts";
import { setupBanner, setupLinks } from "./setup-banner.ts";

const CODE = "ABCDE-FGHJK-MNPQR-STVWX";

describe("setup links", () => {
  it("puts the code in the fragment of the public URL when the server serves the web client", () => {
    expect(setupLinks(CODE, "https://botyard.example.org/", ["https://botyard.example.org"], true)).toEqual([
      `https://botyard.example.org/setup#code=${CODE}`,
    ]);
  });

  it("lists the web client's own origin first when the server serves only the API", () => {
    expect(setupLinks(CODE, "http://localhost:8787", ["http://localhost:8787", "http://localhost:5181"], false)).toEqual([
      `http://localhost:5181/setup#code=${CODE}`,
      `http://localhost:8787/setup#code=${CODE}`,
    ]);
  });

  it("writes a banner where every line a person needs mentions the setup code", () => {
    const banner = setupBanner(CODE, ["http://a.test/setup#code=X", "http://b.test/setup#code=X"], 5);
    const matches = banner.split("\n").filter((line) => /setup code/i.test(line));
    expect(matches).toEqual([
      `  Botyard setup code: ${CODE}`,
      "  Open this link to use the setup code: http://a.test/setup#code=X",
      "  Or open this link to use the setup code: http://b.test/setup#code=X",
      "  A new setup code is printed each time the server starts.",
    ]);
    expect(banner).toContain("Codes from the last 5 starts work until the first admin exists.");
  });
});

describe("setup code at startup", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps stdout one JSON record per line and prints the banner on stderr", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => (stdout.push(String(chunk)), true));
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => (stderr.push(String(chunk)), true));
    let code = "";
    const app = await createTestApp({
      docs: new MemoryDocumentStore(),
      silent: false,
      modules: [createAuthModule({ passwordCost: 2 ** 10, onSetupCode: (value) => (code = value) })],
      config: {
        publicUrl: "https://botyard.example.org",
        env: { BOTYARD_LOG_FORMAT: "json", BOTYARD_WEB_DIR: "/app/web" },
      },
    });
    await app.close();
    vi.restoreAllMocks();

    expect(code).toMatch(/^[A-Z0-9]{5}(-[A-Z0-9]{5}){3}$/);
    const records = stdout.join("").trimEnd().split("\n").map((line) => JSON.parse(line) as { scope: string; msg: string });
    expect(records).toContainEqual(expect.objectContaining({
      scope: "auth",
      msg: `No accounts exist yet. Create the first admin in the app with this one-time setup code: ${code}`,
    }));
    const banner = stderr.join("");
    expect(banner).toContain(`Botyard setup code: ${code}`);
    expect(banner).toContain(`Open this link to use the setup code: https://botyard.example.org/setup#code=${code}`);
    expect(() => JSON.parse(banner)).toThrow();
  });

  it("prints no banner once an admin exists", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const app = await createTestApp({
      silent: false,
      modules: [createAuthModule({ passwordCost: 2 ** 10 })],
      config: { env: { BOTYARD_LOG_FORMAT: "json", BOTYARD_ADMIN_EMAIL: "admin@example.org", BOTYARD_ADMIN_PASSWORD: "correct horse battery" } },
    });
    await app.close();
    expect(write.mock.calls.map(([chunk]) => String(chunk)).join("")).not.toContain("setup code");
  });
});
