import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { keys, type FileDestination, type LibraryFile, type Viewer } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { createLibraryModule, type LibraryOptions } from "./index.ts";
import { sendToFolder } from "./destinations.ts";
import { LibraryStore } from "./library.ts";
import { LINK_MS, linkToken } from "./links.ts";

const T0 = 1_760_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const ann: Viewer = { userId: "ann", role: "member", name: "Ann", email: "ann@example.test", via: "session" };
const bob: Viewer = { userId: "bob", role: "member", name: "Bob", email: "bob@example.test", via: "session" };
const admin: Viewer = { userId: "ada", role: "admin", name: "Ada", email: "ada@example.test", via: "session" };

const repoTmp = fileURLToPath(new URL("../../../../../.tmp/", import.meta.url));
let scratch: string;
beforeAll(async () => {
  await mkdir(repoTmp, { recursive: true });
  scratch = await mkdtemp(join(repoTmp, "library-test-"));
});
afterAll(() => rm(scratch, { recursive: true, force: true }));

const bytesOf = (n: number, seed = 7) => {
  const data = new Uint8Array(n);
  for (let i = 0; i < n; i++) data[i] = (i * 31 + seed) & 0xff;
  return data;
};
const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

interface Harness extends BotyardApp {
  clock: { time: number };
  store: LibraryStore;
  upload(viewer: Viewer, name: string, body: Uint8Array | ReadableStream<Uint8Array>, headers?: Record<string, string>): Promise<Response>;
  call(viewer: Viewer, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }>;
}

let open: Harness[] = [];
afterEach(async () => {
  await Promise.all(open.map((h) => h.close()));
  open = [];
});

