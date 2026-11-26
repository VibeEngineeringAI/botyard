import { crc32, deflateSync } from "node:zlib";

export const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

export function pngChunk(kind: string, data: Buffer): Buffer {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length);
  bytes.write(kind, 4, 4, "ascii");
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

/** A lossless fallback for plots. Each distinct RGBA value gets its own palette entry. */
export function indexedPng(rgba: Buffer, width: number, height: number): Buffer | null {
  const colors = new Map<number, number>();
  const palette = Buffer.alloc(256 * 3);
  const alpha = Buffer.alloc(256);
  // One filter byte (zero, no filter) followed by one byte per pixel in each row.
  const rows = Buffer.alloc((width + 1) * height);
  let transparentEntries = 0;
  let pixel = 0;
  for (let y = 0; y < height; y++) {
    let indexOffset = y * (width + 1) + 1;
    for (let x = 0; x < width; x++, pixel += 4) {
      const color = rgba.readUInt32BE(pixel);
      let index = colors.get(color);
      if (index === undefined) {
        index = colors.size;
        if (index === 256) return null;
        colors.set(color, index);
        rgba.copy(palette, index * 3, pixel, pixel + 3);
        alpha[index] = rgba[pixel + 3]!;
        if (alpha[index] !== 255) transparentEntries = index + 1;
      }
      rows[indexOffset++] = index;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 3;
  const chunks = [pngSignature, pngChunk("IHDR", header), pngChunk("PLTE", palette.subarray(0, colors.size * 3))];
  if (transparentEntries) chunks.push(pngChunk("tRNS", alpha.subarray(0, transparentEntries)));
  chunks.push(pngChunk("IDAT", deflateSync(rows)), pngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}
