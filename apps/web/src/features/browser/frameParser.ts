import type { BrowserInputEvent, ScreenMode } from "@botyard/core";

export interface DecodedScreenFrame {
  seq: number;
  w: number;
  h: number;
  ts: number;
  mode: ScreenMode;
  url?: string;
  origin?: string;
  title?: string;
  targetId?: string;
  heartbeat?: boolean;
  jpeg?: Uint8Array;
}

const MAX_HEADER_BYTES = 64 * 1024;
const MAX_JPEG_BYTES = 8 * 1024 * 1024;
const decoder = new TextDecoder();

/**
 * Incremental binary frame parser for `application/vnd.botyard.frames`:
 * `u32BE headerLen | JSON header | u32BE jpegLen | JPEG bytes`.
 */
export class FrameStreamParser {
  private buf: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): DecodedScreenFrame[] {
    if (chunk.byteLength > 0) {
      const merged = new Uint8Array(this.buf.byteLength + chunk.byteLength);
      merged.set(this.buf, 0);
      merged.set(chunk, this.buf.byteLength);
      this.buf = merged;
    }
    const frames: DecodedScreenFrame[] = [];
    for (;;) {
      if (this.buf.byteLength < 4) break;
      const view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
      const headerLen = view.getUint32(0, false);
      if (headerLen > MAX_HEADER_BYTES) {
        this.buf = new Uint8Array(0);
        throw new Error("Invalid screen frame header length.");
      }
      if (this.buf.byteLength < 8 + headerLen) break;
      const jpegLen = view.getUint32(4 + headerLen, false);
      if (jpegLen > MAX_JPEG_BYTES) {
        this.buf = new Uint8Array(0);
        throw new Error("Screen frame payload exceeds limit.");
      }
      const total = 8 + headerLen + jpegLen;
      if (this.buf.byteLength < total) break;
      const headerText = decoder.decode(this.buf.subarray(4, 4 + headerLen));
      const jpeg = jpegLen > 0 ? this.buf.slice(8 + headerLen, total) : undefined;
      this.buf = total >= this.buf.byteLength ? new Uint8Array(0) : this.buf.slice(total);
      const header = JSON.parse(headerText) as Omit<DecodedScreenFrame, "jpeg">;
      frames.push({ ...header, ...(jpeg ? { jpeg } : {}) });
    }
    return frames;
  }

  reset(): void {
    this.buf = new Uint8Array(0);
  }
}

/**
 * Batches normalized human input events every `intervalMs` (default 40 ms),
 * coalescing consecutive pointer moves and capping batches at 200 events.
 */
export class InputBatcher {
  private queue: BrowserInputEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly intervalMs: number;
  private readonly maxBatchSize: number;
  private readonly onFlush: (events: BrowserInputEvent[]) => void;

  constructor(onFlush: (events: BrowserInputEvent[]) => void, options: { intervalMs?: number; maxBatchSize?: number } = {}) {
    this.onFlush = onFlush;
    this.intervalMs = options.intervalMs ?? 40;
    this.maxBatchSize = options.maxBatchSize ?? 200;
  }

  enqueue(event: BrowserInputEvent): void {
    // Coalesce consecutive move events so rapid mouse motion does not flood the batch.
    if (event.t === "move" && this.queue.length > 0 && this.queue[this.queue.length - 1]!.t === "move") {
      this.queue[this.queue.length - 1] = event;
    } else {
      this.queue.push(event);
    }
    if (this.queue.length >= this.maxBatchSize) {
      this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.intervalMs);
    }
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.queue.length === 0) return;
    const batch = this.queue.splice(0, this.maxBatchSize);
    this.onFlush(batch);
    if (this.queue.length > 0 && !this.timer) {
      this.timer = setTimeout(() => this.flush(), this.intervalMs);
    }
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.queue = [];
  }
}