async function start(env: Record<string, string> = {}, options: LibraryOptions = {}): Promise<Harness> {
  const clock = { time: T0 };
  const module = createLibraryModule({ sweepEveryMs: 3_600_000, ...options });
  const app = await createTestApp({ modules: [module], now: () => clock.time, config: { env } });
  const as = (viewer: Viewer) => ({ [TEST_VIEWER_HEADER]: JSON.stringify(viewer) });
  const h: Harness = {
    ...app,
    clock,
    store: module.store!,
    upload: (viewer, name, body, headers = {}) => Promise.resolve(app.app.request(`/api/library?name=${encodeURIComponent(name)}`, {
      method: "POST", headers: { ...as(viewer), "content-type": "application/octet-stream", ...headers }, body: body as BodyInit,
      ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
    } as RequestInit)),
    async call(viewer, method, path, body) {
      const res = await app.app.request(`/api/${path}`, {
        method, headers: { ...as(viewer), ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : undefined };
    },
  };
  open.push(h);
  return h;
}

async function uploaded(h: Harness, viewer: Viewer, name: string, data: Uint8Array): Promise<LibraryFile> {
  const res = await h.upload(viewer, name, data);
  expect(res.status, await res.clone().text()).toBe(201);
  return await res.json() as LibraryFile;
}

const objectsOf = async (h: Harness, ownerId: string) => (await h.ctx.objects.list(`library/${ownerId}/`)).items.map((i) => i.key);

describe("uploads and downloads", () => {
  it("stores an upload with its size and checksum and serves it whole or by range", async () => {
    const h = await start();
    const data = bytesOf(100_000);
    const file = await uploaded(h, ann, "Episode 01.mp4", data);
    expect(file).toMatchObject({
      id: expect.stringMatching(/^lib_/), ownerId: "ann", name: "Episode 01.mp4", contentType: "video/mp4", bytes: data.length, sha256: sha(data),
      source: { type: "upload" }, pinned: false, expiresAt: T0 + 14 * DAY, createdAt: T0,
    });
    expect((await h.call(ann, "GET", `library/${file.id}`)).body).toEqual(file);
    expect((await h.call(ann, "GET", "library")).body).toEqual({ items: [file] });
    expect((await h.call(ann, "GET", "library/usage")).body).toEqual({
      bytes: data.length, files: 1, quotaBytes: 100 * 1024 ** 3, maxFileBytes: 20_480 * 1024 ** 2, retentionDays: 14,
    });

    const get = (headers: Record<string, string> = {}) =>
      h.app.request(`/api/library/${file.id}/content`, { headers: { [TEST_VIEWER_HEADER]: JSON.stringify(ann), ...headers } });
    const whole = await get();
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-type")).toBe("video/mp4");
    expect(whole.headers.get("content-length")).toBe(String(data.length));
    expect(whole.headers.get("content-disposition")).toBe(`attachment; filename="Episode 01.mp4"; filename*=UTF-8''Episode%2001.mp4`);
    expect(whole.headers.get("x-content-type-options")).toBe("nosniff");
    expect(whole.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(Buffer.from(await whole.arrayBuffer()).equals(Buffer.from(data))).toBe(true);

    const part = await get({ range: "bytes=10-19" });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 10-19/${data.length}`);
    expect(Buffer.from(await part.arrayBuffer()).equals(Buffer.from(data.subarray(10, 20)))).toBe(true);
    const tail = await get({ range: "bytes=-5" });
    expect(Buffer.from(await tail.arrayBuffer()).equals(Buffer.from(data.subarray(-5)))).toBe(true);
    expect((await get({ range: `bytes=${data.length}-` })).status).toBe(416);
  });

  it("streams a body larger than the API's request limit, with no length given", async () => {
    const h = await start();
    const data = bytesOf(3 * 1024 * 1024 + 17);
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= data.length) return controller.close();
        controller.enqueue(data.slice(offset, offset + 65_536));
        offset += 65_536;
      },
    });
    const res = await h.upload(ann, "big.bin", body, { "content-type": "application/x-custom" });
    expect(res.status, await res.clone().text()).toBe(201);
    const file = await res.json() as LibraryFile;
    expect(file).toMatchObject({ bytes: data.length, sha256: sha(data), contentType: "application/x-custom" });
    // Other /api routes keep their limit.
    const other = await h.app.request("/api/library/x", { method: "PATCH", headers: { [TEST_VIEWER_HEADER]: JSON.stringify(ann), "content-type": "application/json" }, body: "x".repeat(2 * 1024 * 1024) });
    expect(other.status).toBe(413);
  });

  it("refuses a file over the size limit, whether or not its length is declared, and keeps nothing", async () => {
    const h = await start({}, { limits: { maxFileBytes: 1000 } });
    const declared = await h.upload(ann, "a.bin", bytesOf(1001));
    expect(declared.status).toBe(413);
    expect((await declared.json()).error.code).toBe("too_large");
    const streamed = await h.upload(ann, "b.bin", new Blob([bytesOf(5000)]).stream());
    expect(streamed.status).toBe(413);
    expect(await objectsOf(h, "ann")).toEqual([]);
    expect((await h.call(ann, "GET", "library/usage")).body).toMatchObject({ bytes: 0, files: 0 });
    // The index entries written before the uploads went with them.
    expect((await h.ctx.docs.query(keys.librarySweep)).items).toEqual([]);
    expect((await h.upload(ann, "c.bin", bytesOf(1000))).status).toBe(201);
  });

  it("never lets concurrent uploads pass the quota", async () => {
    const h = await start({}, { limits: { quotaBytes: 10_000 }, uploads: { perPerson: 8 } });
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => h.upload(ann, `part ${i}.bin`, bytesOf(3000, i))));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(3);
    expect(statuses.filter((s) => s === 507)).toHaveLength(5);
    const usage = (await h.call(ann, "GET", "library/usage")).body;
    expect(usage).toMatchObject({ bytes: 9000, files: 3 });
    expect(await objectsOf(h, "ann")).toHaveLength(3);
    expect((await h.call(ann, "GET", "library")).body.items).toHaveLength(3);
    const full = await h.upload(ann, "more.bin", bytesOf(1001));
    expect(full.status).toBe(507);
    expect((await full.json()).error.message).toMatch(/not enough room/);
    // Another person's quota is their own.
    expect((await h.upload(bob, "mine.bin", bytesOf(3000))).status).toBe(201);
  });

  it("keeps the usage total right when files are deleted concurrently", async () => {
    const h = await start({}, { uploads: { perPerson: 6 } });
    const files = await Promise.all(Array.from({ length: 6 }, (_, i) => uploaded(h, ann, `f${i}`, bytesOf(100 + i))));
    const deletes = await Promise.all([...files, ...files].map((f) => h.call(ann, "DELETE", `library/${f.id}`)));
    expect(deletes.filter((d) => d.status === 200)).toHaveLength(6);
    expect(deletes.filter((d) => d.status === 404)).toHaveLength(6);
    expect((await h.call(ann, "GET", "library/usage")).body).toMatchObject({ bytes: 0, files: 0 });
    expect(await objectsOf(h, "ann")).toEqual([]);
    expect((await h.ctx.docs.query(keys.librarySweep)).items).toEqual([]);
  });
});

describe("names", () => {
  it("rejects names with paths, control characters, dots or nothing in them", async () => {
    const h = await start();
    for (const name of ["", "a/b", "..\\x", ".", "..", "x\u0000y", "line\nbreak", "‮exe.mp4", "   ", "x".repeat(256)]) {
      const res = await h.upload(ann, name, bytesOf(10));
      expect(res.status, JSON.stringify(name)).toBe(400);
      expect((await res.json()).error.code).toBe("invalid_name");
    }
    const file = await uploaded(h, ann, "Danny Go! – Episode 1 (1080p).mp4", bytesOf(10));
    expect((await h.call(ann, "PATCH", `library/${file.id}`, { name: "../escape" })).status).toBe(400);
    const renamed = await h.call(ann, "PATCH", `library/${file.id}`, { name: "Renamed.mp4" });
    expect(renamed.body).toMatchObject({ name: "Renamed.mp4" });
    expect(await objectsOf(h, "ann")).toHaveLength(1);
  });
});

describe("retention", () => {
  it("deletes unpinned files when their time is up, keeps pinned ones, and restarts the clock on unpin", async () => {
    const h = await start();
    const keep = await uploaded(h, ann, "keep.mp4", bytesOf(500));
    const drop = await uploaded(h, ann, "drop.mp4", bytesOf(300));
    const later = await uploaded(h, ann, "later.mp4", bytesOf(200));
    const pinned = await h.call(ann, "PATCH", `library/${keep.id}`, { pinned: true });
    expect(pinned.body.pinned).toBe(true);
    expect(pinned.body.expiresAt).toBeUndefined();

    h.clock.time = T0 + 10 * DAY;
    const unpinned = await h.call(ann, "PATCH", `library/${later.id}`, { pinned: false });
    expect(unpinned.body.expiresAt).toBe(T0 + 24 * DAY);

    h.clock.time = T0 + 15 * DAY;
    expect(await h.store.sweep()).toBe(1);
    expect((await h.call(ann, "GET", "library")).body.items.map((f: LibraryFile) => f.name).sort()).toEqual(["keep.mp4", "later.mp4"]);
    expect(await h.ctx.objects.head(keys.libraryObject("ann", drop.id))).toBeNull();
    expect((await h.call(ann, "GET", "library/usage")).body).toMatchObject({ bytes: 700, files: 2 });

    h.clock.time = T0 + 25 * DAY;
    expect(await h.store.sweep()).toBe(1);
    expect((await h.call(ann, "GET", "library")).body.items.map((f: LibraryFile) => f.name)).toEqual(["keep.mp4"]);
    expect((await h.call(ann, "GET", "library/usage")).body).toMatchObject({ bytes: 500, files: 1 });

    // A stale entry for the pinned file is dropped once it is old; the file stays.
    h.clock.time = T0 + 400 * DAY;
    expect(await h.store.sweep()).toBe(0);
    expect((await h.ctx.docs.query(keys.librarySweep)).items).toEqual([]);
    expect((await h.call(ann, "GET", `library/${keep.id}`)).status).toBe(200);
  });

  it("removes the bytes of an upload that never got a record", async () => {
    const h = await start();
    const fileId = "lib_0000000000aaaaaaaaaaaaaaaa";
    await h.ctx.docs.put(keys.librarySweep, keys.libraryDue(T0 + DAY, "ann", fileId), { ownerId: "ann", fileId });
    await h.ctx.objects.put(keys.libraryObject("ann", fileId), bytesOf(10));
    expect(await h.store.sweep()).toBe(0);
    h.clock.time = T0 + 2 * DAY;
    expect(await h.store.sweep()).toBe(1);
    expect(await objectsOf(h, "ann")).toEqual([]);
  });
});

describe("owners", () => {
  it("shows, serves, changes, sends and deletes a file only for its owner, admins included", async () => {
    const dir = await mkdtemp(join(scratch, "owners-"));
    const h = await start({ BOTYARD_DESTINATIONS: JSON.stringify([{ id: "media", name: "Media", kind: "folder", access: "everyone", folder: { path: dir } }]) });
    const file = await uploaded(h, ann, "private.mp4", bytesOf(50));
    for (const other of [bob, admin]) {
      expect((await h.call(other, "GET", "library")).body.items).toEqual([]);
      expect((await h.call(other, "GET", `library/${file.id}`)).status).toBe(404);
      expect((await h.call(other, "GET", `library/${file.id}/content`)).status).toBe(404);
      expect((await h.call(other, "PATCH", `library/${file.id}`, { pinned: true })).status).toBe(404);
      expect((await h.call(other, "POST", `library/${file.id}/send`, { destination: "media" })).status).toBe(404);
      expect((await h.call(other, "DELETE", `library/${file.id}`)).status).toBe(404);
      expect(await h.store.find(other.userId, file.id)).toBeNull();
      expect(await h.store.find(other.userId, "private.mp4")).toBeNull();
    }
    expect(await readdir(dir)).toEqual([]);
    expect((await h.call(ann, "GET", `library/${file.id}`)).status).toBe(200);
    expect(await h.store.find("ann", "private.mp4")).toMatchObject({ id: file.id });
  });
});

describe("folder destinations", () => {
  let root: string;
  let outside: string;
  let h: Harness;
  const destinations = () => [
    { id: "ferrofin-media", name: "Ferrofin media", kind: "folder", folders: ["shows", "movies"], subfolders: true, access: "everyone", folder: { path: root }, connection: "ferrofin-mcp", afterSend: "Call scan_library so the files appear." },
    { id: "flat", name: "Flat", kind: "folder", folders: ["inbox"], access: "everyone", folder: { path: root } },
    { id: "admins-only", name: "Admins only", kind: "folder", folder: { path: outside } },
    { id: "Bad id!", name: "Broken", kind: "folder", folder: { path: root } },
    { id: "no-path", name: "No path", kind: "folder" },
  ];

  beforeAll(async () => {
    root = await mkdtemp(join(scratch, "media-"));
    outside = await mkdtemp(join(scratch, "outside-"));
  });

  const send = (viewer: Viewer, id: string, body: Record<string, unknown>) => h.call(viewer, "POST", `library/${id}/send`, body);
  const leftovers = async (dir: string): Promise<string[]> => {
    const found: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) if (entry.name.includes(".partial-")) found.push(entry.name);
    return found;
  };

  it("lists only the destinations a person may use, without paths", async () => {
    h = await start({ BOTYARD_DESTINATIONS: JSON.stringify(destinations()) });
    const member = (await h.call(ann, "GET", "destinations")).body.items;
    expect(member.map((d: { id: string }) => d.id)).toEqual(["ferrofin-media", "flat"]);
    expect(member[0]).not.toHaveProperty("folder");
    expect(member[0]).toMatchObject({ connection: "ferrofin-mcp", requireApproval: true, folders: ["shows", "movies"] });
    expect((await h.call(admin, "GET", "destinations")).body.items.map((d: { id: string }) => d.id)).toEqual(["ferrofin-media", "flat", "admins-only"]);
    expect(h.ctx.services.library!.destinations(ann).map((d) => d.id)).toEqual(["ferrofin-media", "flat"]);
  });

  it("writes the file into a new subfolder, never over an existing file", async () => {
    h = await start({ BOTYARD_DESTINATIONS: JSON.stringify(destinations()) });
    const data = bytesOf(200_000);
    const file = await uploaded(h, ann, "clip.mp4", data);
    const result = await send(ann, file.id, { destination: "ferrofin-media", folder: "shows/Danny Go!/Season 01", name: "Episode 01.mp4" });
    expect(result).toEqual({ status: 200, body: { destination: "ferrofin-media", destinationName: "Ferrofin media", path: "shows/Danny Go!/Season 01/Episode 01.mp4", bytes: data.length, next: "Call scan_library so the files appear." } });
    expect((await readFile(join(root, "shows/Danny Go!/Season 01/Episode 01.mp4"))).equals(Buffer.from(data))).toBe(true);

    const again = await send(ann, file.id, { destination: "ferrofin-media", folder: "shows/Danny Go!/Season 01", name: "Episode 01.mp4" });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("exists");
    await send(ann, file.id, { destination: "ferrofin-media", folder: "movies" });
    expect((await readFile(join(root, "movies/clip.mp4"))).length).toBe(data.length);
    expect(await leftovers(root)).toEqual([]);
  });

  it("refuses folders outside the ones configured, traversal and absolute paths", async () => {
    h = await start({ BOTYARD_DESTINATIONS: JSON.stringify(destinations()) });
    const file = await uploaded(h, ann, "x.mp4", bytesOf(10));
    for (const folder of ["../outside", "shows/../../x", "/etc", "shows/./x", "shows//x", "music", "showsx", "shows/a\u0007b", "shows\\..\\x", ""]) {
      const res = await send(ann, file.id, { destination: "ferrofin-media", folder });
      expect(res.status, folder).toBe(400);
      expect(res.body.error.code, folder).toBe("invalid_folder");
    }
    expect((await send(ann, file.id, { destination: "flat", folder: "inbox/sub" })).body.error.code).toBe("invalid_folder");
    expect((await send(ann, file.id, { destination: "flat", folder: "inbox" })).status).toBe(200);
    expect((await send(ann, file.id, { destination: "ferrofin-media", folder: "shows", name: "../x.mp4" })).body.error.code).toBe("invalid_name");
    expect((await send(ann, file.id, { destination: "admins-only" })).status).toBe(403);
    expect((await send(admin, (await uploaded(h, admin, "a.mp4", bytesOf(5))).id, { destination: "admins-only" })).status).toBe(200);
    expect((await send(ann, file.id, { destination: "nowhere" })).status).toBe(404);
    expect(await readdir(outside)).toEqual(["a.mp4"]);
  });

  it("never follows a symbolic link out of the destination", async () => {
    h = await start({ BOTYARD_DESTINATIONS: JSON.stringify(destinations()) });
    const file = await uploaded(h, ann, "evil.mp4", bytesOf(10));
    await mkdir(join(root, "shows"), { recursive: true });
    await symlink(outside, join(root, "shows", "linked"));
    const through = await send(ann, file.id, { destination: "ferrofin-media", folder: "shows/linked/deeper" });
    expect(through.status).toBe(400);
    expect(through.body.error.code).toBe("invalid_folder");
    // A link where the file would go counts as a file that is there.
    const victim = join(outside, "victim.txt");
    await writeFile(victim, "untouched");
    await mkdir(join(root, "movies"), { recursive: true });
    await symlink(victim, join(root, "movies", "evil.mp4"));
    const over = await send(ann, file.id, { destination: "ferrofin-media", folder: "movies" });
    expect(over.status).toBe(409);
    expect(await readFile(victim, "utf8")).toBe("untouched");
    expect((await readdir(outside)).sort()).toEqual(["a.mp4", "victim.txt"]);
    expect(await leftovers(root)).toEqual([]);
  });

  it("removes the partial file when a send fails part way", async () => {
    h = await start({ BOTYARD_DESTINATIONS: JSON.stringify(destinations()) });
    const file = await uploaded(h, ann, "damaged.mp4", bytesOf(1000));
    // The stored bytes no longer match the record's checksum.
    await h.ctx.objects.put(keys.libraryObject("ann", file.id), bytesOf(1000, 99));
    const res = await send(ann, file.id, { destination: "ferrofin-media", folder: "movies" });
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe("damaged");
    expect((await readdir(join(root, "movies"))).includes("damaged.mp4")).toBe(false);
    expect(await leftovers(root)).toEqual([]);
  });

  it("is too large for a destination with a smaller limit", async () => {
    const small = [{ id: "tiny", name: "Tiny", kind: "folder", access: "everyone", maxFileMiB: 1, folder: { path: root } }];
    h = await start({ BOTYARD_DESTINATIONS: JSON.stringify(small) });
    const file = await uploaded(h, ann, "large.bin", bytesOf(1024 * 1024 + 1));
    expect((await send(ann, file.id, { destination: "tiny" })).status).toBe(413);
  });
});

describe("http destinations", () => {
  let server: Server;
  let port: number;
  let received: { method?: string; url?: string; headers: IncomingHttpHeaders; body: Buffer }[] = [];
  let answer = 201;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
        res.writeHead(answer, { "content-type": "text/plain" }).end(`answer with the token ${req.headers.authorization}`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const destination = () => [{
    id: "upload", name: "Upload service", kind: "http", access: "everyone", requireApproval: false, folders: ["shows"], subfolders: true,
    http: { url: `http://127.0.0.1:${port}/files/{folder}/{name}`, headers: { authorization: "Bearer ${TOKEN}", "x-fixed": "yes" }, install: "ferrofin-mcp" },
  }];

  async function withInstall(env: Record<string, string>) {
    const h = await start({ BOTYARD_DESTINATIONS: JSON.stringify(destination()), ...env });
    await h.ctx.docs.put(keys.workspace, keys.install("ferrofin-mcp"), {
      id: "ferrofin-mcp", itemId: "ferrofin-mcp", type: "mcp", version: "1", botIds: "all", secretsEnc: { TOKEN: h.ctx.secrets.encrypt("s3cret-token") }, installedAt: T0, updatedAt: T0,
    });
    return h;
  }

  it("refuses a private address unless BOTYARD_MCP_ALLOW opens it", async () => {
    received = [];
    const h = await withInstall({});
    const file = await uploaded(h, ann, "Episode 01.mp4", bytesOf(10));
    const res = await h.call(ann, "POST", `library/${file.id}/send`, { destination: "upload", folder: "shows/Danny Go!" });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe("destination_refused");
    expect(received).toEqual([]);
  });

  it("streams the file with the connection's secret in its header", async () => {
    received = [];
    answer = 201;
    const h = await withInstall({ BOTYARD_MCP_ALLOW: "127.0.0.1" });
    const data = randomBytes(300_000);
    const file = await uploaded(h, ann, "Episode 01.mp4", data);
    const res = await h.call(ann, "POST", `library/${file.id}/send`, { destination: "upload", folder: "shows/Danny Go!" });
    expect(res).toEqual({ status: 200, body: { destination: "upload", destinationName: "Upload service", path: "shows/Danny Go!/Episode 01.mp4", bytes: data.length } });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ method: "PUT", url: "/files/shows/Danny%20Go!/Episode%2001.mp4" });
    expect(received[0]!.headers).toMatchObject({ authorization: "Bearer s3cret-token", "x-fixed": "yes", "content-type": "video/mp4", "content-length": String(data.length) });
    expect(received[0]!.body.equals(data)).toBe(true);
  });

  it("reports a refusal without repeating what the destination answered", async () => {
    received = [];
    answer = 500;
    const h = await withInstall({ BOTYARD_MCP_ALLOW: "127.0.0.1" });
    const file = await uploaded(h, ann, "x.mp4", bytesOf(10));
    const res = await h.call(ann, "POST", `library/${file.id}/send`, { destination: "upload", folder: "shows" });
    expect(res.status).toBe(502);
    expect(res.body.error.message).toBe("Upload service did not take the file (it answered with status 500).");
    expect(JSON.stringify(res.body)).not.toContain("s3cret");
    answer = 409;
    expect((await h.call(ann, "POST", `library/${file.id}/send`, { destination: "upload", folder: "shows" })).body.error.code).toBe("exists");
    answer = 201;
  });
});

/** A body that sends `first` and then waits: `finish` sends the rest and ends it. */
function heldBody(first: Uint8Array) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let started!: () => void;
  const pulled = new Promise<void>((resolve) => { started = resolve; });
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      c.enqueue(first);
    },
    pull() {
      started();
    },
  });
  return {
    stream,
    /** Resolves once the server has started reading. */
    pulled,
    finish(rest?: Uint8Array) {
      if (rest) controller.enqueue(rest);
      controller.close();
    },
  };
}

