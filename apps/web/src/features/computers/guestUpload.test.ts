/** The scripts run for real, in a scratch folder. BOTYARD_FILES_SHELL picks another shell, as in guestFiles.test.ts. */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExecResult } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { nextSessionGeneration } from "../../lib/connection.ts";
import { answerOf } from "./guestFiles.ts";
import { appendCommand, beginUploadCommand, discardCommand, MAX_UPLOAD_BYTES, publishCommand, UPLOAD_CHUNK_BYTES, uploadFile } from "./guestUpload.ts";

const shell = JSON.parse(process.env.BOTYARD_FILES_SHELL ?? '["sh","-c"]') as [string, ...string[]];

function sh(command: string): ExecResult {
  const [program, ...args] = shell;
  const r = spawnSync(program, [...args, command]);
  if (r.error) throw r.error;
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), exitCode: r.status, timedOut: false };
}
const ok = (command: string) => answerOf(sh(command));

/**
 * Runs each command for real, as the server would. `around` may act first, answer in place of the server, or
 * return "lost" to run the command and drop the answer.
 */
function serve(around: (n: number, command: string) => Response | "lost" | void = () => {}) {
  const commands: string[] = [];
  setFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { command } = JSON.parse(String(init?.body)) as { command: string };
    commands.push(command);
    const instead = around(commands.length, command);
    if (instead instanceof Response) return instead;
    const result = Response.json(sh(command));
    if (instead === "lost") throw new TypeError("Failed to fetch");
    return result;
  }) as typeof fetch);
  return commands;
}
const busy = () => Response.json({ error: { code: "too_many_commands", message: "You already have 2 commands running." } }, { status: 429 });

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "botyard-upload-")));
});
afterEach(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
  setFetch((...a) => globalThis.fetch(...a));
});

const some = (length: number) => Buffer.from(Array.from({ length }, (_, i) => (i * 31) % 256));

describe("uploadFile", () => {
  it("sends any bytes under any name", async () => {
    const names = ["it's", "$(touch pwned)", "`touch pwned`", "; touch pwned", "-rf", "a b  c", '"q"', "*", "\\n", "é🙂", " lead", ".env"];
    serve();
    for (const name of names) await uploadFile("c", dir, new File([some(300)], name));
    expect(readdirSync(dir).sort()).toEqual([...names].sort());
    for (const name of names) expect(readFileSync(join(dir, name)).equals(some(300))).toBe(true);
  }, 20_000);

  it("sends a file in pieces and leaves only the file", async () => {
    const data = some(UPLOAD_CHUNK_BYTES * 2 + 5);
    const progress: number[] = [];
    const commands = serve();
    await uploadFile("c", dir, new File([data], "big"), { onProgress: (done) => progress.push(done) });
    expect(readFileSync(join(dir, "big")).equals(data)).toBe(true);
    expect(statSync(join(dir, "big")).nlink).toBe(1);
    expect(commands).toHaveLength(5);
    expect(progress).toEqual([UPLOAD_CHUNK_BYTES, UPLOAD_CHUNK_BYTES * 2, data.length]);

    await uploadFile("c", dir, new File([], "empty"));
    expect(statSync(join(dir, "empty")).size).toBe(0);
  });

  it("keeps the largest command, with the longest path, inside what the computer accepts", () => {
    const deepest = `/${"'".repeat(255)}`.repeat(15);
    expect(appendCommand(deepest, MAX_UPLOAD_BYTES, new Uint8Array(UPLOAD_CHUNK_BYTES)).length).toBeLessThan(63 * 1024);
  });

  it("refuses what can't be sent before asking the computer", async () => {
    const commands = serve();
    await expect(uploadFile("c", dir, new File([new Uint8Array(MAX_UPLOAD_BYTES + 1)], "f"))).rejects.toThrow("over 2 MiB");
    await expect(uploadFile("c", dir, new File(["x"], "a\nb"))).rejects.toThrow("line breaks");
    const folder = Object.assign(new File([], "folder"), { arrayBuffer: () => Promise.reject(new DOMException("", "NotFoundError")) });
    await expect(uploadFile("c", dir, folder)).rejects.toThrow("Folders can't be uploaded");
    expect(commands).toHaveLength(0);
  });

  it("never replaces a file, folder or link, even one that appears at the last moment", async () => {
    writeFileSync(join(dir, "file"), "mine");
    mkdirSync(join(dir, "folder"));
    symlinkSync("nowhere", join(dir, "link"));
    serve();
    for (const name of ["file", "folder", "link"]) await expect(uploadFile("c", dir, new File(["x"], name))).rejects.toThrow("already exists");
    serve((n) => {
      if (n === 3) writeFileSync(join(dir, "late"), "mine");
    });
    await expect(uploadFile("c", dir, new File(["x"], "late"))).rejects.toThrow("already exists");
    expect(readFileSync(join(dir, "file"), "utf8")).toBe("mine");
    expect(readFileSync(join(dir, "late"), "utf8")).toBe("mine");
    expect(readdirSync(join(dir, "folder"))).toEqual([]);
    expect(lstatSync(join(dir, "link")).isSymbolicLink()).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(["file", "folder", "late", "link"]);
  });

  it("says when the folder is gone, isn't one, or can't be written", async () => {
    serve();
    writeFileSync(join(dir, "f"), "");
    await expect(uploadFile("c", join(dir, "gone"), new File(["x"], "x"))).rejects.toThrow("isn't there");
    await expect(uploadFile("c", join(dir, "f"), new File(["x"], "x"))).rejects.toThrow("isn't a folder");
    if (ok("printf botyard-files:; id -u").trim() === "0") return; // Nothing is read-only to root.
    chmodSync(dir, 0o500);
    await expect(uploadFile("c", dir, new File(["x"], "x"))).rejects.toThrow("isn't allowed to add files");
  });

  it("gets through lost answers and a busy moment without doing anything twice", async () => {
    const data = some(UPLOAD_CHUNK_BYTES + 5);
    // The answers to the first piece and to the publishing are lost after the work was done.
    const commands = serve((n) => (n === 1 ? busy() : n === 3 || n === 6 ? "lost" : undefined));
    await uploadFile("c", dir, new File([data], "f"));
    expect(commands).toHaveLength(7);
    expect(readFileSync(join(dir, "f")).equals(data)).toBe(true);
    expect(readdirSync(dir)).toEqual(["f"]);
  });

  it("cleans up when cancelled or when a piece fails", async () => {
    serve();
    const cancel = new AbortController();
    const data = some(UPLOAD_CHUNK_BYTES * 2);
    await expect(uploadFile("c", dir, new File([data], "f"), { signal: cancel.signal, onProgress: () => cancel.abort() })).rejects.toThrow();
    expect(readdirSync(dir)).toEqual([]);
    const commands = serve((n) => (n === 3 ? Response.json({ stdout: "", stderr: "", exitCode: 48, timedOut: false }) : undefined));
    await expect(uploadFile("c", dir, new File([data], "f"))).rejects.toThrow("disk may be full");
    expect(readdirSync(dir)).toEqual([]);
    expect(commands).toHaveLength(4);
  });

  it("sends nothing more once the person signs out or the computer stops", async () => {
    const data = some(UPLOAD_CHUNK_BYTES * 2);
    const signedOut = serve((n) => {
      if (n === 2) nextSessionGeneration();
    });
    await expect(uploadFile("c", dir, new File([data], "f"))).rejects.toThrow("session changed");
    expect(signedOut).toHaveLength(2);
    let running = true;
    const stopped = serve((n) => {
      if (n === 2) running = false;
    });
    await expect(uploadFile("c", dir, new File([data], "f"), { mayRun: () => running })).rejects.toThrow("was stopped");
    expect(stopped).toHaveLength(2);
    expect(existsSync(join(dir, "f"))).toBe(false);
  });
});

