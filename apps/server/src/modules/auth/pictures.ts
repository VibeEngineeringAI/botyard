/** Profile pictures: what an upload really is, and where its bytes live. */
import { MAX_PICTURE_BYTES, MAX_PICTURE_PIXELS, type UserPicture } from "@botyard/core";
import { HttpError } from "../../context.ts";

export interface ImageFacts {
  contentType: UserPicture["contentType"];
  width: number;
  height: number;
}

const ascii = (bytes: Uint8Array, at: number, text: string) => text.split("").every((ch, i) => bytes[at + i] === ch.charCodeAt(0));
const u16be = (b: Uint8Array, at: number) => (b[at]! << 8) | b[at + 1]!;
const u24le = (b: Uint8Array, at: number) => b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16);
const u32be = (b: Uint8Array, at: number) => b[at]! * 2 ** 24 + ((b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!);

function png(b: Uint8Array): ImageFacts | null {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 24 || !signature.every((byte, i) => b[i] === byte) || !ascii(b, 12, "IHDR")) return null;
  return { contentType: "image/png", width: u32be(b, 16), height: u32be(b, 20) };
}

/** Walks the segments to the frame header, which holds the size. */
function jpeg(b: Uint8Array): ImageFacts | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null;
  let at = 2;
  while (at + 9 < b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1]!;
    if (marker === 0xff) { at++; continue; }
    // Markers that stand alone, without a length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { at += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = u16be(b, at + 2);
    if (length < 2) return null;
    const startOfFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (startOfFrame) return { contentType: "image/jpeg", height: u16be(b, at + 5), width: u16be(b, at + 7) };
    at += 2 + length;
  }
  return null;
}

function webp(b: Uint8Array): ImageFacts | null {
  if (b.length < 30 || !ascii(b, 0, "RIFF") || !ascii(b, 8, "WEBP")) return null;
  const size = (width: number, height: number): ImageFacts => ({ contentType: "image/webp", width, height });
  if (ascii(b, 12, "VP8X")) return size(u24le(b, 24) + 1, u24le(b, 27) + 1);
  if (ascii(b, 12, "VP8 ")) {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return size((b[26]! | (b[27]! << 8)) & 0x3fff, (b[28]! | (b[29]! << 8)) & 0x3fff);
  }
  if (ascii(b, 12, "VP8L")) {
    if (b[20] !== 0x2f) return null;
    const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! * 2 ** 24);
    return size((bits & 0x3fff) + 1, (Math.floor(bits / 2 ** 14) & 0x3fff) + 1);
  }
  return null;
}

/** What the bytes are, whatever the upload claimed. Null for anything but a PNG, JPEG or WebP image. */
export function sniffImage(bytes: Uint8Array): ImageFacts | null {
  return png(bytes) ?? jpeg(bytes) ?? webp(bytes);
}

const tooLarge = () => new HttpError(413, "picture_too_large", `Pictures may be at most ${MAX_PICTURE_BYTES / 1024} KiB.`);

/** Reads an upload, giving up as soon as it passes the size limit. */
export async function readPicture(req: Request): Promise<{ bytes: Buffer; facts: ImageFacts }> {
  if (Number(req.headers.get("content-length")) > MAX_PICTURE_BYTES) throw tooLarge();
  const reader = req.body?.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > MAX_PICTURE_BYTES) {
          await reader.cancel();
          throw tooLarge();
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const bytes = Buffer.concat(chunks, length);
  const facts = sniffImage(bytes);
  if (!facts) throw new HttpError(400, "not_an_image", "Use a PNG, JPEG or WebP image.");
  // A small file can still unpack into a huge bitmap in the browser of whoever looks at it.
  if (facts.width < 1 || facts.height < 1 || facts.width > MAX_PICTURE_PIXELS || facts.height > MAX_PICTURE_PIXELS) {
    throw new HttpError(400, "picture_dimensions", `Pictures may be at most ${MAX_PICTURE_PIXELS} pixels on a side.`);
  }
  return { bytes, facts };
}