describe("upload limits", () => {
  it("caps uploads running at once, per person and in the process", async () => {
    const carol: Viewer = { ...bob, userId: "carol", email: "carol@example.test" };
    const h = await start({}, { uploads: { perPerson: 2, perProcess: 3 } });
    const bodies = [heldBody(bytesOf(10)), heldBody(bytesOf(10)), heldBody(bytesOf(10))];
    const running = [h.upload(ann, "a.bin", bodies[0]!.stream), h.upload(ann, "b.bin", bodies[1]!.stream), h.upload(bob, "c.bin", bodies[2]!.stream)];
    await Promise.all(bodies.map((b) => b.pulled));
    const third = await h.upload(ann, "d.bin", bytesOf(10));
    expect(third.status).toBe(429);
    expect((await third.json()).error).toEqual({ code: "too_many_uploads", message: "You can upload at most 2 files at once. Wait for one to finish, then try again." });
    const busy = await h.upload(carol, "e.bin", bytesOf(10));
    expect(busy.status).toBe(503);
    bodies.forEach((b) => b.finish());
    expect((await Promise.all(running)).map((r) => r.status)).toEqual([201, 201, 201]);
    // Slots are given back, refused uploads included.
    expect((await h.upload(ann, "f.bin", bytesOf(10))).status).toBe(201);
    expect((await h.upload(carol, "g.bin", bytesOf(10))).status).toBe(201);
  });

  it("cancels an upload that stops sending, and keeps nothing of it", async () => {
    const h = await start({}, { uploads: { stallMs: 50 } });
    const body = heldBody(bytesOf(1000));
    const res = await h.upload(ann, "stuck.bin", body.stream);
    expect(res.status).toBe(408);
    expect((await res.json()).error.code).toBe("upload_stalled");
    expect(await objectsOf(h, "ann")).toEqual([]);
    expect((await h.ctx.docs.query(keys.librarySweep)).items).toEqual([]);
    expect((await h.ctx.docs.query(keys.library("ann"))).items).toEqual([]);
    expect((await h.upload(ann, "fine.bin", bytesOf(1000))).status).toBe(201);
  });

  it("keeps the object store's volume above its floor, counting uploads under way against each other", async () => {
    const MiB = 1024 * 1024;
    let free = MiB + 10_000;
    const h = await start({ BOTYARD_COMPUTER_MIN_FREE_MIB: "1" }, { freeBytes: async () => free });
    const tooBig = await h.upload(ann, "big.bin", bytesOf(20_000), { "content-length": "20000" });
    expect(tooBig.status).toBe(507);
    expect((await tooBig.json()).error).toMatchObject({ code: "server_full", message: expect.stringContaining("running out of disk space") });

    const first = heldBody(bytesOf(10));
    const running = h.upload(ann, "one.bin", first.stream, { "content-length": "6010" });
    await first.pulled;
    // 6010 bytes are held for the first; 6000 more would pass the floor.
    expect((await h.upload(ann, "two.bin", bytesOf(6000), { "content-length": "6000" })).status).toBe(507);
    first.finish(bytesOf(6000));
    expect((await running).status).toBe(201);
    free -= 6010;
    expect((await h.upload(ann, "three.bin", bytesOf(3000), { "content-length": "3000" })).status).toBe(201);

    // Without a length, checked at the start and then as the bytes arrive.
    free = MiB - 1;
    expect((await h.upload(ann, "four.bin", new Blob([bytesOf(10)]).stream())).status).toBe(507);
    let sent = 0;
    free = MiB + 60 * MiB;
    const chunk = bytesOf(MiB);
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 80 * MiB) return controller.close();
        sent += MiB;
        free -= MiB;
        controller.enqueue(chunk);
      },
    });
    const growing = await h.upload(ann, "five.bin", endless);
    expect(growing.status).toBe(507);
    expect(sent).toBeLessThan(80 * MiB);
    expect((await h.call(ann, "GET", "library")).body.items.map((f: LibraryFile) => f.name).sort()).toEqual(["one.bin", "three.bin"]);
  });
});

