/**
 * Each person's Library: files they upload, or that their bots save from their computers, kept in the
 * object store until they expire (unless pinned), and sent on to the destinations the operator set up
 * (BOTYARD_DESTINATIONS). Every route acts on the signed-in person's own Library and nobody else's,
 * admins included. See library.ts for how records, quota and expiry are kept.
 */
import { mkdir, statfs } from "node:fs/promises";
import type { Context } from "hono";
import { keys, LibraryPatch, LibrarySend, type LibraryFile, type LibraryLink } from "@botyard/core";
import { HttpError, type AppContext, type ServerModule } from "../../context.ts";
import { viewerOf } from "../../lib/auth.ts";
import { readJson } from "../../lib/http.ts";
import { requestedRange, sharedMediaType } from "../chat/computer-file.ts";
import { sharedToolServerGuard, type ToolServerGuard } from "../marketplace/toolservers.ts";
import { libraryLimits, minFreeBytes, parseDestinations, type LibraryLimits } from "./config.ts";
import type { HttpTimeouts } from "./destinations.ts";
import { LibraryStore } from "./library.ts";
import { LINK_MS, linkToken, readLinkToken } from "./links.ts";
import { checkName } from "./names.ts";
import { DEFAULT_UPLOAD_LIMITS, DiskRoom, UploadSlots, type UploadLimits } from "./uploads.ts";

export interface LibraryOptions {
  /** How often expired files are deleted. Default 10 minutes. */
  sweepEveryMs?: number;
  limits?: Partial<LibraryLimits>;
  /** Tests: the guard HTTP destinations go through. Default: the shared one for BOTYARD_MCP_ALLOW. */
  guard?: ToolServerGuard;
  uploads?: Partial<UploadLimits>;
  /** Tests: connect and idle timeouts of HTTP destinations. */
  httpTimeouts?: HttpTimeouts;
  /**
   * Tests: free bytes on the volume uploads are written to. Default: the data dir's volume when objects
   * are stored there (BOTYARD_OBJECTS=fs), otherwise no disk check.
   */
  freeBytes?: () => Promise<number>;
}

/** Library routes whose bodies may take long to arrive (see requestDeadline in index.ts of the server). */
export const LIBRARY_UPLOAD_PATH = "/api/library";

/** A media type as sent, without parameters, or the one the name suggests when it is missing or says nothing. */
function contentTypeOf(header: string | undefined, name: string): string {
  const type = header?.split(";")[0]?.trim().toLowerCase();
  if (type && /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/.test(type) && type !== "application/octet-stream") return type;
  return sharedMediaType(name);
}

function disposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * The bytes of a file, whole or the one range asked for. Always an attachment that is never sniffed:
 * uploads and files from a computer must not run in this origin.
 */
async function serveContent(c: Context, ctx: AppContext, file: LibraryFile, key: string): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": file.contentType,
    "Content-Disposition": disposition(file.name),
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": "default-src 'none'; sandbox",
  };
  const range = requestedRange(c.req.header("range"), file.bytes);
  if (range === "unsatisfiable") return c.body(null, 416, { ...headers, "Content-Range": `bytes */${file.bytes}` });
  const object = await ctx.objects.get(key, range ? { range } : {});
  if (!object || object.size !== file.bytes) {
    await object?.body.cancel();
    throw new HttpError(404, "not_found", "The file's contents are missing from storage.");
  }
  if (!range) return c.body(object.body, 200, { ...headers, "Content-Length": String(file.bytes) });
  const end = range.end ?? file.bytes - 1;
  return c.body(object.body, 206, { ...headers, "Content-Length": String(end - range.start + 1), "Content-Range": `bytes ${range.start}-${end}/${file.bytes}` });
}

