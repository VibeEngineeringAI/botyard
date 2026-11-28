// One guest image per child process. Native decoding has its own lifetime and no server credentials.
import { crc32, inflateSync } from "node:zlib";
import sharp from "sharp";
import { guestFileLimit } from "../coordinator/provider.ts";
import { indexedPng, pngChunk, pngSignature } from "./png-palette.ts";

export type PngReply =
  | { png: Uint8Array; width: number; height: number }
  | { error: string };

const pixelLimit = 4_194_304;
const standardRgb = pngChunk("sRGB", Buffer.from([0]));
const invalid = "Could not read the PNG. Export it again as a valid, non-interlaced PNG.";
const colorLengths = new Map([["sRGB", 1], ["gAMA", 4], ["cHRM", 32], ["cICP", 4]]);
const pixelChunks = new Set(["PLTE", "tRNS", "IDAT", "IEND"]);
class ImageError extends Error {}

sharp.cache(false);
sharp.concurrency(1);
sharp.block({ operation: ["VipsForeignLoad"] });
sharp.unblock({ operation: ["VipsForeignLoadPngBuffer"] });

function checkProfile(chunk: Buffer, gray: boolean) {
  const message = "The PNG color profile is invalid or exceeds 4 MiB. Export it in sRGB and try again.";
  const payload = chunk.subarray(8, -4);
  const endName = payload.indexOf(0);
  if (endName < 1 || endName > 79 || payload[endName + 1] !== 0) throw new ImageError(message);
  let icc: Buffer;
  try {
    icc = inflateSync(payload.subarray(endName + 2), { maxOutputLength: 4 * 1024 * 1024 });
  } catch (cause) {
    throw new ImageError(message, { cause });
  }
  if (icc.length < 128 || icc.readUInt32BE(0) !== icc.length || icc.toString("latin1", 36, 40) !== "acsp"
    || icc.toString("latin1", 16, 20) !== (gray ? "GRAY" : "RGB ")) throw new ImageError(message);
}

function prepare(input: Buffer) {
  if (input.length < 45 || input.length > guestFileLimit || !input.subarray(0, 8).equals(pngSignature)
    || input.readUInt32BE(8) !== 13 || input.toString("latin1", 12, 16) !== "IHDR") throw new ImageError(invalid);
  const width = input.readUInt32BE(16);
  const height = input.readUInt32BE(20);
  if (!width || !height || width > 8192 || height > 8192 || width * height > pixelLimit) {
    throw new ImageError("Resize the PNG to at most 4,194,304 pixels and 8192 pixels per side.");
  }
  if (input[28] !== 0) throw new ImageError("Export the PNG without interlacing and try again.");
  const pixels: Buffer[] = [];
  const metadata = new Map<string, Buffer>();
  const seen = new Set<string>();
  let offset = 8;
  for (let count = 0; offset + 12 <= input.length && count < 8192; count++) {
    const length = input.readUInt32BE(offset);
    const kind = input.toString("latin1", offset + 4, offset + 8);
    const end = offset + length + 12;
    if (end > input.length) throw new ImageError(invalid);
    const chunk = input.subarray(offset, end);
    offset = end;
    if (crc32(chunk.subarray(4, -4)) !== chunk.readUInt32BE(chunk.length - 4)) throw new ImageError(invalid);
    if (kind === "acTL" || kind === "fcTL" || kind === "fdAT") {
      throw new ImageError("This is an animated PNG. Export the frame you want to show as a static PNG.");
    }
    if (kind === "IHDR" || pixelChunks.has(kind) || kind === "iCCP" || kind === "eXIf" || colorLengths.has(kind)) {
      if (kind !== "IDAT" && seen.has(kind)) throw new ImageError(invalid);
      seen.add(kind);
      if (pixelChunks.has(kind)) {
        if (kind === "PLTE" && (length === 0 || length > 768 || length % 3 !== 0)) throw new ImageError(invalid);
        pixels.push(chunk);
      } else {
        const expected = colorLengths.get(kind);
        if (expected !== undefined && length !== expected) throw new ImageError(invalid);
        metadata.set(kind, chunk);
      }
    } else if ((chunk[4]! & 0x20) === 0) {
      throw new ImageError(invalid);
    }
    if (kind === "IEND") {
      if (length || offset !== input.length) throw new ImageError(invalid);
      break;
    }
  }
  if (!seen.has("IEND") || !seen.has("IDAT")) throw new ImageError(invalid);

  // cICP takes precedence over ICC, which takes precedence over legacy sRGB/gAMA/cHRM.
  const cicp = metadata.get("cICP");
  if (cicp && !cicp.subarray(8, 12).equals(Buffer.from([1, 13, 0, 1]))) {
    throw new ImageError("Export this PNG in standard dynamic range sRGB before sharing it.");
  }
  const header = metadata.get("IHDR")!;
  const decoderInput = [pngSignature, header];
  const icc = !cicp && metadata.get("iCCP");
  const srgb = metadata.get("sRGB");
  const color: Buffer[] = [];
  if (icc) {
    checkProfile(icc, input[25] === 0 || input[25] === 4);
    decoderInput.push(icc);
    color.push(standardRgb);
  } else if (cicp) {
    color.push(standardRgb);
  } else if (srgb) {
    if (srgb[8]! > 3) throw new ImageError(invalid);
    color.push(srgb);
  } else {
    // libvips ignores these numeric color parameters. Keep them on the newly encoded
    // samples so a color-managed viewer interprets them as it did the source pixels.
    const gamma = metadata.get("gAMA");
    if (gamma) {
      if (!gamma.readUInt32BE(8)) throw new ImageError(invalid);
      color.push(gamma);
    }
    const primaries = metadata.get("cHRM");
    if (primaries) color.push(primaries);
  }
  const exif = metadata.get("eXIf");
  if (exif) decoderInput.push(exif);
  return { source: Buffer.concat([...decoderInput, ...pixels]), color: Buffer.concat(color), hasProfile: !!icc };
}

