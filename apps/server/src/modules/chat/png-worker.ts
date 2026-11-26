// Runs off the server event loop. Only the newly encoded pixels leave this worker.
import { parentPort, workerData } from "node:worker_threads";
import { PNG } from "pngjs";
import { guestFileLimit } from "../coordinator/provider.ts";

function normalize(input: Buffer) {
  if (input.length < 45 || input.length > guestFileLimit || !input.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
    || input.readUInt32BE(8) !== 13 || input.toString("latin1", 12, 16) !== "IHDR") {
    throw new Error("Invalid PNG header.");
  }
  const width = input.readUInt32BE(16);
  const height = input.readUInt32BE(20);
  // pngjs bounds inflation to the declared rows on its non-interlaced path.
  if (!width || !height || width > 8192 || height > 8192 || width * height > 4_194_304 || input[28] !== 0) {
    throw new Error("Unsupported PNG dimensions or interlacing.");
  }
  // Ensure the decoder sees exactly the checked header. Bound palette expansion
  // and the number of chunks independently of compressed byte size.
  let offset = 33;
  let palette = false;
  let ended = false;
  for (let count = 0; offset + 12 <= input.length && count < 8192; count++) {
    const length = input.readUInt32BE(offset);
    const kind = input.toString("latin1", offset + 4, offset + 8);
    offset += length + 12;
    if (offset > input.length || kind === "IHDR") throw new Error("Invalid PNG chunk.");
    if (kind === "PLTE") {
      if (palette || length > 768) throw new Error("Invalid PNG palette.");
      palette = true;
    }
    if (kind === "IEND") {
      ended = length === 0 && offset === input.length;
      break;
    }
  }
  if (!ended) throw new Error("Invalid PNG end.");
  const pixels = PNG.sync.read(input);
  pixels.gamma = 0;
  const png = PNG.sync.write(pixels, { deflateLevel: 3 });
  if (png.length > guestFileLimit) throw new Error("Encoded PNG too large.");
  return { png, width, height };
}

try {
  parentPort!.postMessage(normalize(Buffer.from(workerData as Uint8Array)));
} catch {
  parentPort!.postMessage(null);
}
