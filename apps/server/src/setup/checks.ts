/**
 * Is this workspace ready for a team? The same checks run in `botyard doctor`
 * (before or beside a running server) and in the web client's Setup section.
 */
import { statfs, access } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { keys, type DocumentStore, type ObjectStore, type Provider, type SetupCheck, type User } from "@botyard/core";
import type { Config } from "../context.ts";
import { queryAll } from "../lib/http.ts";
import { SECRET_KEY_FILENAME } from "../lib/secret-file.ts";
import { loadAuthSettings, ssoNamesAdmins } from "../lib/security.ts";
import { minFreeBytes } from "../modules/library/config.ts";
import { createOidc, OidcError } from "../modules/auth/oidc.ts";
import { checkEnv } from "./check-env.ts";

const TIMEOUT_MS = 5_000;
const MiB = 1024 * 1024;

export interface SetupCheckInput {
  config: Config;
  /** The open stores, or why they could not be opened. */
  stores: { docs: DocumentStore; objects: ObjectStore } | { error: string };
  now?: () => number;
  fetch?: typeof fetch;
}

type Result = Omit<SetupCheck, "id" | "title">;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const exists = (path: string, mode = constants.F_OK) => access(path, mode).then(() => true, () => false);

async function within<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`No answer within ${TIMEOUT_MS / 1000} seconds.`)), TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function settings(config: Config): Result {
  const problems = checkEnv(config.env);
  if (!problems.length) return { status: "ok", message: "Every setting is known and has a usable value." };
  return {
    status: problems.some((problem) => problem.level === "error") ? "error" : "warning",
    message: problems.map((problem) => problem.message).join(" "),
    fix: "Correct them where the server's environment is set, then restart it. docs/SETTINGS.md lists every setting.",
  };
}

const isLoopback = (host: string) => host === "localhost" || host === "[::1]" || /^127\./.test(host);

