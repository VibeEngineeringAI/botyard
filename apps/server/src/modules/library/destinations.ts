/**
 * Sending a Library file somewhere outside Botyard: into a folder the server can write to, or as
 * the body of an HTTP request. Both stream the object; neither holds a whole file in memory.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, rename, unlink, type FileHandle } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { keys, type FileDestination, type Install } from "@botyard/core";
import { HttpError, type AppContext } from "../../context.ts";
import { secretAad } from "../../lib/secret-rotation.ts";
import { ToolServerRefused, type ToolServerGuard } from "../marketplace/toolservers.ts";
import { expandSpec, templateNames } from "../marketplace/validate.ts";
import { fitsFileSystem } from "./names.ts";

/** What is sent: the object's bytes and what they must add up to. */
export interface Outgoing {
  body: ReadableStream<Uint8Array>;
  bytes: number;
  sha256: string;
  contentType: string;
}

const isCode = (error: unknown, ...codes: string[]) => codes.includes((error as NodeJS.ErrnoException)?.code ?? "");
const where = (destination: FileDestination, segments: string[]) => segments.length ? `${destination.name} (${segments.join("/")})` : destination.name;
const existsError = (destination: FileDestination, segments: string[], name: string) =>
  new HttpError(409, "exists", `A file called "${name}" is already in ${where(destination, segments)}. Send it under another name.`);

/** Writes every byte of `chunk`; a file handle may accept part of a buffer at a time. */
async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
    offset += bytesWritten;
  }
}

/** The temporary name a file is written under before it takes its own: hidden, unique, and short enough. */
function partialName(name: string): string {
  const suffix = `.partial-${randomBytes(8).toString("hex")}`;
  let stem = name;
  while (Buffer.byteLength(`.${stem}${suffix}`) > 255) stem = [...stem].slice(0, -1).join("");
  return `.${stem}${suffix}`;
}

/**
 * What the person reads when the server's own file system refuses: never the host path, which Node puts
 * in its error messages. The full error goes to the server log.
 */
function folderError(destination: FileDestination, error: unknown): unknown {
  if (error instanceof HttpError || (error as { name?: string })?.name === "AbortError") return error;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOSPC" || code === "EDQUOT") return new HttpError(507, "destination_full", `${destination.name} is full, so the file was not sent.`);
  if (code === "EACCES" || code === "EROFS" || code === "EPERM") {
    return new HttpError(503, "destination_unavailable", `The server cannot write to ${destination.name}. An admin needs to check its folder's permissions.`);
  }
  if (code) return new HttpError(502, "destination_failed", `${destination.name} did not take the file: the server could not write it (${code}).`);
  return error;
}

/**
 * Writes the file to `<folder.path>/<segments>/<name>`. Missing folders are made; a folder in the path
 * that is a symbolic link, or anything but a folder, is refused, and the folder written to is checked
 * to still be the one inside the destination before the file takes its name. The bytes go to a hidden
 * temporary file opened with O_EXCL|O_NOFOLLOW, are checked against the record's size and SHA-256 and
 * flushed, and the file is then hard-linked to its name, which never replaces a file (409 `exists`).
 * The temporary file is removed whatever happens. File system errors become sentences without paths.
 */
export async function sendToFolder(
  destination: FileDestination, segments: string[], name: string, file: Outgoing, signal?: AbortSignal,
  log?: (message: string, extra?: Record<string, unknown>) => void,
): Promise<void> {
  try {
    await writeToFolder(destination, segments, name, file, signal);
  } catch (error) {
    const mapped = folderError(destination, error);
    if (mapped !== error) log?.("A file could not be written to a folder destination.", { destination: destination.id, error: String(error) });
    throw mapped;
  }
}

/** lstat, with undefined for a path that does not exist; any other failure is thrown. */
const lstatIfAny = (path: string) => lstat(path).catch((error: unknown) => {
  if (isCode(error, "ENOENT")) return undefined;
  throw error;
});