export function createLibraryModule(options: LibraryOptions = {}): ServerModule & { store?: LibraryStore } {
  const module: ServerModule & { store?: LibraryStore } = {
    name: "library",
    setup(app, ctx) {
      const limits = { ...libraryLimits(ctx.config.env), ...options.limits };
      const destinations = parseDestinations(ctx.config.env.BOTYARD_DESTINATIONS, (message, extra) => ctx.log("library", message, extra));
      const guard = () => options.guard ?? sharedToolServerGuard(ctx.config.env.BOTYARD_MCP_ALLOW);
      const uploadLimits = { ...DEFAULT_UPLOAD_LIMITS, ...options.uploads };
      const dataDir = ctx.config.dataDir;
      const free = options.freeBytes ?? (ctx.config.objects === "fs" ? async () => {
        await mkdir(dataDir, { recursive: true });
        const volume = await statfs(dataDir);
        return volume.bavail * volume.bsize;
      } : undefined);
      const disk = new DiskRoom(free, minFreeBytes(ctx.config.env));
      const slots = new UploadSlots(uploadLimits);
      const store = new LibraryStore(ctx, limits, destinations, guard, { disk, limits: uploadLimits, ...(options.httpTimeouts ? { httpTimeouts: options.httpTimeouts } : {}) });
      module.store = store;
      ctx.services.library = store;
      if (destinations.length) ctx.log("library", "File destinations are configured.", { destinations: destinations.map((d) => d.id) });

      let sweeping: Promise<unknown> | undefined;
      const sweep = () => {
        sweeping ??= store.sweep()
          .catch((error) => ctx.log("library", "Could not delete expired Library files; the next sweep tries again.", { error: String(error) }))
          .finally(() => { sweeping = undefined; });
      };
      const timer = setInterval(sweep, options.sweepEveryMs ?? 10 * 60_000).unref();
      ctx.onShutdown(async () => {
        clearInterval(timer);
        await sweeping;
      });

      app.get("/api/library", async (c) => {
        const viewer = viewerOf(c);
        const limit = c.req.query("limit") ? Number(c.req.query("limit")) : undefined;
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) throw new HttpError(400, "invalid_request", "limit must be a whole number from 1 to 500.");
        const q = c.req.query("q");
        const cursor = c.req.query("cursor");
        return c.json(await store.page(viewer.userId, { ...(q ? { q } : {}), ...(limit ? { limit } : {}), ...(cursor ? { cursor } : {}) }));
      });

      app.get("/api/library/usage", async (c) => c.json(await store.usage(viewerOf(c).userId)));

      // The body is read as it arrives and goes straight to the object store. This route is the one
      // /api route the server's request size limit leaves out (app.ts); the Library's own limits apply.
      app.post("/api/library", async (c) => {
        const viewer = viewerOf(c);
        const body = c.req.raw.body;
        const cancel = () => body?.cancel().catch(() => {});
        let name: string;
        let release: () => void;
        try {
          name = checkName(c.req.query("name") ?? "");
          release = slots.take(viewer.userId);
        } catch (error) {
          await cancel();
          throw error;
        }
        try {
          // Checked against the limits before anything is stored; the bytes are counted as they arrive regardless.
          const length = c.req.header("content-length");
          const declaredBytes = length !== undefined && /^\d+$/.test(length.trim()) ? Number(length) : undefined;
          const file = await store.upload(viewer.userId, {
            name, contentType: contentTypeOf(c.req.header("content-type"), name), ...(declaredBytes !== undefined ? { declaredBytes } : {}),
          }, body ?? new ReadableStream({ start: (controller) => controller.close() }), c.req.raw.signal);
          return c.json(file, 201);
        } finally {
          release();
        }
      });

      // Public (app.ts): the token is the only authority, and it never appears in a log line.
      app.get("/api/library/download/:token", async (c) => {
        const link = readLinkToken(ctx.config.secretKey, c.req.param("token"), ctx.now());
        if (!link) throw new HttpError(404, "not_found", "This download link is not valid or has expired. Get a new one from the Library.");
        const file = await store.get(link.ownerId, link.fileId);
        if (!file) throw new HttpError(404, "not_found", "This file is no longer in the Library.");
        return serveContent(c, ctx, file, keys.libraryObject(file.ownerId, file.id));
      });

      app.post("/api/library/:id/link", async (c) => {
        const file = await store.required(viewerOf(c).userId, c.req.param("id"));
        const expiresAt = ctx.now() + LINK_MS;
        const token = linkToken(ctx.config.secretKey, file.ownerId, file.id, expiresAt);
        return c.json({ url: `${ctx.config.publicUrl}/api/library/download/${token}`, expiresAt } satisfies LibraryLink);
      });

      app.get("/api/library/:id", async (c) => c.json(await store.required(viewerOf(c).userId, c.req.param("id"))));

      app.get("/api/library/:id/content", async (c) => {
        const viewer = viewerOf(c);
        const file = await store.required(viewer.userId, c.req.param("id"));
        return serveContent(c, ctx, file, keys.libraryObject(file.ownerId, file.id));
      });

      app.patch("/api/library/:id", async (c) => {
        const viewer = viewerOf(c);
        const patch = await readJson(c, LibraryPatch);
        return c.json(await store.patch(viewer.userId, c.req.param("id"), patch));
      });

      app.delete("/api/library/:id", async (c) => {
        const viewer = viewerOf(c);
        if (!(await store.remove(viewer.userId, c.req.param("id")))) throw new HttpError(404, "not_found", "File not found");
        return c.json({ ok: true });
      });

      app.post("/api/library/:id/send", async (c) => {
        const viewer = viewerOf(c);
        const input = await readJson(c, LibrarySend);
        return c.json(await store.send(viewer, c.req.param("id"), {
          destination: input.destination,
          ...(input.folder !== undefined ? { folder: input.folder } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          signal: c.req.raw.signal,
        }));
      });

      app.get("/api/destinations", (c) => c.json({ items: store.destinations(viewerOf(c)) }));
    },
  };
  return module;
}

export default createLibraryModule();