async function address(config: Config, fetchImpl: typeof fetch): Promise<Result> {
  const url = URL.parse(config.publicUrl);
  if (!url || !["http:", "https:"].includes(url.protocol)) {
    return { status: "error", message: `"${config.publicUrl}" is not an address a browser can open.`, fix: "Set BOTYARD_PUBLIC_URL to the exact address people will open, such as https://botyard.example.com." };
  }
  if (isLoopback(url.hostname)) {
    return {
      status: "todo",
      message: `${url.origin} works only on this machine, so nobody else can sign in.`,
      fix: "For a team, set BOTYARD_PUBLIC_URL to the address people will open.",
    };
  }
  if (url.protocol === "http:") {
    return { status: "warning", message: `${url.origin} is not encrypted, so passwords and sessions can be read on the network.`, fix: "Put Botyard behind https and set BOTYARD_PUBLIC_URL to the https address." };
  }
  try {
    const response = await fetchImpl(new URL("/api/health", url), { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body = (await response.json()) as { version?: unknown };
    if (typeof body?.version !== "string") throw new Error("not Botyard");
  } catch {
    return {
      status: "warning",
      message: `The server could not reach itself at ${url.origin}.`,
      fix: "If the address opens in your browser, this is only the server's network and you can ignore it. Otherwise check DNS, the certificate and the proxy or ingress.",
    };
  }
  return { status: "ok", message: `Botyard answers at ${url.origin}.` };
}

async function encryption(config: Config): Promise<Result> {
  const { env } = config;
  if (env.BOTYARD_SECRET_KEY?.trim() || env.BOTYARD_SECRET_KEYS?.trim()) {
    return { status: "ok", message: "The encryption key comes from the server's environment. Keep a copy somewhere safe: without it, stored provider keys cannot be read." };
  }
  if (config.documents === "memory") return { status: "warning", message: "A built-in development key is in use because records are kept in memory only." };
  const generate = "Set BOTYARD_SECRET_KEY to the output of `openssl rand -hex 32`, and keep it.";
  if (config.documents !== "sqlite" || env.BOTYARD_AUTO_SECRET_KEY === "0") return { status: "error", message: "No encryption key is set, so the server will not start.", fix: generate };
  const path = join(resolve(config.dataDir), SECRET_KEY_FILENAME);
  if (!(await exists(path))) return { status: "ok", message: `A key will be generated at ${path} on first start. Back it up then.` };
  return { status: "ok", message: `The key is in ${path}. Include that file in your backups: without it, stored provider keys cannot be read.` };
}

async function ping(stores: SetupCheckInput["stores"], which: "docs" | "objects", driver: string): Promise<Result> {
  const fix = "Check the storage settings, the credentials and that the server can reach the service.";
  if ("error" in stores) return { status: "error", message: stores.error, fix };
  try {
    await within(stores[which].ping());
  } catch (error) {
    return { status: "error", message: `${driver}: ${message(error)}`, fix };
  }
  if (driver === "memory") return { status: "warning", message: "Kept in memory only. Everything is lost when the server stops.", fix: "Choose a lasting driver before you use it for real work." };
  return { status: "ok", message: `${driver} is reachable and writable.` };
}

async function disk(config: Config): Promise<Result> {
  try {
    const { bavail, bsize } = await statfs(resolve(config.dataDir));
    const free = bavail * bsize;
    const floor = minFreeBytes(config.env);
    const shown = `${(free / 1024 / MiB).toFixed(1)} GiB free in ${resolve(config.dataDir)}.`;
    if (free < floor) return { status: "error", message: `${shown} No computer starts below ${Math.round(floor / MiB)} MiB.`, fix: "Free some space or use a larger volume." };
    // One default computer disk is 2 GiB, plus its snapshot.
    if (free < floor + 5 * 1024 * MiB) return { status: "warning", message: `${shown} That is little room for computer disks and their snapshots.`, fix: "Use a larger volume before adding many bots." };
    return { status: "ok", message: shown };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "ok", message: `${resolve(config.dataDir)} will be created on first start.` };
    return { status: "error", message: message(error) };
  }
}

async function computers(config: Config): Promise<Result> {
  if (config.env.BOTYARD_COMPUTERS === "mock") return { status: "warning", message: "Bots get pretend computers, which run nothing.", fix: "Remove BOTYARD_COMPUTERS=mock to give them real ones." };
  if (config.env.BOTYARD_RUNNER_URLS?.trim()) return { status: "ok", message: "Computers run on separate runners. Their state is on the Computers page." };
  // Debian keeps these in /usr/sbin, which a service's PATH may leave out; the coordinator looks there too.
  const folders = [...(config.env.PATH ?? process.env.PATH ?? "").split(delimiter), "/usr/sbin", "/sbin"].filter(Boolean);
  const missing: string[] = [];
  for (const tool of ["mkfs.ext4", "e2fsck", "resize2fs"]) {
    const found = await Promise.all(folders.map((folder) => exists(join(folder, tool), constants.X_OK)));
    if (!found.includes(true)) missing.push(tool);
  }
  if (missing.length) return { status: "error", message: `Computers cannot start: ${missing.join(", ")} not found.`, fix: "Install e2fsprogs on the server, or use the Botyard image, which has it." };
  return { status: "ok", message: "This server has the tools it needs to run computers." };
}

async function sso(config: Config, now: () => number, fetchImpl: typeof fetch): Promise<Result> {
  let auth;
  try {
    auth = loadAuthSettings(config);
  } catch (error) {
    return { status: "error", message: message(error) };
  }
  const { oidc } = auth;
  if (!oidc) return { status: "todo", message: "People sign in with a password each.", fix: "To use your company's sign-in, run pnpm botyard setup, or see Single sign-on in docs/RUNNING.md." };
  const callback = `${config.publicUrl}/api/auth/oidc/callback`;
  try {
    // Reads and checks the provider's published configuration; nothing is sent to it.
    await createOidc(oidc, now, fetchImpl).begin(callback);
  } catch (error) {
    return { status: "error", message: error instanceof OidcError ? error.message : message(error), fix: "Check BOTYARD_OIDC_ISSUER and that the server can reach it." };
  }
  return {
    status: "ok",
    message: `${oidc.name} answers. Its client must allow the redirect address ${callback}.${ssoNamesAdmins(oidc) ? "" : " Admins are chosen in Settings, not by the provider."}`,
  };
}

async function models(docs: DocumentStore): Promise<Result> {
  const providers = (await within(queryAll<Provider>(docs, keys.workspace, { prefix: keys.provider("") }))).map((doc) => doc.data);
  const real = providers.filter((provider) => provider.kind !== "mock");
  if (!real.length) return { status: "todo", message: "Only the demo model is set up, so bots give canned answers.", fix: "Add a model provider under Models." };
  return { status: "ok", message: `Connected: ${real.map((provider) => provider.name).join(", ")}. Test each one under Models.` };
}

async function people(docs: DocumentStore, config: Config): Promise<Result> {
  const users = (await within(queryAll<User>(docs, keys.workspace, { prefix: keys.user("") }))).map((doc) => doc.data).filter((user) => !user.disabled);
  const admins = users.filter((user) => user.role === "admin").length;
  if (!users.length) return { status: "todo", message: "No accounts exist yet.", fix: "Open the setup link the server prints when it starts, or sign in with single sign-on." };
  const count = `${users.length} ${users.length === 1 ? "person" : "people"}, ${admins} ${admins === 1 ? "admin" : "admins"}.`;
  // With a mapping, each sign-in sets the role again, so promoting someone in Settings would not last.
  const mapped = ssoNamesAdmins(loadAuthSettings(config).oidc);
  const add = mapped ? "Add a second person to BOTYARD_ADMIN_EMAILS or your admin group." : "Make a second person an admin under Users.";
  if (!admins) return { status: "error", message: `${count} Nobody can manage Botyard.`, fix: "Set BOTYARD_ADMIN_EMAILS to an admin's address and have them sign in with single sign-on." };
  if (admins < 2) return { status: "todo", message: `${count} If that admin leaves or loses access, nobody can manage Botyard.`, fix: add };
  return { status: "ok", message: count };
}

export async function runSetupChecks({ config, stores, now = Date.now, fetch: fetchImpl = fetch }: SetupCheckInput): Promise<SetupCheck[]> {
  const stored = (run: (docs: DocumentStore, config: Config) => Promise<Result>) =>
    "error" in stores
      ? undefined // Said once, under storage.
      : run(stores.docs, config).catch((error: unknown): Result => ({ status: "error", message: message(error) }));
  const checks: [SetupCheck["id"], string, Promise<Result> | Result | undefined][] = [
    ["settings", "Settings", settings(config)],
    ["address", "Address", address(config, fetchImpl)],
    ["encryption", "Encryption key", encryption(config)],
    ["documents", "Records", ping(stores, "docs", config.documents)],
    ["objects", "Files", ping(stores, "objects", config.objects)],
    ["disk", "Disk space", disk(config)],
    ["computers", "Computers", computers(config)],
    ["sso", "Single sign-on", sso(config, now, fetchImpl)],
    ["models", "Models", stored(models)],
    ["people", "People", stored(people)],
  ];
  const done = await Promise.all(checks.map(async ([id, title, result]) => ({ id, title, result: await result })));
  return done.flatMap(({ id, title, result }) => (result ? [{ id, title, ...result }] : []));
}
