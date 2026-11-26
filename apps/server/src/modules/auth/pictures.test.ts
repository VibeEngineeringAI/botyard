import { afterEach, describe, expect, it } from "vitest";
import { MAX_PICTURE_BYTES } from "@botyard/core";
import { sniffImage } from "./pictures.ts";
import { ADMIN, startAuth, type AuthHarness, type Client } from "./test-helpers.ts";

/** Real 48x32 images written by ImageMagick (`pngWide` is 1500x20), base64. */
const IMAGES = {
  gif: "R0lGODlhMAAgAPAAALQ8KAAAACH5BAAAAAAALAAAAAAwACAAAAImhI+py+0Po5y02ouz3rz7D4biSJbmiabqyrbuC8fyTNf2jef6XQAAOw==",
  jpeg: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAgADADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAUG/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AlAJzRgAAAAAAAAAP/9k=",
  png: "iVBORw0KGgoAAAANSUhEUgAAADAAAAAgAQMAAABuGmlfAAAAA1BMVEW0PCgja7oTAAAADElEQVQI12NgGN4AAADgAAGGIOGuAAAAAElFTkSuQmCC",
  webpAlpha: "UklGRmwAAABXRUJQVlA4WAoAAAAQAAAALwAAHwAAQUxQSAoAAAABB1DAiAhERP8DVlA4IDwAAAAwAwCdASowACAAPtFmrFCoJaQipWgBABoJZwDM0A8KmggAAP7l+j9eqWuUm/8Ofq787V/uziculsrAAAA=",
  webpLossless: "UklGRh4AAABXRUJQVlA4TBEAAAAvL8AHAAdQntIWpf+BiOh/AAA=",
  webpLossy: "UklGRkgAAABXRUJQVlA4IDwAAAAwAwCdASowACAAPtFmrFCoJaQipWgBABoJZwDM0A8KmggAAP7l+j9eqWuUm/8Ofq787V/uziculsrAAAA=",
  jpegProgressive: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wgARCAAgADADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAWAQEBAQAAAAAAAAAAAAAAAAAABAX/2gAMAwEAAhADEAAAAZBNogAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAABA/9oACAEBAAEFAkf/xAAUEQEAAAAAAAAAAAAAAAAAAAAg/9oACAEDAQE/AV//xAAUEQEAAAAAAAAAAAAAAAAAAAAg/9oACAECAQE/AV//xAAUEAEAAAAAAAAAAAAAAAAAAABA/9oACAEBAAY/Akf/xAAUEAEAAAAAAAAAAAAAAAAAAABA/9oACAEBAAE/IUf/2gAMAwEAAgADAAAAEP8A/wD/AP8A/wD/xAAUEQEAAAAAAAAAAAAAAAAAAAAg/9oACAEDAQE/EF//xAAUEQEAAAAAAAAAAAAAAAAAAAAg/9oACAECAQE/EF//xAAUEAEAAAAAAAAAAAAAAAAAAABA/9oACAEBAAE/EEf/2Q==",
  pngWide: "iVBORw0KGgoAAAANSUhEUgAABdwAAAAUAQAAAAC/zcK3AAAAG0lEQVRIx+3BAQ0AAADCoPdPbQ43oAAAAODDAA7EAAFKea/NAAAAAElFTkSuQmCC",
};
const image = (name: keyof typeof IMAGES) => Buffer.from(IMAGES[name], "base64");

let h: AuthHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe("reading what an upload really is", () => {
  it("recognises PNG, JPEG and WebP in their variants, with their size", () => {
    expect(sniffImage(image("png"))).toEqual({ contentType: "image/png", width: 48, height: 32 });
    expect(sniffImage(image("jpeg"))).toEqual({ contentType: "image/jpeg", width: 48, height: 32 });
    expect(sniffImage(image("jpegProgressive"))).toEqual({ contentType: "image/jpeg", width: 48, height: 32 });
    expect(sniffImage(image("webpLossy"))).toEqual({ contentType: "image/webp", width: 48, height: 32 });
    expect(sniffImage(image("webpLossless"))).toEqual({ contentType: "image/webp", width: 48, height: 32 });
    expect(sniffImage(image("webpAlpha"))).toEqual({ contentType: "image/webp", width: 48, height: 32 });
    expect(sniffImage(image("pngWide"))).toMatchObject({ width: 1500, height: 20 });
  });

  it("refuses everything else, including files cut short", () => {
    expect(sniffImage(image("gif"))).toBeNull();
    expect(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))).toBeNull();
    expect(sniffImage(Buffer.from("<!doctype html><script>alert(1)</script>"))).toBeNull();
    expect(sniffImage(new Uint8Array())).toBeNull();
    for (const name of ["png", "jpeg", "webpLossy", "webpLossless", "webpAlpha"] as const) {
      for (let length = 0; length < 20; length++) expect(sniffImage(image(name).subarray(0, length))).toBeNull();
    }
  });
});