describe("scripts", () => {
  it("leaves old folders with names like its own alone, also when uploading into one", async () => {
    const old = new Date(Date.now() - 48 * 3600_000);
    const here = join(dir, ".botyard-upload-here");
    const kept = [here, join(here, ".botyard-upload-old"), join(here, `.botyard-upload-${"0".repeat(32)}`)];
    for (const folder of kept) {
      mkdirSync(folder);
      writeFileSync(join(folder, "part"), "mine");
    }
    for (const folder of kept.toReversed()) utimesSync(folder, old, old);
    serve();
    await uploadFile("c", here, new File(["x"], "f"));
    await expect(uploadFile("c", here, new File(["x"], "g"), { signal: AbortSignal.abort() })).rejects.toThrow();
    const cancel = new AbortController();
    await expect(uploadFile("c", here, new File(["x"], "g"), { signal: cancel.signal, onProgress: () => cancel.abort() })).rejects.toThrow();
    for (const folder of kept) expect(readFileSync(join(folder, "part"), "utf8")).toBe("mine");
    expect(readdirSync(here).sort()).toEqual([".botyard-upload-" + "0".repeat(32), ".botyard-upload-old", "f", "part"]);
  });
  it("removes only its own part, and keeps a folder that holds anything else", () => {
    const stage = join(dir, ".botyard-upload-x");
    ok(beginUploadCommand(dir, "f", stage));
    writeFileSync(join(stage, "other"), "mine");
    expect(() => ok(discardCommand(stage))).toThrow();
    expect(readdirSync(stage)).toEqual(["other"]);
  });
  it("does not bring an upload back when a piece arrives after the clean-up", () => {
    const stage = join(dir, ".botyard-upload-x");
    ok(beginUploadCommand(dir, "f", stage));
    ok(discardCommand(stage));
    expect(() => ok(appendCommand(stage, 0, some(3)))).toThrow("interrupted");
    expect(readdirSync(dir)).toEqual([]);
  });
  it("never publishes a file that isn't whole", () => {
    const stage = join(dir, ".botyard-upload-x");
    ok(beginUploadCommand(dir, "f", stage));
    ok(appendCommand(stage, 0, some(3)));
    expect(() => ok(appendCommand(stage, 9, some(3)))).toThrow("interrupted");
    expect(() => ok(publishCommand(dir, "f", stage, 4))).toThrow("interrupted");
    expect(existsSync(join(dir, "f"))).toBe(false);
  });
});