async function writeToFolder(destination: FileDestination, segments: string[], name: string, file: Outgoing, signal?: AbortSignal): Promise<void> {
  if (!destination.folder) throw new Error("A folder destination needs a path.");
  if (!fitsFileSystem(name)) throw new HttpError(400, "invalid_name", "The file name is too long for the destination's folder.");
  let root: string;
  try {
    root = await realpath(destination.folder.path);
    if (!(await lstat(root)).isDirectory()) throw new Error("not a folder");
  } catch (error) {
    if (isCode(error, "EACCES", "EPERM")) throw error;
    throw new HttpError(503, "destination_unavailable", `${destination.name} cannot be reached right now: its folder is missing on the server.`);
  }
  let dir = root;
  for (const segment of segments) {
    const next = join(dir, segment);
    let info = await lstatIfAny(next);
    if (!info) {
      await mkdir(next, { mode: 0o755 }).catch((error: unknown) => {
        if (!isCode(error, "EEXIST")) throw error;
      });
      info = await lstat(next);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new HttpError(400, "invalid_folder", `"${segment}" in ${destination.name} is not a plain folder, so nothing can be sent into it.`);
    }
    dir = next;
  }
  const changed = () => new HttpError(400, "invalid_folder", `The folder in ${destination.name} changed while the file was being sent. Try again.`);
  const stillInside = async () => {
    if (await realpath(dir) !== dir) throw changed();
  };
  await stillInside();
  const target = join(dir, name);
  if (await lstatIfAny(target)) throw existsError(destination, segments, name);

  const partial = join(dir, partialName(name));
  const handle = await open(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  let linked = false;
  try {
    const hash = createHash("sha256");
    let bytes = 0;
    try {
      await file.body.pipeTo(new WritableStream<Uint8Array>({
        async write(chunk) {
          bytes += chunk.byteLength;
          if (bytes > file.bytes) throw new Error("The stored file is larger than its record says.");
          hash.update(chunk);
          await writeAll(handle, chunk);
        },
      }), signal ? { signal } : {});
      if (bytes !== file.bytes || hash.digest("hex") !== file.sha256) {
        throw new HttpError(500, "damaged", "The stored file does not match its checksum, so it was not sent.");
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    signal?.throwIfAborted();
    await stillInside();
    try {
      await link(partial, target);
      linked = true;
    } catch (error) {
      if (isCode(error, "EEXIST")) throw existsError(destination, segments, name);
      // Some network and FUSE file systems have no hard links. Renaming then checks first, which
      // leaves a moment in which a file arriving under the same name would be replaced.
      if (!isCode(error, "EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK")) throw error;
      if (await lstatIfAny(target)) throw existsError(destination, segments, name);
      await rename(partial, target);
      linked = true;
    }
    // A folder on the path may have been swapped for a link to somewhere else between the check above
    // and the link: then the file landed outside the destination, and is taken back. Someone who can
    // change the destination's folders can still race this check too (no portable openat/linkat here);
    // the destination's folder must not be writable by anyone the server does not trust.
    if (await realpath(target).then((real) => real !== target, () => true)) {
      await unlink(target).catch(() => {});
      throw changed();
    }
    // The file itself is synced; a folder that cannot be synced only makes the new name less durable.
    await syncFolder(dir).catch(() => {});
  } finally {
    await unlink(partial).catch((error: unknown) => {
      if (!isCode(error, "ENOENT")) throw error;
    });
  }
  if (!linked) throw new Error("The file was not sent.");
}

/** Makes a new name in `dir` durable. Some file systems cannot sync a folder; the file itself is synced already. */
async function syncFolder(dir: string): Promise<void> {
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The secrets of the Marketplace install `itemId`, to fill `${NAME}` templates in a destination's headers. */
async function installSecrets(ctx: AppContext, destination: FileDestination, itemId: string | undefined): Promise<Record<string, string>> {
  if (!itemId) return {};
  const install = await ctx.docs.get<Install>(keys.workspace, keys.install(itemId));
  if (!install) throw new HttpError(503, "destination_unavailable", `${destination.name} needs the ${itemId} connection, which is not installed.`);
  const secrets: Record<string, string> = {};
  for (const [secret, encrypted] of Object.entries(install.data.secretsEnc)) {
    try {
      secrets[secret] = ctx.secrets.decrypt(encrypted, { aad: secretAad.install(itemId, secret), allowUnbound: true });
    } catch {
      throw new HttpError(503, "destination_unavailable", `The saved secrets of the ${itemId} connection cannot be read. Save them again on its Marketplace page.`);
    }
  }
  return secrets;
}

/** The request URL: `{folder}` and `{name}` filled in, each folder name encoded on its own. */
export function destinationUrl(template: string, segments: string[], name: string): string {
  return template
    .replaceAll("{folder}", segments.map(encodeURIComponent).join("/"))
    .replaceAll("{name}", encodeURIComponent(name));
}

/** Timeouts of a send over HTTP. */
export interface HttpTimeouts {
  /** Until the connection (and TLS) is up. */
  connectMs: number;
  /** Longest silence on the connection: nothing sent or received. */
  idleMs: number;
}

export const DEFAULT_HTTP_TIMEOUTS: HttpTimeouts = { connectMs: 30_000, idleMs: 120_000 };

/**
 * Sends the file as the body of one request to the destination's URL, with its headers filled from the
 * install's secrets; a header naming a secret without a saved value stops the send instead of going out
 * empty. The URL passes the tool-server guard (public addresses unless BOTYARD_MCP_ALLOW opens others) and
 * the connection goes to the address it checked. Redirects are not followed. An answer before the whole
 * file is sent ends the request at once. The answer's body is never read into an error: it could repeat
 * a header.
 */
export async function sendToHttp(
  ctx: AppContext, guard: ToolServerGuard, destination: FileDestination, segments: string[], name: string, file: Outgoing, signal?: AbortSignal,
  timeouts: HttpTimeouts = DEFAULT_HTTP_TIMEOUTS,
): Promise<void> {
  const http = destination.http;
  if (!http) throw new Error("An http destination needs a URL.");
  const refused = (reason: string) => new HttpError(502, "destination_refused", `${destination.name} cannot be reached: ${reason}`);
  let headers: Record<string, string>;
  let url: URL;
  let address: string;
  try {
    const spec = { transport: "http" as const, url: http.url, headers: http.headers };
    const secrets = await installSecrets(ctx, destination, http.install);
    const missing = templateNames(spec).filter((secret) => !secrets[secret]);
    if (missing.length) {
      const where = http.install ? `the ${http.install} connection` : "a Marketplace connection, and none is set";
      throw new HttpError(503, "destination_unavailable", `${destination.name} needs the ${missing.join(", ")} secret of ${where}, which has no saved value. Save it on the connection's Marketplace page.`);
    }
    const expanded = expandSpec(spec, secrets);
    headers = expanded.transport === "http" ? expanded.headers : {};
    url = new URL(destinationUrl(http.url, segments, name));
    const problem = guard.urlProblem({ source: "", mcp: { transport: "http", url: url.href, headers: {} } });
    if (problem) throw refused(problem);
    try {
      address = await guard.addressFor(url.hostname);
    } catch (error) {
      if (error instanceof ToolServerRefused) throw refused(error.message);
      throw new HttpError(502, "destination_failed", `${destination.name} cannot be reached: its address does not resolve.`);
    }
  } catch (error) {
    await file.body.cancel().catch(() => {});
    throw error;
  }
  const family = isIP(address);
  const pinned = ((_name: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    if (options.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  }) as LookupFunction;

  let timedOut: "connect" | "idle" | undefined;
  const { status, whole } = await new Promise<{ status: number; whole: boolean }>((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const source = Readable.fromWeb(file.body as import("node:stream/web").ReadableStream<Uint8Array>);
    // Bytes handed to the request so far. With Content-Length set, a destination may answer as soon as the
    // last byte arrives, before the request stream has finished: that is a whole upload, not a refusal.
    // Handed over is not yet sent, though: see `whole` below.
    let sent = 0;
    source.on("data", (chunk: Uint8Array) => { sent += chunk.byteLength; });
    const outgoing = send(url, {
      method: http.method,
      headers: { ...headers, "content-type": file.contentType, "content-length": String(file.bytes) },
      lookup: pinned,
      ...(signal ? { signal } : {}),
    }, (incoming) => {
      const answered = incoming.statusCode ?? 0;
      // Nothing more is sent once the destination has answered: an answer before the whole file is a refusal,
      // and the request is ended there rather than left to finish sending.
      // Whole: the request finished, or every byte was handed over and none is still waiting in the request's
      // or the socket's buffer (the destination answered on the last byte, before the stream's end arrived).
      const whole = outgoing.writableFinished
        || (sent >= file.bytes && outgoing.writableLength === 0 && (outgoing.socket?.writableLength ?? 0) === 0);
      if (!whole) {
        source.unpipe(outgoing);
        source.destroy();
        outgoing.destroy();
        resolve({ status: answered, whole });
        return;
      }
      incoming.resume();
      incoming.on("end", () => resolve({ status: answered, whole }));
      incoming.on("error", reject);
    });
    const connectTimer = setTimeout(() => {
      timedOut = "connect";
      outgoing.destroy(new Error("connect timeout"));
    }, timeouts.connectMs);
    outgoing.on("socket", (socket) => {
      const connected = () => clearTimeout(connectTimer);
      if (!socket.connecting) connected();
      socket.once(url.protocol === "https:" ? "secureConnect" : "connect", connected);
    });
    outgoing.setTimeout(timeouts.idleMs, () => {
      timedOut ??= "idle";
      outgoing.destroy(new Error("idle timeout"));
    });
    outgoing.on("close", () => clearTimeout(connectTimer));
    outgoing.on("error", reject);
    source.on("error", (error) => outgoing.destroy(error));
    source.pipe(outgoing);
  }).catch((error: unknown) => {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : error;
    if (timedOut === "connect") throw new HttpError(504, "destination_timeout", `${destination.name} did not accept a connection within ${Math.round(timeouts.connectMs / 1000)} seconds.`);
    if (timedOut === "idle") throw new HttpError(504, "destination_timeout", `${destination.name} stopped responding for ${Math.round(timeouts.idleMs / 1000)} seconds, so the file may not have arrived.`);
    throw new HttpError(502, "destination_failed", `${destination.name} did not take the file: the connection failed.`);
  });
  if (status >= 200 && status < 300) {
    if (whole) return;
    throw new HttpError(502, "destination_failed", `${destination.name} answered before it had the whole file, so the file may not have arrived.`);
  }
  if (status === 409 || status === 412) throw existsError(destination, segments, name);
  if (status >= 300 && status < 400) throw new HttpError(502, "destination_failed", `${destination.name} answered with a redirect, which is not followed.`);
  throw new HttpError(502, "destination_failed", `${destination.name} did not take the file (it answered with status ${status}).`);
}
