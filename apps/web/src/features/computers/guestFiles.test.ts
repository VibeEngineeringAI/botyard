/**
 * The scripts run for real, in a scratch folder. BOTYARD_FILES_SHELL picks another shell, as a JSON
 * array that the script is added to, e.g. '["docker","exec","<container>","sh","-lc"]' with TMPDIR mounted there.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExecResult } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { nextSessionGeneration } from "../../lib/connection.ts";
import {
  answerOf,
  CHUNK_BYTES,
  createFolderCommand,
  decodeText,
  deleteCommand,
  isSystemFolder,
  listCommand,
  listFolder,
  MAX_DOWNLOAD_BYTES,
  MAX_ENTRIES,
  nameProblem,
  normalizePath,
  parentPath,
  parseChunk,
  parseListing,
  previewFile,
  readCommand,
  readFile,
  renameCommand,
  shellQuote,
} from "./guestFiles.ts";

const shell = JSON.parse(process.env.BOTYARD_FILES_SHELL ?? '["sh","-c"]') as [string, ...string[]];
const OUTPUT_LIMIT = 256 * 1024;

function sh(command: string): ExecResult {
  const [program, ...args] = shell;
  const r = spawnSync(program, [...args, command], { maxBuffer: 16 * 1024 * 1024 });
  if (r.error) throw r.error;
  expect(r.stdout.length).toBeLessThan(OUTPUT_LIMIT);
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), exitCode: r.status, timedOut: false };
}
const list = (path: string) => parseListing(answerOf(sh(listCommand(path))));

const nasty = ["it's", "$(touch pwned)", "`touch pwned`", "; touch pwned", "-rf", "a\nb", "a b  c", '"q"', "*", "\\n", "é🙂", " lead"];

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "botyard-files-")));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  setFetch((...a) => globalThis.fetch(...a));
});

describe("paths and names", () => {
  it("normalizes absolute paths and refuses others", () => {
    expect(normalizePath("/a//b/./../c/")).toBe("/a/c");
    expect(normalizePath("/../..")).toBe("/");
    expect(normalizePath("a/b")).toBeNull();
    expect(normalizePath("/a\0b")).toBeNull();
    expect(parentPath("/a")).toBe("/");
    expect(parentPath("/a/b")).toBe("/a");
    expect(() => listCommand("relative")).toThrow("full path");
    expect(() => shellQuote("a\0b")).toThrow();
  });
  it("says what is wrong with a name", () => {
    for (const bad of ["", "  ", ".", "..", "a/b", "a\nb", "é".repeat(128)]) expect(nameProblem(bad)).not.toBeNull();
    for (const good of [".env", "-rf", "it's", "é"]) expect(nameProblem(good)).toBeNull();
  });
  it("knows the system folders", () => {
    for (const p of ["/", "/etc", "/usr/local/bin"]) expect(isSystemFolder(p)).toBe(true);
    for (const p of ["/home/bot", "/etcetera", "/root"]) expect(isSystemFolder(p)).toBe(false);
  });
});

describe("scripts", () => {
  it("lists kinds, sizes and names that look like shell syntax, folders first", () => {
    for (const name of nasty) writeFileSync(join(dir, name), "hello");
    mkdirSync(join(dir, "z folder"));
    writeFileSync(join(dir, ".hidden"), "");
    symlinkSync("z folder", join(dir, "to-folder"));
    symlinkSync("nowhere", join(dir, "broken"));
    execFileSync("mkfifo", [join(dir, "pipe")]);
    const listing = list(dir);
    expect(listing.path).toBe(dir);
    expect(listing.total).toBe(nasty.length + 5);
    const by = new Map(listing.entries.map((e) => [e.name, e]));
    for (const name of nasty) expect(by.get(name)).toMatchObject({ kind: "file", size: 5, opensAsFolder: false, usable: true });
    expect(by.get("to-folder")).toMatchObject({ kind: "link", opensAsFolder: true });
    expect(by.get("broken")).toMatchObject({ kind: "link", opensAsFolder: false });
    expect(by.get("pipe")).toMatchObject({ kind: "other" });
    expect(listing.entries.slice(0, 2).map((e) => e.name)).toEqual(["to-folder", "z folder"]);
    expect(Math.abs(by.get("it's")!.modifiedAt - Date.now())).toBeLessThan(60_000);
    expect(existsSync(join(dir, "pwned"))).toBe(false);
  });
  it("resolves links, handles an empty folder, and tells missing from not a folder", () => {
    mkdirSync(join(dir, "real"));
    symlinkSync("real", join(dir, "link"));
    writeFileSync(join(dir, "f"), "");
    expect(list(join(dir, "link"))).toEqual({ path: join(dir, "real"), entries: [], total: 0 });
    expect(() => list(join(dir, "gone"))).toThrow("isn't there");
    expect(() => list(join(dir, "f"))).toThrow("isn't a folder");
  });
  it("opens the home folder when no path is given", () => {
    expect(parseListing(answerOf(sh(listCommand(null)))).path).toMatch(/^\//);
  });
  it("bounds a large folder with the longest names inside the output limit", () => {
    mkdirSync(join(dir, "many"));
    for (let i = 0; i < MAX_ENTRIES + 7; i++) symlinkSync("/", join(dir, "many", String(i).padStart(255, "x")));
    const listing = list(join(dir, "many"));
    expect(listing.entries).toHaveLength(MAX_ENTRIES);
    expect(listing.total).toBe(MAX_ENTRIES + 7);
  });
  it("reads any bytes, in parts, from any name", () => {
    const data = Buffer.from(Array.from({ length: 100_000 }, (_, i) => (i * 7) % 256));
    for (const name of nasty) {
      writeFileSync(join(dir, name), data);
      const chunk = parseChunk(answerOf(sh(readCommand(join(dir, name), 10, 1000))));
      expect(chunk.size).toBe(data.length);
      expect(Buffer.from(chunk.bytes).equals(data.subarray(10, 1010))).toBe(true);
    }
  });
  it("keeps the largest read inside the output limit", () => {
    writeFileSync(join(dir, "big"), Buffer.alloc(CHUNK_BYTES + 1));
    expect(parseChunk(answerOf(sh(readCommand(join(dir, "big"), 0, CHUNK_BYTES)))).bytes).toHaveLength(CHUNK_BYTES);
  });
  it("refuses to read what isn't a regular file", () => {
    execFileSync("mkfifo", [join(dir, "pipe")]);
    expect(() => answerOf(sh(readCommand(join(dir, "pipe"), 0, 10)))).toThrow("regular file");
    expect(() => answerOf(sh(readCommand(dir, 0, 10)))).toThrow("is a folder");
  });
  it("creates, renames and deletes without replacing anything", () => {
    for (const name of nasty) {
      const made = join(dir, name);
      const moved = join(dir, `${name} 2`);
      answerOf(sh(createFolderCommand(made)));
      expect(() => answerOf(sh(createFolderCommand(made)))).toThrow("already exists");
      answerOf(sh(renameCommand(made, moved)));
      expect(existsSync(made)).toBe(false);
      answerOf(sh(deleteCommand(moved, "folder")));
      expect(existsSync(moved)).toBe(false);
    }
    writeFileSync(join(dir, "a"), "a");
    writeFileSync(join(dir, "b"), "b");
    mkdirSync(join(dir, "d"));
    expect(() => answerOf(sh(renameCommand(join(dir, "a"), join(dir, "b"))))).toThrow("already exists");
    expect(() => answerOf(sh(renameCommand(join(dir, "a"), join(dir, "d"))))).toThrow("already exists");
    expect(() => answerOf(sh(renameCommand(join(dir, "gone"), join(dir, "c"))))).toThrow("isn't there");
    expect(readFileSync(join(dir, "b"), "utf8")).toBe("b");
    expect(existsSync(join(dir, "pwned"))).toBe(false);
  });
  it("deletes only the link, only empty folders, and never a folder in place of a file", () => {
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "d", ".keep"), "");
    symlinkSync("d", join(dir, "link"));
    expect(() => answerOf(sh(deleteCommand(join(dir, "d"), "folder")))).toThrow("isn't empty");
    expect(() => answerOf(sh(deleteCommand(join(dir, "link"), "folder")))).toThrow("isn't a folder");
    expect(() => answerOf(sh(deleteCommand(join(dir, "d"), "file")))).toThrow("couldn't do that");
    answerOf(sh(deleteCommand(join(dir, "link"), "link")));
    expect(() => lstatSync(join(dir, "link"))).toThrow();
    expect(existsSync(join(dir, "d", ".keep"))).toBe(true);
  });
});

describe("answers", () => {
  const ok = (stdout: string): ExecResult => ({ stdout, stderr: "", exitCode: 0, timedOut: false });
  it("skips what the login shell printed and rejects output that was cut or malformed", () => {
    expect(parseListing(answerOf(ok("Welcome!\nbotyard-files:/\0" + "0\0" + "0\0\0\0")))).toEqual({ path: "/", entries: [], total: 0 });
    for (const bad of ["", "/\0", "/\0" + "1\0" + "1\0\0", "/\0" + "1\0" + "1\0\0\0", "/a/../b\0" + "0\0" + "0\0\0\0", "/\0" + "1\0" + "1\0\0nonsense/\n\0"]) {
      expect(() => parseListing(bad)).toThrow("couldn't read");
    }
    for (const bad of ["", "5 1\0aGVs", "x\0\0", "5 1\0%%%\0"]) expect(() => parseChunk(bad)).toThrow("couldn't read");
  });
  it("marks a name that isn't UTF-8 as unusable", () => {
    expect(parseListing("/\0" + "1\0" + "1\0\0" + "81a4 3 0 a\ufffd/\n\0").entries[0]).toMatchObject({ usable: false });
  });
  it("tells text from other bytes, allowing for a character cut in half", () => {
    const euro = new TextEncoder().encode("a€");
    expect(decodeText(euro.subarray(0, 3), true)).toBe("a");
    expect(decodeText(euro.subarray(0, 3), false)).toBeNull();
    expect(decodeText(new Uint8Array([65, 0]), false)).toBeNull();
    expect(decodeText(new Uint8Array(), false)).toBe("");
  });
});

describe("over the API", () => {
  /** Runs each command for real, as the server would, and records how many were in flight at once. */
  function serve(before?: (n: number) => void) {
    const seen = { commands: 0, active: 0, most: 0 };
    setFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.active++;
      seen.most = Math.max(seen.most, seen.active);
      seen.commands++;
      before?.(seen.commands);
      await new Promise((resolve) => setTimeout(resolve, 1));
      const { command } = JSON.parse(String(init?.body)) as { command: string };
      const out = Response.json(sh(command));
      seen.active--;
      return out;
    }) as typeof fetch);
    return seen;
  }
  it("puts a file together from its parts, one command at a time", async () => {
    const data = Buffer.from(Array.from({ length: CHUNK_BYTES * 2 + 5 }, (_, i) => (i * 31) % 256));
    writeFileSync(join(dir, "f"), data);
    const seen = serve();
    const [blob, listing] = await Promise.all([readFile("c", join(dir, "f")), listFolder("c", dir)]);
    expect(Buffer.from(await blob.arrayBuffer()).equals(data)).toBe(true);
    expect(listing.entries).toHaveLength(1);
    expect(seen).toMatchObject({ commands: 4, most: 1 });
  });
  it("downloads an empty file, and refuses one that is too large or changes on the way", async () => {
    writeFileSync(join(dir, "empty"), "");
    writeFileSync(join(dir, "large"), Buffer.alloc(MAX_DOWNLOAD_BYTES + 1));
    writeFileSync(join(dir, "f"), Buffer.alloc(CHUNK_BYTES + 1));
    serve((n) => {
      if (n === 4) writeFileSync(join(dir, "f"), Buffer.alloc(CHUNK_BYTES + 2));
    });
    expect((await readFile("c", join(dir, "empty"))).size).toBe(0);
    await expect(readFile("c", join(dir, "large"))).rejects.toThrow("over 1 MiB");
    await expect(readFile("c", join(dir, "f"))).rejects.toThrow("changed");
  });
  it("previews only the beginning of a long file, and goes on after a failure", async () => {
    writeFileSync(join(dir, "log"), "é".repeat(100_000));
    serve();
    await expect(previewFile("c", join(dir, "gone"))).rejects.toThrow("isn't there");
    const preview = await previewFile("c", join(dir, "log"));
    expect(preview).toMatchObject({ size: 200_000, truncated: true });
    expect(preview.text).toBe("é".repeat(64 * 1024));
  });
  it("drops a waiting command when the session changes", async () => {
    const seen = serve((n) => {
      if (n === 1) nextSessionGeneration();
    });
    const first = listFolder("c", dir);
    const second = listFolder("c", dir);
    await expect(second).rejects.toThrow("signed out");
    await Promise.allSettled([first]);
    expect(seen.commands).toBe(1);
  });
  it("does not go on with a download as the next person", async () => {
    writeFileSync(join(dir, "f"), Buffer.alloc(CHUNK_BYTES + 1));
    const seen = serve(() => nextSessionGeneration());
    await expect(readFile("c", join(dir, "f"))).rejects.toThrow();
    expect(seen.commands).toBe(1);
  });
});
