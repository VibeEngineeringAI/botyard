/**
 * The file manager's side of `POST /api/computers/:id/exec`. The server has no file routes for a
 * computer, so each action is one of the fixed shell scripts below. Nothing the person types or the
 * computer answers becomes shell syntax: names and paths only enter a script through `shellQuote`.
 *
 * The scripts keep to what both BusyBox (Alpine) and GNU/dash (Debian) offer. Everything that comes
 * back is treated as untrusted data, because a bot controls its computer.
 */
import type { ExecResult } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { captureSession, isCurrentSession, withinSession, type SessionTicket } from "../../lib/session.ts";

/** Entries read from one folder. With 255-byte names, twice over for links, this stays inside the server's 256 KiB of output. */
export const MAX_ENTRIES = 400;
/** Bytes per read: as base64 with line breaks this stays inside the same limit. */
export const CHUNK_BYTES = 180 * 1024;
export const PREVIEW_BYTES = 128 * 1024;
/** Each chunk is its own command and lease on the computer, so large files are refused rather than pulled through in pieces. */
export const MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024;
/** A limit as people read it: "5 MiB". */
export const mebibytes = (limit: number) => `${limit / 1024 / 1024} MiB`;
const TIMEOUT_MS = 15_000;

/** Printed before any answer: a login shell runs the computer's own profile first, which may print too. */
const MARK = "botyard-files:";

export type EntryKind = "folder" | "file" | "link" | "other";

export interface FileEntry {
  name: string;
  kind: EntryKind;
  /** A folder, or a link to one. */
  opensAsFolder: boolean;
  size: number;
  modifiedAt: number;
  /** False when the name is not valid UTF-8: what we were sent is not the real name, so it can't be acted on. */
  usable: boolean;
}

export interface FolderListing {
  /** The real path, with links resolved. */
  path: string;
  entries: FileEntry[];
  /** How many entries the folder has, which can be more than `entries`. */
  total: number;
}

export interface FileChunk {
  bytes: Uint8Array<ArrayBuffer>;
  size: number;
  /** Changes when the file does. */
  version: string;
}

export interface FilePreview {
  /** Null when the file is not UTF-8 text. */
  text: string | null;
  size: number;
  truncated: boolean;
}

/** A failure with a sentence for the person. */
export class ComputerFilesError extends Error {
  /** The command was cut off, so it may or may not have done its work. */
  readonly unsure: boolean;
  constructor(message: string, unsure = false) {
    super(message);
    this.name = "ComputerFilesError";
    this.unsure = unsure;
  }
}

