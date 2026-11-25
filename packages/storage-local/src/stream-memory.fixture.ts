// Isolate live-buffer accounting from the test runner and unrelated garbage collection.
import { createHash } from "node:crypto";
import { FsObjectStore } from "./fs.ts";

const store = new FsObjectStore({ root: process.argv[2]! });
global.gc!();
const baseline = process.memoryUsage().arrayBuffers;
let peak = 0;
function sample() {
  global.gc!();
  peak = Math.max(peak, process.memoryUsage().arrayBuffers - baseline);
}

const input = createHash("sha256");
const output = createHash("sha256");
const chunkSize = 256 * 1024;
let produced = 0;
const info = await store.put("snapshot", new ReadableStream({
  pull(controller) {
    if (produced % 32 === 0) sample();
    if (produced === 200) {
      controller.close();
      return;
    }
    const chunk = Buffer.alloc(chunkSize, produced++);
    input.update(chunk);
    controller.enqueue(chunk);
  },
}));
const object = (await store.get("snapshot"))!;
sample();
let read = 0;
const reader = object.body.getReader();
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  if (Math.floor((read + value.length) / (4 * chunkSize)) !== Math.floor(read / (4 * chunkSize))) sample();
  read += value.length;
  output.update(value);
}
console.log(JSON.stringify({ size: info.size, read, peak, actualHash: output.digest("hex"), expectedHash: input.digest("hex") }));