async function normalize(input: Buffer) {
  const { source, color, hasProfile } = prepare(input);
  const options = { limitInputPixels: pixelLimit, failOn: "warning" } as const;
  const image = sharp(source, options).autoOrient().timeout({ seconds: 5 });
  let warned = false;
  image.on("warning", () => { warned = true; });
  if (hasProfile) {
    if (!(await image.metadata()).hasProfile) throw new ImageError("Could not read the PNG color profile. Export it in sRGB.");
    image.withIccProfile("srgb", { attach: false });
  }
  const { data, info: { width, height } } = await image.png({ adaptiveFiltering: true }).toBuffer({ resolveWithObject: true });
  if (warned) throw new ImageError("Could not decode the PNG reliably. Export it again in sRGB.");
  let encoded: Buffer = data;
  if (data.length + color.length > guestFileLimit) {
    const rgba = await sharp(data, options).ensureAlpha().toColourspace("srgb").raw().toBuffer();
    const indexed = indexedPng(rgba, width, height);
    if (!indexed || indexed.length + color.length > guestFileLimit) {
      const bytes = data.length + color.length;
      const size = (bytes / 1024 ** 2).toFixed(2);
      throw new ImageError(`The ${width} × ${height} PNG is ${size} MiB (${bytes} bytes) after encoding for chat. The limit is 5 MiB. Reduce its dimensions or export with at most 256 colors.`);
    }
    encoded = indexed;
  }
  // Color signaling must precede the palette and image data.
  const png = color.length ? Buffer.concat([encoded.subarray(0, 33), color, encoded.subarray(33)]) : encoded;
  return { png, width, height };
}

let finished = false;
process.once("disconnect", () => {
  if (!finished) process.exit(1);
});

process.once("message", async (bytes: Uint8Array) => {
  let reply: PngReply;
  try {
    reply = await normalize(Buffer.from(bytes));
  } catch (error) {
    reply = { error: error instanceof ImageError ? error.message : invalid };
  }
  finished = true;
  if (process.connected && process.send) {
    process.send(reply, () => process.disconnect?.());
  }
});