export function shellQuote(value: string): string {
  if (value.includes("\0")) throw new ComputerFilesError("A name can't contain a null character.");
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** An absolute path without `.`, `..` or doubled slashes, or null when `input` is not absolute. */
export function normalizePath(input: string): string | null {
  if (!input.startsWith("/") || input.includes("\0")) return null;
  const parts: string[] = [];
  for (const part of input.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

export function quotePath(path: string): string {
  const clean = normalizePath(path);
  if (clean === null) throw new ComputerFilesError("Enter a full path, starting with /.");
  return shellQuote(clean);
}

export function joinPath(folder: string, name: string): string {
  return folder === "/" ? `/${name}` : `${folder}/${name}`;
}

export function parentPath(path: string): string {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

/** Why `name` can't be a file or folder name, or null when it can. */
export function nameProblem(name: string): string | null {
  if (!name.trim()) return "Enter a name.";
  if (name === "." || name === "..") return "That name is reserved.";
  if (name.includes("/")) return "A name can't contain /.";
  if (/[\u0000-\u001f\u007f]/.test(name)) return "A name can't contain line breaks or control characters.";
  if (new TextEncoder().encode(name).length > 255) return "That name is too long.";
  return null;
}

const SYSTEM_FOLDERS = new Set(["bin", "boot", "dev", "etc", "lib", "lib32", "lib64", "libx32", "proc", "run", "sbin", "sys", "usr"]);

/** Folders whose contents keep the computer working, and the top level itself: shown, never changed from here. */
export function isSystemFolder(path: string): boolean {
  return path === "/" || SYSTEM_FOLDERS.has(path.split("/")[1] ?? "");
}

export const EXIT = { missing: 40, exists: 41, denied: 42, folder: 43, special: 44, notFolder: 45, notEmpty: 46, readOnly: 47, notSaved: 48, interrupted: 49 } as const;

const EXIT_MESSAGES: Record<number, string> = {
  [EXIT.missing]: "It isn't there any more.",
  [EXIT.exists]: "Something with that name already exists.",
  [EXIT.denied]: "The computer's user isn't allowed to open it.",
  [EXIT.folder]: "It is a folder, not a file.",
  [EXIT.special]: "It isn't a regular file, so it can't be read.",
  [EXIT.notFolder]: "It isn't a folder.",
  [EXIT.notEmpty]: "The folder isn't empty. Only empty folders can be deleted here.",
  [EXIT.readOnly]: "The computer's user isn't allowed to add files to this folder.",
  [EXIT.notSaved]: "The computer couldn't save the file. Its disk may be full.",
  [EXIT.interrupted]: "The upload was interrupted on the computer. Try again.",
};

/** `null` opens the home folder of the computer's user. */
export function listCommand(path: string | null): string {
  return `p=${path === null ? '"${HOME:-/}"' : quotePath(path)}
[ -e "$p" ] || exit ${EXIT.missing}
[ -d "$p" ] || exit ${EXIT.notFolder}
[ -r "$p" ] || exit ${EXIT.denied}
cd -- "$p" 2>/dev/null || exit ${EXIT.denied}
d=$(pwd -P; printf x); d=\${d%?x}
set --
n=0
for f in * .*; do
  case $f in .|..) continue;; esac
  [ -e "$f" ] || [ -L "$f" ] || continue
  n=$((n+1))
  [ "$n" -gt ${MAX_ENTRIES} ] || set -- "$@" "$f"
done
printf '${MARK}%s\\0%s\\0%s\\0' "$d" "$n" "$#"
for f in "$@"; do
  if [ -L "$f" ] && [ -d "$f" ]; then printf '%s\\0' "$f"; fi
done
printf '\\0'
[ "$#" -eq 0 ] || stat -c '%f %s %Y %n/' -- "$@" 2>/dev/null
printf '\\0'`;
}

export function readCommand(path: string, offset: number, length: number): string {
  return `p=${quotePath(path)}
[ -e "$p" ] || exit ${EXIT.missing}
[ ! -d "$p" ] || exit ${EXIT.folder}
[ -f "$p" ] || exit ${EXIT.special}
[ -r "$p" ] || exit ${EXIT.denied}
v=$(stat -L -c '%s %Y' -- "$p") || exit 1
printf '${MARK}%s\\0' "$v"
tail -c +${offset + 1} -- "$p" | head -c ${length} | base64
printf '\\0'`;
}

export function createFolderCommand(path: string): string {
  return `p=${quotePath(path)}
if [ -e "$p" ] || [ -L "$p" ]; then exit ${EXIT.exists}; fi
mkdir -- "$p"`;
}

/** `-n` and `-T` keep a name that appears at the last moment from being replaced or moved into; the last test tells whether that happened. */
export function renameCommand(from: string, to: string): string {
  return `p=${quotePath(from)}
q=${quotePath(to)}
[ -e "$p" ] || [ -L "$p" ] || exit ${EXIT.missing}
if [ -e "$q" ] || [ -L "$q" ]; then exit ${EXIT.exists}; fi
mv -n -T -- "$p" "$q" || exit 1
if [ -e "$p" ] || [ -L "$p" ]; then exit ${EXIT.exists}; fi`;
}

/** Deletes one file, one link (never what it points to) or one empty folder. */
export function deleteCommand(path: string, kind: EntryKind): string {
  const missing = `p=${quotePath(path)}
[ -e "$p" ] || [ -L "$p" ] || exit ${EXIT.missing}
`;
  if (kind !== "folder") return `${missing}rm -- "$p"`;
  return `${missing}[ -d "$p" ] && [ ! -L "$p" ] || exit ${EXIT.notFolder}
for f in "$p"/* "$p"/.*; do
  case \${f##*/} in .|..) continue;; esac
  if [ -e "$f" ] || [ -L "$f" ]; then exit ${EXIT.notEmpty}; fi
done
rmdir -- "$p"`;
}

const UNREADABLE = "The computer sent an answer Botyard couldn't read. Try again.";

/** What a script printed after the marker. Throws the reason when it did not finish well. */
export function answerOf(result: ExecResult): string {
  if (result.timedOut) throw new ComputerFilesError("The computer took too long to answer. Try again.", true);
  if (result.exitCode !== 0) {
    const known = result.exitCode === null ? undefined : EXIT_MESSAGES[result.exitCode];
    if (known) throw new ComputerFilesError(known);
    const detail = result.stderr.trim().split("\n").at(-1)?.slice(0, 200);
    throw new ComputerFilesError(detail ? `The computer couldn't do that: ${detail}` : "The computer couldn't do that.");
  }
  const at = result.stdout.indexOf(MARK);
  return at < 0 ? "" : result.stdout.slice(at + MARK.length);
}

export function parseListing(answer: string): FolderListing {
  // Paths and names can hold anything but NUL, so NUL separates the parts; its absence at the end means the output was cut.
  const parts = answer.split("\0");
  const [path, total, shown] = parts;
  const linksEnd = parts.indexOf("", 3);
  if (parts.length < 6 || !path || !/^\d+$/.test(total!) || linksEnd !== parts.length - 3 || normalizePath(path) !== path) {
    throw new ComputerFilesError(UNREADABLE);
  }
  const folderLinks = new Set(parts.slice(3, linksEnd));
  const entries: FileEntry[] = [];
  // A name has no "/", so "/" and a line break can only be the end of an entry.
  for (const line of parts[linksEnd + 1]!.split("/\n")) {
    if (!line) continue;
    const match = /^([0-9a-f]+) (\d+) (-?\d+) ([^/]+)$/.exec(line);
    if (!match) throw new ComputerFilesError(UNREADABLE);
    const name = match[4]!;
    const format = Number.parseInt(match[1]!, 16) & 0o170000;
    const kind: EntryKind = format === 0o040000 ? "folder" : format === 0o100000 ? "file" : format === 0o120000 ? "link" : "other";
    entries.push({
      name,
      kind,
      opensAsFolder: kind === "folder" || (kind === "link" && folderLinks.has(name)),
      size: Number(match[2]),
      modifiedAt: Number(match[3]) * 1000,
      usable: !name.includes("\ufffd"),
    });
  }
  // A few can vanish between the two looks, but none at all means `stat` did not work.
  if (Number(shown) > 0 && entries.length === 0) throw new ComputerFilesError(UNREADABLE);
  const names = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  entries.sort((a, b) => Number(b.opensAsFolder) - Number(a.opensAsFolder) || names.compare(a.name, b.name));
  return { path, entries, total: Number(total) };
}

export function parseChunk(answer: string): FileChunk {
  const [version, encoded, end] = answer.split("\0");
  const size = /^(\d+) -?\d+$/.exec(version ?? "")?.[1];
  if (size === undefined || encoded === undefined || end === undefined) throw new ComputerFilesError(UNREADABLE);
  let binary: string;
  try {
    binary = atob(encoded.replace(/\s/g, ""));
  } catch {
    throw new ComputerFilesError(UNREADABLE);
  }
  return { bytes: Uint8Array.from(binary, (c) => c.charCodeAt(0)), size: Number(size), version: version! };
}

/** `cut` says more of the file follows, so a character may be split at the end. */
export function decodeText(bytes: Uint8Array, cut: boolean): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: cut });
  } catch {
    return null; // `fatal` throws on anything that is not UTF-8.
  }
}