describe("profile pictures", () => {
  /** Sends raw bytes as the signed-in person; the harness client only sends JSON. */
  const send = (client: Client, method: string, path: string, body?: Uint8Array, type = "application/octet-stream") =>
    h!.app.request(path, { method, headers: { authorization: `Bearer ${client.bearer}`, ...(body ? { "content-type": type } : {}) }, ...(body ? { body: new Blob([new Uint8Array(body)]) } : {}) });
  const stored = async () => (await h!.ctx.objects.list("pictures/")).items.map((item) => item.key);

  it("stores a picture, serves it with the type found in its bytes, and replaces it without leaving the old one behind", async () => {
    h = await startAuth();
    const me = await h.bearer(ADMIN.email, ADMIN.password);
    expect((await send(me, "GET", "/api/auth/me/picture")).status).toBe(404);

    // The upload claims to be HTML; what is stored and served is what the bytes are.
    const first = await send(me, "PUT", "/api/auth/me/picture", image("png"), "text/html");
    expect(first.status).toBe(200);
    const user = await first.json();
    expect(user.picture).toEqual({ id: expect.stringMatching(/^pic_/), contentType: "image/png", bytes: image("png").length, width: 48, height: 32, updatedAt: h.clock.time });
    expect((await me.request("GET", "/api/auth/me")).json.picture).toEqual(user.picture);

    const served = await send(me, "GET", "/api/auth/me/picture");
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(served.headers.get("cache-control")).toBe("private, max-age=86400");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(served.headers.get("content-security-policy")).toContain("sandbox");
    expect(Buffer.from(await served.arrayBuffer()).equals(image("png"))).toBe(true);

    const second = await (await send(me, "PUT", "/api/auth/me/picture", image("webpLossy"))).json();
    expect(second.picture).toMatchObject({ contentType: "image/webp" });
    expect(second.picture.id).not.toBe(user.picture.id);
    expect(await stored()).toEqual([`pictures/${user.id}/${second.picture.id}`]);

    const removed = await (await send(me, "DELETE", "/api/auth/me/picture")).json();
    expect(removed.picture).toBeUndefined();
    expect(await stored()).toEqual([]);
    expect((await send(me, "GET", "/api/auth/me/picture")).status).toBe(404);
  });

  it("refuses files that are not pictures, too large, or too many pixels", async () => {
    h = await startAuth();
    const me = await h.bearer(ADMIN.email, ADMIN.password);
    const refused = async (body: Uint8Array, type?: string) => {
      const res = await send(me, "PUT", "/api/auth/me/picture", body, type);
      return { status: res.status, code: (await res.json()).error.code };
    };
    expect(await refused(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), "image/svg+xml")).toEqual({ status: 400, code: "not_an_image" });
    expect(await refused(image("gif"), "image/png")).toEqual({ status: 400, code: "not_an_image" });
    expect(await refused(image("pngWide"))).toEqual({ status: 400, code: "picture_dimensions" });
    // A real PNG header followed by padding past the limit.
    const big = Buffer.concat([image("png"), Buffer.alloc(MAX_PICTURE_BYTES)]);
    expect(await refused(big)).toEqual({ status: 413, code: "picture_too_large" });
    expect(await stored()).toEqual([]);
    expect((await me.request("GET", "/api/auth/me")).json.picture).toBeUndefined();
  });

  it("shows one person's picture to themselves and to admins only, and deletes it with the account", async () => {
    h = await startAuth({ apiToken: "service-token-for-tests-0123456789" });
    const admin = await h.bearer(ADMIN.email, ADMIN.password);
    const ada = await h.createUser(admin, { email: "ada@example.org", password: "ada has a password" });
    const bob = await h.createUser(admin, { email: "bob@example.org", password: "bob has a password" });
    const asAda = await h.bearer("ada@example.org", "ada has a password");
    const asBob = await h.bearer("bob@example.org", "bob has a password");
    expect((await send(asAda, "PUT", "/api/auth/me/picture", image("jpeg"))).status).toBe(200);

    expect((await send(asBob, "GET", `/api/users/${ada.id}/picture`)).status).toBe(403);
    expect((await send(asBob, "DELETE", `/api/users/${ada.id}/picture`)).status).toBe(403);
    expect((await send(asBob, "GET", "/api/auth/me/picture")).status).toBe(404);
    expect((await h.app.request("/api/auth/me/picture")).status).toBe(401);
    const seen = await send(admin, "GET", `/api/users/${ada.id}/picture`);
    expect(seen.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await seen.arrayBuffer()).equals(image("jpeg"))).toBe(true);
    expect((await send(admin, "GET", `/api/users/${bob.id}/picture`)).status).toBe(404);
    // The list an admin sees says who has a picture.
    const listed = (await admin.request("GET", "/api/users")).json.items;
    expect(listed.find((u: { id: string }) => u.id === ada.id).picture).toMatchObject({ contentType: "image/jpeg" });

    // The service token is nobody: it has no picture to set.
    const service = h.client({ bearer: "service-token-for-tests-0123456789" });
    expect((await send(service, "PUT", "/api/auth/me/picture", image("png"))).status).toBe(400);

    // An admin can take a picture down; deleting the account removes one too.
    expect((await (await send(admin, "DELETE", `/api/users/${ada.id}/picture`)).json()).picture).toBeUndefined();
    expect(await stored()).toEqual([]);
    expect((await send(asBob, "PUT", "/api/auth/me/picture", image("png"))).status).toBe(200);
    expect(await stored()).toHaveLength(1);
    expect((await admin.request("DELETE", `/api/users/${bob.id}`)).status).toBe(200);
    expect(await stored()).toEqual([]);
  });
});