describe("sweep", () => {
  it("reaps an upload that never committed after a day, and the upload then cannot commit", async () => {
    const h = await start();
    const body = heldBody(bytesOf(100));
    const running = h.upload(ann, "slow.bin", body.stream);
    await body.pulled;
    expect((await h.ctx.docs.query(keys.library("ann"), { prefix: "pending#" })).items).toHaveLength(1);
    h.clock.time = T0 + DAY - 1;
    expect(await h.store.sweep()).toBe(0);
    h.clock.time = T0 + DAY + 1;
    expect(await h.store.sweep()).toBe(1);
    expect((await h.ctx.docs.query(keys.library("ann"), { prefix: "pending#" })).items).toEqual([]);
    body.finish(bytesOf(100, 3));
    const res = await running;
    expect(res.status).toBe(408);
    expect((await res.json()).error.code).toBe("upload_abandoned");
    expect(await objectsOf(h, "ann")).toEqual([]);
    expect((await h.call(ann, "GET", "library/usage")).body).toMatchObject({ bytes: 0, files: 0 });
  });

  it("drops the pending record and the day's index entry when an upload commits", async () => {
    const h = await start();
    const file = await uploaded(h, ann, "quick.bin", bytesOf(100));
    expect((await h.ctx.docs.query(keys.library("ann"), { prefix: "pending#" })).items).toEqual([]);
    expect((await h.ctx.docs.query(keys.librarySweep)).items.map((e) => e.sk)).toEqual([keys.libraryDue(file.expiresAt!, "ann", file.id)]);
  });

  it("still expires a file kept for one day, whose expiry entry is also its upload's", async () => {
    const h = await start({ BOTYARD_LIBRARY_RETENTION_DAYS: "1" });
    const file = await uploaded(h, ann, "short.bin", bytesOf(10));
    expect(file.expiresAt).toBe(T0 + DAY);
    h.clock.time = T0 + DAY;
    expect(await h.store.sweep()).toBe(1);
    expect(await h.store.get("ann", file.id)).toBeNull();
  });

  it("goes on past an entry it cannot handle", async () => {
    const h = await start();
    const a = await uploaded(h, ann, "a.bin", bytesOf(10));
    const b = await uploaded(h, bob, "b.bin", bytesOf(10));
    h.clock.time = T0 + 15 * DAY;
    const docs = h.ctx.docs;
    const get = docs.get.bind(docs);
    docs.get = (async (pk: string, sk: string) => {
      if (pk === keys.library("ann") && sk.startsWith("pending#")) throw new Error("store unavailable");
      return get(pk, sk);
    }) as typeof docs.get;
    expect(await h.store.sweep()).toBe(1);
    expect(await h.store.get("bob", b.id)).toBeNull();
    expect(await h.store.get("ann", a.id)).not.toBeNull();
    docs.get = get;
    expect(await h.store.sweep()).toBe(1);
    expect(await h.store.get("ann", a.id)).toBeNull();
  });

  it("keeps a file pinned while the sweep was deleting it", async () => {
    const h = await start();
    const file = await uploaded(h, ann, "keep.bin", bytesOf(100));
    h.clock.time = T0 + 15 * DAY;
    const docs = h.ctx.docs;
    const transact = docs.transact.bind(docs);
    docs.transact = (async (...args: Parameters<typeof docs.transact>) => {
      docs.transact = transact;
      // The person pins it between the sweep reading the record and deleting it.
      await h.store.patch("ann", file.id, { pinned: true });
      return transact(...args);
    }) as typeof docs.transact;
    expect(await h.store.sweep()).toBe(0);
    expect(await h.store.get("ann", file.id)).toMatchObject({ pinned: true });
    expect(await objectsOf(h, "ann")).toHaveLength(1);
    expect((await h.call(ann, "GET", "library/usage")).body).toMatchObject({ bytes: 100, files: 1 });
  });

  it("removes a file once when the sweep and its owner delete it together", async () => {
    const h = await start({}, { uploads: { perPerson: 5 } });
    const files = await Promise.all(Array.from({ length: 5 }, (_, i) => uploaded(h, ann, `f${i}`, bytesOf(100 + i))));
    h.clock.time = T0 + 15 * DAY;
    const [swept, ...deletes] = await Promise.all([h.store.sweep(), ...files.map((f) => h.call(ann, "DELETE", `library/${f.id}`))]);
    // Each file goes once: by the sweep or by its owner (the sweep's count also takes in leftover bytes it tidied).
    expect(deletes.every((d) => d.status === 200 || d.status === 404)).toBe(true);
    expect(swept + deletes.filter((d) => d.status === 200).length).toBeGreaterThanOrEqual(5);
    expect((await h.call(ann, "GET", "library/usage")).body).toMatchObject({ bytes: 0, files: 0 });
    expect(await objectsOf(h, "ann")).toEqual([]);
    await h.store.sweep();
    expect((await h.ctx.docs.query(keys.librarySweep)).items).toEqual([]);
  });
});