/**
 * One command at a time. The server lets a person run only two at once across all computers, and
 * clicking through folders must not use up the one they may want for a command of their own.
 */
let last: Promise<unknown> = Promise.resolve();

export interface RunOptions {
  signal?: AbortSignal;
  session?: SessionTicket;
  /** Asked right before sending: a command sent to a computer that has been stopped would start it again. */
  mayRun?: () => boolean;
}

export function run(computerId: string, command: string, { signal, session = captureSession(), mayRun }: RunOptions = {}): Promise<string> {
  const turn = last.then(async () => {
    signal?.throwIfAborted();
    // What one person asked for must not run as whoever signs in while it waits.
    if (!isCurrentSession(session)) throw new ComputerFilesError("You signed out before this could run.");
    if (mayRun && !mayRun()) throw new ComputerFilesError("The computer was stopped before this finished.");
    return answerOf(await api.computers.exec(computerId, { command, timeoutMs: TIMEOUT_MS }, signal));
  });
  last = turn.catch(() => {}); // The caller gets the failure; the next command only waits for the end.
  return turn;
}

export async function listFolder(computerId: string, path: string | null, signal?: AbortSignal): Promise<FolderListing> {
  return parseListing(await run(computerId, listCommand(path), { signal }));
}

export async function previewFile(computerId: string, path: string, signal?: AbortSignal): Promise<FilePreview> {
  const { bytes, size } = parseChunk(await run(computerId, readCommand(path, 0, PREVIEW_BYTES), { signal }));
  const truncated = size > bytes.length;
  return { text: decodeText(bytes, truncated), size, truncated };
}

export interface TransferOptions extends Pick<RunOptions, "signal" | "mayRun"> {
  onProgress?: (done: number, total: number) => void;
}

/** The whole file, up to MAX_DOWNLOAD_BYTES. Rejects rather than return a mix of two versions. */
export function readFile(computerId: string, path: string, { onProgress, ...options }: TransferOptions = {}): Promise<Blob> {
  return withinSession(async (session) => {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let read = 0;
    let version: string | undefined;
    for (;;) {
      const chunk = parseChunk(await run(computerId, readCommand(path, read, CHUNK_BYTES), { ...options, session }));
      if (chunk.size > MAX_DOWNLOAD_BYTES) {
        throw new ComputerFilesError(`Files over ${mebibytes(MAX_DOWNLOAD_BYTES)} can't be downloaded here. Ask the bot to share it in the chat.`);
      }
      version ??= chunk.version;
      if (chunk.version !== version) throw new ComputerFilesError("The file changed while it was being downloaded. Try again.");
      chunks.push(chunk.bytes);
      read += chunk.bytes.length;
      if (read === chunk.size) return new Blob(chunks, { type: "application/octet-stream" });
      if (chunk.bytes.length === 0 || read > chunk.size) throw new ComputerFilesError("The file changed while it was being downloaded. Try again.");
      onProgress?.(read, chunk.size);
    }
  });
}

export async function createFolder(computerId: string, path: string): Promise<void> {
  await run(computerId, createFolderCommand(path));
}

export async function renameEntry(computerId: string, from: string, to: string): Promise<void> {
  await run(computerId, renameCommand(from, to));
}

export async function deleteEntry(computerId: string, path: string, kind: EntryKind): Promise<void> {
  await run(computerId, deleteCommand(path, kind));
}
