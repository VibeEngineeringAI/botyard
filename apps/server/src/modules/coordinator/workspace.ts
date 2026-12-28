import type { Computer, GuestProcess } from "@botyard/core";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { HttpError, notFound, type AppContext } from "../../context.ts";
import { sessionIdOf, viewerOf } from "../../lib/auth.ts";
import { readJson } from "../../lib/http.ts";
import { ImportError, ExportError } from "./provider.ts";
import type { Coordinator } from "./coordinator.ts";
import { terminalCommand, type TerminalOptions } from "./terminal.ts";
import { dimensions } from "./terminal-schema.ts";

const maxBytes = 256 * 1024 * 1024;
const sessionTtl = 10 * 60 * 1000;
const history = 128 * 1024;
const path = z.string().max(4096).regex(/^\/[^\0]+$/).refine(p => p.split("/").slice(1).every(part => part && part !== "." && part !== ".."));
const id = z.uuid();
const command = z.discriminatedUnion("action", [
  dimensions.extend({ action: z.literal("open") }),
  dimensions.extend({ action: z.literal("resize"), id }),
  z.object({ action: z.literal("input"), id, data: z.string().min(1).max(8192) }),
  z.object({ action: z.literal("read"), id, cursor: z.int().nonnegative() }),
  z.object({ action: z.literal("close"), id }),
  z.object({ action: z.literal("upload"), path, size: z.int().min(1).max(maxBytes) }),
  z.object({ action: z.literal("status"), id }),
  z.object({ action: z.literal("finish"), id }),
  z.object({ action: z.literal("download"), path }),
]);

interface Session {
  owner: string;
  expires: number;
  close(): Promise<void>;
}
interface Shell extends Session {
  kind: "shell";
  proc: GuestProcess;
  buffer: Buffer;
  cursor: number;
  ended: boolean;
  readers: Set<() => void>;
}
interface Upload extends Session {
  kind: "upload";
  path: string;
  key: string;
  size: number;
  offset: number;
  busy: boolean;
  cancel: AbortController;
  finishing?: Promise<void>;
  writer: WritableStreamDefaultWriter<Uint8Array>;
  stored: Promise<unknown>;
}

function owner(c: Context) {
  const viewer = viewerOf(c);
  if (viewer.role !== "admin") throw new HttpError(403, "forbidden", "Only admins can use the computer workspace.");
  return JSON.stringify([viewer.userId, sessionIdOf(c), c.req.param("id")]);
}

function append(shell: Shell, data: Uint8Array) {
  const start = shell.cursor % history;
  shell.cursor += data.length;
  if (data.length >= history) {
    data = data.subarray(-history);
    const split = shell.cursor % history;
    shell.buffer.set(data.subarray(0, history - split), split);
    shell.buffer.set(data.subarray(history - split));
  } else {
    shell.buffer.set(data.subarray(0, history - start), start);
    shell.buffer.set(data.subarray(history - start));
  }
  for (const wake of shell.readers) wake();
}

async function read(shell: Shell, cursor: number, signal: AbortSignal) {
  if (cursor > shell.cursor) throw new HttpError(409, "cursor", "Reconnect to the terminal.");
  if (cursor === shell.cursor && !shell.ended && !signal.aborted) {
    if (shell.readers.size >= 4) throw new HttpError(429, "busy", "Too many terminal readers.");
    await new Promise<void>(resolve => {
      const wake = () => {
        clearTimeout(timer);
        shell.readers.delete(wake);
        signal.removeEventListener("abort", wake);
        resolve();
      };
      const timer = setTimeout(wake, 12000);
      shell.readers.add(wake);
      signal.addEventListener("abort", wake);
    });
  }
  const length = Math.min(history, shell.cursor - cursor);
  const start = (shell.cursor - length) % history;
  const bytes = Buffer.concat([shell.buffer.subarray(start, start + length), shell.buffer.subarray(0, Math.max(0, start + length - history))]);
  return { cursor: shell.cursor, truncated: shell.cursor - cursor > history, data: bytes.toString("base64"), ended: shell.ended };
}