describe("download links", () => {
  it("serves one file of one owner to whoever has the link, for a few minutes", async () => {
    const h = await start();
    const data = bytesOf(5000);
    const file = await uploaded(h, ann, "Episode 01.mp4", data);
    const made = await h.call(ann, "POST", `library/${file.id}/link`);
    expect(made.status).toBe(200);
    expect(made.body.expiresAt).toBe(T0 + LINK_MS);
    const url = new URL(made.body.url);
    expect(made.body.url.startsWith(`${h.ctx.config.publicUrl}/api/library/download/`)).toBe(true);
    const fetchPath = (path: string, headers: Record<string, string> = {}) => h.app.request(path, { headers });

    // No session needed.
    const whole = await fetchPath(url.pathname);
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-disposition")).toContain("attachment");
    expect(Buffer.from(await whole.arrayBuffer()).equals(Buffer.from(data))).toBe(true);
    const part = await fetchPath(url.pathname, { range: "bytes=100-199" });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 100-199/${data.length}`);
    expect(Buffer.from(await part.arrayBuffer()).equals(Buffer.from(data.subarray(100, 200)))).toBe(true);

    // Tampered, signed with another key, or naming another owner's file.
    const token = url.pathname.split("/").pop()!;
    const [payload, signature] = token.split(".");
    const flipped = `${payload}.${signature!.slice(0, -2)}${signature!.endsWith("AA") ? "BB" : "AA"}`;
    expect((await fetchPath(`/api/library/download/${flipped}`)).status).toBe(404);
    expect((await fetchPath(`/api/library/download/${linkToken("another key", "ann", file.id, T0 + LINK_MS)}`)).status).toBe(404);
    const forged = Buffer.from(JSON.stringify(["bob", file.id, T0 + LINK_MS])).toString("base64url");
    expect((await fetchPath(`/api/library/download/${forged}.${signature}`)).status).toBe(404);
    expect((await fetchPath(`/api/library/download/${linkToken(h.ctx.config.secretKey, "bob", file.id, T0 + LINK_MS)}`)).status).toBe(404);
    expect((await fetchPath("/api/library/download/nonsense")).status).toBe(404);
    // Nobody else can make a link to it.
    expect((await h.call(bob, "POST", `library/${file.id}/link`)).status).toBe(404);

    // Expired.
    h.clock.time = T0 + LINK_MS;
    const late = await fetchPath(url.pathname);
    expect(late.status).toBe(404);
    expect((await late.json()).error.message).toMatch(/expired/);

    // Gone with the file.
    h.clock.time = T0;
    expect((await fetchPath(url.pathname)).status).toBe(200);
    await h.call(ann, "DELETE", `library/${file.id}`);
    const gone = await fetchPath(url.pathname);
    expect(gone.status).toBe(404);
    expect((await gone.json()).error.message).toBe("This file is no longer in the Library.");
  });
});

describe("folder destination errors", () => {
  const media = (root: string) => ({ id: "media", name: "Media", kind: "folder", folders: ["movies"], subfolders: true, access: "everyone", folder: { path: root } }) as FileDestination;
  const outgoing = (body: ReadableStream<Uint8Array>, bytes = 10) => ({ body, bytes, sha256: "0".repeat(64), contentType: "video/mp4" });

  it("says the destination is full, without the server's path", async () => {
    const root = await mkdtemp(join(scratch, "full-"));
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(Object.assign(new Error(`ENOSPC: no space left on device, write '${root}/movies/.x.partial'`), { code: "ENOSPC" }));
      },
    });
    const logged: unknown[] = [];
    const error = await sendToFolder(media(root), ["movies"], "x.mp4", outgoing(failing), undefined, (_message, extra) => logged.push(extra)).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 507, code: "destination_full", message: "Media is full, so the file was not sent." });
    expect(String((error as Error).message)).not.toContain(root);
    expect(JSON.stringify(logged)).toContain("ENOSPC");
    expect((await readdir(join(root, "movies"))).filter((n) => n.includes(".partial-"))).toEqual([]);
    const quota = new ReadableStream<Uint8Array>({ pull: (c) => c.error(Object.assign(new Error("EDQUOT"), { code: "EDQUOT" })) });
    expect(await sendToFolder(media(root), ["movies"], "y.mp4", outgoing(quota)).catch((e: unknown) => e)).toMatchObject({ status: 507 });
  });

  it.skipIf(process.getuid?.() === 0)("says the server cannot write to a folder it has no permission for, without its path", async () => {
    const root = await mkdtemp(join(scratch, "readonly-"));
    await mkdir(join(root, "movies"));
    await chmod(join(root, "movies"), 0o555);
    try {
      const error = await sendToFolder(media(root), ["movies", "new"], "x.mp4", outgoing(new Blob([bytesOf(10)]).stream())).catch((e: unknown) => e);
      expect(error).toMatchObject({ status: 503, code: "destination_unavailable", message: "The server cannot write to Media. An admin needs to check its folder's permissions." });
      const readOnly = Object.assign(new Error(`EROFS: read-only file system, open '${root}/x'`), { code: "EROFS" });
      const ro = await sendToFolder(media(root), ["movies"], "x.mp4", outgoing(new ReadableStream({ pull: (c) => c.error(readOnly) }))).catch((e: unknown) => e);
      expect(ro).toMatchObject({ status: 503, message: "The server cannot write to Media. An admin needs to check its folder's permissions." });
    } finally {
      await chmod(join(root, "movies"), 0o755);
    }
  });

  it("refuses to send a file whose stored bytes are not the size its record says", async () => {
    const root = await mkdtemp(join(scratch, "size-"));
    const h = await start({ BOTYARD_DESTINATIONS: JSON.stringify([media(root)]) });
    const file = await uploaded(h, ann, "x.mp4", bytesOf(1000));
    await h.ctx.objects.put(keys.libraryObject("ann", file.id), bytesOf(999));
    const res = await h.call(ann, "POST", `library/${file.id}/send`, { destination: "media", folder: "movies" });
    expect(res.status).toBe(500);
    expect(res.body.error).toEqual({ code: "damaged", message: "The stored file is not the size its record says, so it was not sent." });
    expect(await readdir(root)).toEqual([]);
  });
});

describe("http destination failures", () => {
  let server: Server;
  let port: number;
  let handler: (req: IncomingMessage, res: ServerResponse) => void = () => {};
  const sockets = new Set<import("node:net").Socket>();

  beforeAll(async () => {
    server = createServer((req, res) => handler(req, res));
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function withDestination(options: LibraryOptions = {}, secrets: Record<string, string> = { TOKEN: "s3cret-token" }) {
    const destination = [{
      id: "upload", name: "Upload service", kind: "http", access: "everyone", requireApproval: false,
      http: { url: `http://127.0.0.1:${port}/files/{name}`, headers: { authorization: "Bearer ${TOKEN}" }, install: "ferrofin-mcp" },
    }];
    const h = await start({ BOTYARD_DESTINATIONS: JSON.stringify(destination), BOTYARD_MCP_ALLOW: "127.0.0.1" }, options);
    await h.ctx.docs.put(keys.workspace, keys.install("ferrofin-mcp"), {
      id: "ferrofin-mcp", itemId: "ferrofin-mcp", type: "mcp", version: "1", botIds: "all",
      secretsEnc: Object.fromEntries(Object.entries(secrets).map(([k, v]) => [k, h.ctx.secrets.encrypt(v)])), installedAt: T0, updatedAt: T0,
    });
    return h;
  }

  it("refuses to send with a secret that has no saved value", async () => {
    let requests = 0;
    handler = (_req, res) => {
      requests++;
      res.writeHead(201).end();
    };
    const h = await withDestination({}, {});
    const file = await uploaded(h, ann, "x.mp4", bytesOf(10));
    const res = await h.call(ann, "POST", `library/${file.id}/send`, { destination: "upload" });
    expect(res.status).toBe(503);
    expect(res.body.error.message).toBe("Upload service needs the TOKEN secret of the ferrofin-mcp connection, which has no saved value. Save it on the connection's Marketplace page.");
    expect(requests).toBe(0);
  });

  it("does not follow a redirect", async () => {
    handler = (req, res) => {
      req.resume();
      req.on("end", () => res.writeHead(302, { location: "http://example.test/" }).end());
    };
    const h = await withDestination();
    const file = await uploaded(h, ann, "x.mp4", bytesOf(10));
    const res = await h.call(ann, "POST", `library/${file.id}/send`, { destination: "upload" });
    expect(res.body.error).toEqual({ code: "destination_failed", message: "Upload service answered with a redirect, which is not followed." });
  });

  it("stops sending at once when the destination answers early", async () => {
    let read = 0;
    let status = 413;
    handler = (req, res) => {
      req.once("data", (chunk: Buffer) => {
        read += chunk.length;
        req.pause();
        res.writeHead(status).end();
      });
    };
    const h = await withDestination();
    const data = bytesOf(32 * 1024 * 1024);
    const file = await uploaded(h, ann, "big.mp4", data);
    const refused = await h.call(ann, "POST", `library/${file.id}/send`, { destination: "upload" });
    expect(refused.body.error.message).toBe("Upload service did not take the file (it answered with status 413).");
    status = 201;
    const early = await h.call(ann, "POST", `library/${file.id}/send`, { destination: "upload" });
    expect(early.body.error.message).toBe("Upload service answered before it had the whole file, so the file may not have arrived.");
    expect(read).toBeLessThan(data.length);
  });

  it("counts a destination that answers the moment the last byte arrives as a whole send", async () => {
    let received = 0;
    handler = (req, res) => {
      const expected = Number(req.headers["content-length"]);
      // Answers on the last byte, without waiting for the request to end.
      req.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (received === expected) res.writeHead(201).end();
      });
    };
    const h = await withDestination();
    // The stored file's stream hands over its last bytes, then takes a moment to report its end: the
    // destination has the whole file and answers before the request has finished.
    const get = h.ctx.objects.get.bind(h.ctx.objects);
    h.ctx.objects.get = async (key, options) => {
      const object = await get(key, options);
      if (!object || !key.startsWith("library/")) return object;
      const reader = object.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) {
            await new Promise((resolve) => setTimeout(resolve, 200));
            controller.close();
          } else controller.enqueue(value);
        },
        cancel: (reason) => reader.cancel(reason),
      });
      return { ...object, body };
    };
    for (let i = 0; i < 3; i++) {
      received = 0;
      const data = bytesOf(1024 * 1024 + i);
      const file = await uploaded(h, ann, `fast-${i}.mp4`, data);
      const res = await h.call(ann, "POST", `library/${file.id}/send`, { destination: "upload" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(received).toBe(data.length);
    }
  });

  it("gives up on a destination that stops responding, and stops when the send is cancelled", async () => {
    handler = () => {}; // Takes the connection, never reads and never answers.
    const h = await withDestination({ httpTimeouts: { connectMs: 5_000, idleMs: 200 } });
    const file = await uploaded(h, ann, "x.mp4", bytesOf(4 * 1024 * 1024));
    const started = performance.now();
    const res = await h.call(ann, "POST", `library/${file.id}/send`, { destination: "upload" });
    expect(res.status).toBe(504);
    expect(res.body.error.code).toBe("destination_timeout");
    expect(performance.now() - started).toBeLessThan(4_000);

    const h2 = await withDestination({ httpTimeouts: { connectMs: 5_000, idleMs: 60_000 } });
    const other = await uploaded(h2, ann, "y.mp4", bytesOf(4 * 1024 * 1024));
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error("The answer was stopped.")), 100);
    await expect(h2.store.send(ann, other.id, { destination: "upload", signal: stop.signal })).rejects.toThrow("The answer was stopped.");
  });
});

describe("saving from a computer", () => {
  it("passes the turn's stop to the copy, and keeps nothing when it comes", async () => {
    const h = await start();
    const stop = new AbortController();
    let seen: AbortSignal | undefined;
    const computer = {
      storeFile: async (_path: string, _key: string, options: { signal?: AbortSignal }) => {
        seen = options.signal;
        stop.abort(new Error("The answer was stopped."));
        throw options.signal!.reason;
      },
    } as unknown as Parameters<LibraryStore["saveFromComputer"]>[0];
    await expect(h.store.saveFromComputer(computer, "ann", { botId: "bot_a", path: "/home/user/clip.mp4", signal: stop.signal })).rejects.toThrow("The answer was stopped.");
    expect(seen).toBe(stop.signal);
    expect(await objectsOf(h, "ann")).toEqual([]);
    expect((await h.ctx.docs.query(keys.library("ann"))).items).toEqual([]);
    expect((await h.ctx.docs.query(keys.librarySweep)).items).toEqual([]);
  });
});
