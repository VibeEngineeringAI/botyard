import { fork } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SpawnError as CoreSpawnError } from "@botyard/core";
import { describe, expect, it } from "vitest";
import {
  ExportError,
  ImportError,
  MAX_GUEST_STDIO_SESSIONS,
  STDIO_MAX_BUFFER_BYTES,
  STDIO_MAX_STDERR_BYTES,
  SpawnError as ChildSpawnError,
  deadline,
  guestFileLimit,
  monotonicMs,
  outputLimit,
  truncated,
} from "./guest-values.ts";
import {
  ExportError as ProviderExportError,
  ImportError as ProviderImportError,
  SpawnError as ProviderSpawnError,
  deadline as providerDeadline,
  guestFileLimit as providerGuestFileLimit,
  monotonicMs as providerMonotonicMs,
  outputLimit as providerOutputLimit,
  truncated as providerTruncated,
} from "./provider.ts";
import {
  MAX_GUEST_STDIO_SESSIONS as PIPE_MAX_GUEST_STDIO_SESSIONS,
  STDIO_MAX_BUFFER_BYTES as PIPE_STDIO_MAX_BUFFER_BYTES,
  STDIO_MAX_STDERR_BYTES as PIPE_STDIO_MAX_STDERR_BYTES,
} from "./stdio-pipe.ts";

/** Removes JS/TS comments while preserving quoted strings and template literals. */
function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < source.length) {
        const c = source[i]!;
        out += c;
        i++;
        if (c === "\\") {
          if (i < source.length) { out += source[i]!; i++; }
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Extracts runtime module specifiers from a TypeScript file.
 * Ignores top-level `import type` and `export type` statements, but keeps `import { type X } from ...`
 * because Node's type stripping leaves an empty side-effect import (`import {} from ...`) that still loads the module.
 */
function runtimeSpecifiers(source: string): string[] {
  const code = stripComments(source);
  const specifiers: string[] = [];

  // Static import / export-from statements (including multiline and side-effect imports).
  const staticRe = /(?:^|[;\n])\s*(import|export)\s+(?:(type)\s+(?=[{*\w])|[\s\S]*?\bfrom\s+)?(['"])([^'"]+)\3/gm;
  for (const match of code.matchAll(staticRe)) {
    const stmt = match[0]!;
    const kind = match[1]!;
    const isTypeKeyword = match[2] === "type";
    const spec = match[4]!;
    if (isTypeKeyword) continue;
    // Skip `import type ... from "..."` and `export type ... from "..."` matched via the multiline branch.
    if (new RegExp(`^\\s*;?\\s*${kind}\\s+type\\b`).test(stmt.trimStart())) continue;
    // For `export`, only match re-exports with `from`.
    if (kind === "export" && !/\bfrom\s+['"]/.test(stmt)) continue;
    specifiers.push(spec);
  }

  // Dynamic import("...") calls.
  const dynamicRe = /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g;
  for (const match of code.matchAll(dynamicRe)) {
    specifiers.push(match[2]!);
  }

  return specifiers;
}

function isForbiddenPackage(specifier: string): boolean {
  return specifier === "@botyard/core"
    || specifier.startsWith("@botyard/core/")
    || specifier === "zod"
    || specifier.startsWith("zod/");
}

describe("kernel-child runtime import graph", () => {
  it("never reaches @botyard/core or zod through relative runtime imports", async () => {
    const entry = resolve(dirname(fileURLToPath(import.meta.url)), "kernel-child.ts");
    const visited = new Set<string>();
    const queue: { file: string; trail: string[] }[] = [{ file: entry, trail: ["kernel-child.ts"] }];
    const forbidden: string[] = [];

    while (queue.length > 0) {
      const { file, trail } = queue.shift()!;
      if (visited.has(file)) continue;
      visited.add(file);
      const source = await readFile(file, "utf8");
      for (const spec of runtimeSpecifiers(source)) {
        if (isForbiddenPackage(spec)) {
          forbidden.push(`${trail.join(" -> ")} -> ${spec}`);
        } else if (spec.startsWith("./") || spec.startsWith("../")) {
          const target = resolve(dirname(file), spec);
          queue.push({ file: target, trail: [...trail, spec] });
        }
      }
    }

    expect(visited.size).toBeGreaterThan(1);
    expect(forbidden).toEqual([]);
  });

  it("loads kernel-child.ts at runtime in Node without resolving @botyard/core or zod", async () => {
    const dir = await mkdtemp(join(tmpdir(), "botyard-child-imports-"));
    try {
      const logPath = join(dir, "resolved.log");
      const hookPath = join(dir, "hook.mjs");
      await writeFile(logPath, "");
      await writeFile(hookPath, `
        import { appendFileSync } from "node:fs";
        import { registerHooks } from "node:module";
        registerHooks({
          resolve(specifier, context, next) {
            const result = next(specifier, context);
            appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ specifier, url: result.url }) + "\\n");
            return result;
          },
        });
      `);
      const child = fork(new URL("./kernel-child.ts", import.meta.url), {
        execArgv: ["--import", pathToFileURL(hookPath).href],
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
          BOTYARD_WORKER_DIRECTORY: dir,
        },
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      try {
        await new Promise<void>((resolveReady, rejectReady) => {
          child.once("message", () => resolveReady());
          child.once("error", rejectReady);
          child.once("exit", (code, sig) => rejectReady(new Error(`kernel-child exited early (${code ?? sig})`)));
        });
      } finally {
        const exited = new Promise<void>(r => child.once("exit", () => r()));
        child.kill("SIGKILL");
        await exited;
      }

      const loaded = (await readFile(logPath, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map(line => JSON.parse(line) as { specifier: string; url: string });
      expect(loaded.length).toBeGreaterThan(0);
      const offenders = loaded.filter(
        entry => isForbiddenPackage(entry.specifier)
          || entry.url.includes("/packages/core/")
          || entry.url.includes("/zod/"),
      );
      expect(offenders).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("guest-values re-exports and error parity", () => {
  it("preserves provider.ts and stdio-pipe.ts exports and @botyard/core SpawnError identity", () => {
    expect(ProviderSpawnError).toBe(CoreSpawnError);
    expect(ProviderExportError).toBe(ExportError);
    expect(ProviderImportError).toBe(ImportError);
    expect(providerGuestFileLimit).toBe(guestFileLimit);
    expect(providerOutputLimit).toBe(outputLimit);
    expect(providerTruncated).toBe(truncated);
    expect(providerMonotonicMs).toBe(monotonicMs);
    expect(providerDeadline).toBe(deadline);
    expect(PIPE_MAX_GUEST_STDIO_SESSIONS).toBe(MAX_GUEST_STDIO_SESSIONS);
    expect(PIPE_STDIO_MAX_BUFFER_BYTES).toBe(STDIO_MAX_BUFFER_BYTES);
    expect(PIPE_STDIO_MAX_STDERR_BYTES).toBe(STDIO_MAX_STDERR_BYTES);
  });

  it("matches @botyard/core SpawnError name, reason and message for every reason", () => {
    const reasons: CoreSpawnError["reason"][] = ["not_found", "permission_denied", "limit_exceeded", "invalid"];
    for (const reason of reasons) {
      const child = new ChildSpawnError(reason);
      const core = new CoreSpawnError(reason);
      expect(child.name).toBe(core.name);
      expect(child.reason).toBe(core.reason);
      expect(child.message).toBe(core.message);
    }
  });
});