export function registerWorkspace(app: Hono, ctx: AppContext, service: Coordinator, computer: (id: string) => Promise<Computer>) {
  const sessions = new Map<string, Shell | Upload>();
  // A lost reply can be checked without tying up a live session or retaining the bytes.
  const completed = new Map<string, Pick<Upload, "owner" | "path" | "size" | "expires">>();
  const cleanupFailed = () => ctx.log("coordinator", "Could not clean up a workspace resource.");
  const remove = (key: string) => ctx.objects.delete(key).catch(cleanupFailed);
  function discard(key: string, item: Session) {
    sessions.delete(key);
    void item.close().catch(cleanupFailed);
  }
  const expire = setInterval(() => {
    const now = ctx.now();
    for (const [key, item] of sessions) {
      if (item.expires <= now) discard(key, item);
    }
    for (const [key, item] of completed) if (item.expires <= now) completed.delete(key);
  }, 15000);
  expire.unref();
  ctx.onShutdown(async () => {
    clearInterval(expire);
    await Promise.allSettled(Array.from(sessions.values(), item => item.close()));
    sessions.clear();
    completed.clear();
  }, "compute");

  function find(key: string, user: string) {
    const item = sessions.get(key);
    if (!item || item.owner !== user) throw notFound("Workspace session");
    const now = ctx.now();
    if (item.expires <= now) {
      discard(key, item);
      throw notFound("Workspace session");
    }
    item.expires = now + sessionTtl;
    return item;
  }

  async function lease(computerId: string, signal: AbortSignal) {
    const doc = await computer(computerId);
    const { leaseTtlSeconds } = await service.getPolicy();
    const handle = await service.acquire(doc.botId, { holder: "api:workspace", signal });
    const timer = setInterval(() => {
      void handle.heartbeat().catch(() => release().catch(cleanupFailed));
    }, leaseTtlSeconds * 1000 / 3);
    timer.unref();
    let releasing: Promise<void> | undefined;
    function release() {
      clearInterval(timer);
      return releasing ??= handle.release();
    }
    if (handle.computerId !== computerId) {
      await release();
      throw notFound("Computer");
    }
    return { handle, release };
  }

  // Once finish is accepted, only an explicit close, expiry or shutdown cancels it.
  // A disconnect does not tell us whether the caller received the result.
  async function publish(id: string, item: Upload, computerId: string) {
    const { signal } = item.cancel;
    try {
      await item.writer.close();
      await item.stored;
      signal.throwIfAborted();
      const { handle, release } = await lease(computerId, signal);
      try {
        if (!handle.loadFile) throw new HttpError(501, "unsupported", "This computer cannot import files.");
        await handle.loadFile(item.key, item.path, { maxBytes: item.size, signal });
        if (completed.size >= 1024) completed.delete(completed.keys().next().value!);
        completed.set(id, { owner: item.owner, path: item.path, size: item.size, expires: ctx.now() + sessionTtl });
      } finally { await release().catch(cleanupFailed); }
    } catch (error) {
      if (signal.aborted) throw new HttpError(409, "cancelled", "The upload was cancelled.");
      if (error instanceof ImportError) {
        throw new HttpError(error.reason === "exists" ? 409 : error.reason === "timeout" ? 504 : 422, error.reason, error.message);
      }
      throw error;
    } finally {
      sessions.delete(id);
      await remove(item.key);
    }
  }

  let opening = 0;
  app.post("/api/computers/:id/workspace", async c => {
    const user = owner(c);
    const body = await readJson(c, command);
    const signal = c.req.raw.signal;
    const computerId = c.req.param("id");
    c.header("Cache-Control", "no-store");
    if (body.action === "open" || body.action === "upload") {
      if (sessions.size + opening >= 64 || [...sessions.values()].filter(s => s.owner === user).length + opening >= 8) {
        throw new HttpError(429, "busy", "Close another session or try again later.");
      }
      const key = crypto.randomUUID();
      const expires = ctx.now() + sessionTtl;
      if (body.action === "upload") {
        if (/^\/(bin|boot|dev|etc|lib|lib32|lib64|libx32|proc|run|sbin|sys|usr)\//.test(body.path) || !body.path.slice(1).includes("/")) {
          throw new HttpError(403, "readonly", "Choose a writable folder.");
        }
        const stream = new TransformStream<Uint8Array, Uint8Array>();
        const writer = stream.writable.getWriter();
        const object = "computer-transfers/" + key;
        const cancel = new AbortController();
        const stored = ctx.objects.put(object, stream.readable, { signal: cancel.signal });
        const upload: Upload = {
          owner: user, expires, kind: "upload", path: body.path, size: body.size, offset: 0, busy: false, writer, stored, key: object,
          cancel,
          async close() {
            cancel.abort();
            if (this.finishing) {
              await Promise.allSettled([this.finishing]);
              return;
            }
            await Promise.allSettled([writer.abort(), stored]);
            await remove(object);
          },
        };
        sessions.set(key, upload);
        void stored.catch(() => {
          if (!upload.finishing && sessions.get(key) === upload) discard(key, upload);
        });
        return c.json({ id: key });
      }
      opening++;
      try {
        const { handle, release } = await lease(computerId, signal);
        try {
          if (!handle.spawn) throw new HttpError(501, "unsupported", "This computer does not support interactive terminals.");
          const options: TerminalOptions = { terminal: { cols: body.cols, rows: body.rows }, signal };
          const proc = await handle.spawn(terminalCommand, [], options);
          const shell: Shell = {
            kind: "shell", owner: user, expires, proc, buffer: Buffer.alloc(history), cursor: 0, ended: false,
            readers: new Set(), close: release,
          };
          sessions.set(key, shell);
          proc.onData(data => append(shell, data));
          proc.onClose(() => {
            shell.ended = true;
            shell.expires = ctx.now() + 30000;
            for (const wake of shell.readers) wake();
            void release().catch(cleanupFailed);
          });
          return c.json({ id: key });
        } catch (err) {
          await release();
          throw err;
        }
      } finally { opening--; }
    }

    if (body.action === "download") {
      const key = "computer-transfers/" + crypto.randomUUID();
      const { handle, release } = await lease(computerId, signal);
      try {
        try { await handle.storeFile(body.path, key, { maxBytes, signal }); }
        finally { await release(); }
        const object = await ctx.objects.get(key);
        if (!object) throw notFound("File");
        const reader = object.body.getReader();
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const chunk = await reader.read();
              if (!chunk.done) return controller.enqueue(chunk.value);
              controller.close();
            } catch (err) { controller.error(err); }
            await remove(key);
          },
          async cancel(reason) {
            try { await reader.cancel(reason); } finally { await remove(key); }
          },
        });
        return new Response(stream, { headers: {
          "Content-Type": "application/octet-stream", "Content-Length": String(object.size), "Cache-Control": "no-store",
          "Content-Disposition": "attachment",
        } });
      } catch (err) {
        await remove(key);
        if (err instanceof ExportError) {
          throw new HttpError(err.reason === "too_large" ? 413 : err.reason === "timeout" ? 504 : 422, err.reason, err.message);
        }
        throw err;
      }
    }

    const receipt = completed.get(body.id);
    if (receipt && receipt.owner === user && receipt.expires > ctx.now()) {
      if (body.action === "status") return c.json({ offset: receipt.size, size: receipt.size, path: receipt.path, state: "complete" });
      if (body.action === "finish") return c.json({ ok: true });
      if (body.action === "close") {
        completed.delete(body.id);
        return c.json({ ok: true });
      }
    }
    const item = find(body.id, user);
    if (body.action === "close") {
      sessions.delete(body.id);
      await item.close();
      return c.json({ ok: true });
    }
    if (body.action === "status") {
      if (item.kind !== "upload") throw notFound("Upload");
      return c.json({ offset: item.offset, size: item.size, path: item.path, state: item.finishing ? "finishing" : "uploading" });
    }
    if (body.action === "finish" && item.kind === "upload") {
      if (item.busy || item.offset !== item.size) throw new HttpError(409, "incomplete", "The upload is incomplete.");
      item.finishing ??= publish(body.id, item, computerId);
      await item.finishing;
      return c.json({ ok: true });
    }
    if (item.kind !== "shell" || body.action === "finish") throw notFound("Workspace session");
    if (body.action === "read") return c.json(await read(item, body.cursor, signal));
    const frame = body.action === "input" ? Buffer.from("\0" + body.data)
      : Buffer.from([1, body.cols >> 8, body.cols, body.rows >> 8, body.rows]);
    await item.proc.write(frame, { signal });
    return c.json({ ok: true });
  });

  app.post("/api/computers/:id/workspace/:upload/:offset", async c => {
    const key = c.req.param("upload");
    const user = owner(c);
    const item = find(key, user);
    if (item.kind !== "upload") throw notFound("Upload");
    // Never hold the write lock while a stalled client is still sending the request.
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (find(key, user) !== item || item.busy || item.finishing || String(item.offset) !== c.req.param("offset")) {
      throw new HttpError(409, "offset", "The upload position has changed.");
    }
    if (!bytes.length || bytes.length > 524288 || bytes.length + item.offset > item.size) {
      throw new HttpError(400, "size", "Invalid upload chunk size.");
    }
    item.busy = true;
    try {
      await item.writer.write(bytes);
      item.offset += bytes.length;
      item.expires = ctx.now() + sessionTtl;
      return c.json({ offset: item.offset });
    } finally { item.busy = false; }
  });
}
