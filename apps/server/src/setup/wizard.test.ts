import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { checkEnv } from "./check-env.ts";
import { envValue, mergeEnv } from "./files.ts";
import { IDENTITY_PRESETS } from "./identity.ts";
import type { Prompt } from "./prompt.ts";
import { publicUrl, runWizard, type WizardFlags } from "./wizard.ts";

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "botyard-setup-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const TENANT = "1B2C3D4E-0000-4000-8000-000000000000";
const ISSUER = `https://login.microsoftonline.com/${TENANT.toLowerCase()}/v2.0`;
const discovery = (issuer: string): typeof fetch => async () =>
  Response.json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/keys` });
const unreachable: typeof fetch = async () => { throw new Error("offline"); };

async function run(flags: WizardFlags, options: { env?: Record<string, string>; prompt?: Prompt; fetch?: typeof fetch } = {}) {
  const said: string[] = [];
  await runWizard({ flags, env: {}, root: dir, out: dir, from: dir, say: (line) => said.push(line), fetch: unreachable, ...options });
  return said.join("\n");
}
const file = (name: string) => readFileSync(join(dir, name), "utf8");

/** Answers in order, checked the way the terminal checks them. */
function scripted(...answers: string[]): Prompt {
  const next = () => {
    if (!answers.length) throw new Error("Asked more than expected.");
    return answers.shift()!;
  };
  return {
    say: () => {},
    text: async (_question, { fallback, check } = {}) => { const answer = next() || fallback || ""; return check && answer ? check(answer) : answer; },
    secret: async () => next(),
    choose: async (_question, options, fallback) => { const answer = next(); return options.find((option) => option.id === answer)?.id ?? fallback; },
    close: () => {},
  };
}

it("needs no answers for one machine", async () => {
  const said = await run({});
  expect(parseEnv(file(".env"))).toEqual({ BOTYARD_PUBLIC_URL: "http://localhost:8787", BOTYARD_PORT: "8787" });
  expect(said).toContain("setup code");
  expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);
});

it("sets up Microsoft sign-in from a tenant ID, with settings the server accepts", async () => {
  const said = await run({}, {
    prompt: scripted("compose", "botyard.example.com", "anthropic", "sk-ant", "entra", TENANT, "client", "s3cret $x", "Boss@Example.com, b@example.com", "everyone"),
    fetch: discovery(ISSUER),
  });
  const env = parseEnv(file(".env")) as Record<string, string>;
  expect(env).toMatchObject({
    BOTYARD_PUBLIC_URL: "https://botyard.example.com", ANTHROPIC_API_KEY: "sk-ant", BOTYARD_OIDC_ISSUER: ISSUER, BOTYARD_OIDC_CLIENT_SECRET: "s3cret $x",
    BOTYARD_ADMIN_EMAILS: "boss@example.com,b@example.com", BOTYARD_OIDC_TRUST_EMAIL: "1", BOTYARD_OIDC_AUTO_CREATE: "1",
  });
  expect(checkEnv(env)).toEqual([]);
  expect(said).toContain("https://botyard.example.com/api/auth/oidc/callback");
  expect(said).not.toContain("s3cret");
});

it("admits only invited people through Google unless told otherwise", async () => {
  await run({ sso: "google", url: "https://b.example.com", "client-id": "c", admins: "a@example.com" }, { fetch: discovery("https://accounts.google.com") });
  expect(parseEnv(file(".env"))).toMatchObject({ BOTYARD_OIDC_AUTO_CREATE: "0", BOTYARD_OIDC_TRUST_EMAIL: "0" });
});

it("keeps the rest of an existing .env, and running it again changes nothing", async () => {
  writeFileSync(join(dir, ".env"), "# mine\nBOTYARD_SEED=on\nBOTYARD_PUBLIC_URL=http://old\nBOTYARD_PUBLIC_URL=http://older\n", { mode: 0o644 });
  await run({ url: "http://localhost:9000" });
  const first = file(".env");
  expect(first).toContain("# mine\nBOTYARD_SEED=on\nBOTYARD_PUBLIC_URL=http://localhost:9000\n");
  expect(first).not.toContain("old");
  expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);
  await run({ url: "http://localhost:9000" });
  expect(file(".env")).toBe(first);
});

it("writes nothing when the identity provider cannot be reached or an answer is missing", async () => {
  const sso = { sso: "okta", "sso-issuer": "https://x.okta.com", "client-id": "c", admins: "a@example.com" };
  await expect(run(sso)).rejects.toThrow("Could not reach the identity provider");
  await expect(run({ model: "openai" })).rejects.toThrow("Set OPENAI_API_KEY");
  await expect(run({ target: "kubernetes" })).rejects.toThrow("--url is needed");
  await expect(run({ target: "nomad" })).rejects.toThrow("must be one of compose, kubernetes");
  expect(existsSync(join(dir, ".env"))).toBe(false);
  await run({ ...sso, "skip-checks": true });
  expect(existsSync(join(dir, ".env"))).toBe(true);
});

it("keeps secrets out of the Helm values and never replaces an encryption key", async () => {
  const flags = { target: "kubernetes", url: "https://b.example.com", model: "openai", registry: "reg.example.com/team/", tag: "v1", "ingress-class": "nginx" };
  const said = await run(flags, { env: { OPENAI_API_KEY: 'sk-"secret"' } });
  const values = file("botyard-values.yaml");
  const secrets = file("botyard-secret.yaml");
  expect(values).toContain('repository: "reg.example.com/team/botyard-server"');
  expect(values).not.toContain("sk-");
  expect(secrets).toMatch(/secret-key: "[0-9a-f]{64}"/);
  expect(secrets).toContain('OPENAI_API_KEY: "sk-\\"secret\\""');
  expect(statSync(join(dir, "botyard-secret.yaml")).mode & 0o777).toBe(0o600);
  expect(said).toContain("apply -f botyard-secret.yaml");
  await expect(run(flags, { env: { OPENAI_API_KEY: "sk" } })).rejects.toThrow("already exists");
  expect(file("botyard-secret.yaml")).toBe(secrets);
});

it("reads back every value it can write to .env", () => {
  for (const value of ["plain", "a b#c", '$HOME "x" \\n `y`', "ünï", ""]) expect(parseEnv(mergeEnv("", { X: value })).X).toBe(value);
  expect(() => envValue("it's")).toThrow("single quote");
});

it("takes only an address without a path", () => {
  expect(publicUrl("Botyard.Example.com/")).toBe("https://botyard.example.com");
  for (const wrong of ["https://x.example/app", "ftp://x.example", "https://u:p@x.example", "not an address"]) expect(() => publicUrl(wrong)).toThrow("Use only the start");
});

it("refuses Microsoft's shared tenants, whose issuer never matches", () => {
  const entra = IDENTITY_PRESETS.find((preset) => preset.id === "entra")!;
  expect(entra.issuer(TENANT)).toBe(ISSUER);
  expect(() => entra.issuer("common")).toThrow("tenant ID");
});
