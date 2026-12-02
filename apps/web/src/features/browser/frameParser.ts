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
const INITIAL_BUF_BYTES = 64 * 1024;
const MAX_IDLE_BUF_BYTES = 256 * 1024;
const decoder = new TextDecoder();

/**
 * Incremental binary frame parser for `application/vnd.botyard.frames`:
 * `u32BE headerLen | JSON header | u32BE jpegLen | JPEG bytes`.
 * Uses a growable pre-sized buffer with read/write offsets to avoid O(N^2) copies per chunk.
 */
export class FrameStreamParser {
  private buf: Uint8Array = new Uint8Array(INITIAL_BUF_BYTES);
  private readOffset = 0;
  private writeOffset = 0;

  private append(chunk: Uint8Array): void {
    const len = chunk.byteLength;
    if (len === 0) return;
    const unread = this.writeOffset - this.readOffset;
    if (this.writeOffset + len > this.buf.byteLength) {
      const needed = unread + len;
      if (needed <= this.buf.byteLength) {
        if (unread > 0) this.buf.copyWithin(0, this.readOffset, this.writeOffset);
        this.readOffset = 0;
        this.writeOffset = unread;
      } else {
        let nextCap = Math.max(INITIAL_BUF_BYTES, this.buf.byteLength * 2);
        while (nextCap < needed) nextCap *= 2;
        const next = new Uint8Array(nextCap);
        if (unread > 0) next.set(this.buf.subarray(this.readOffset, this.writeOffset), 0);
        this.buf = next;
        this.readOffset = 0;
        this.writeOffset = unread;
      }
    }
    this.buf.set(chunk, this.writeOffset);
    this.writeOffset += len;
  }

  push(chunk: Uint8Array): DecodedScreenFrame[] {
    this.append(chunk);
    const frames: DecodedScreenFrame[] = [];
    const view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
    for (;;) {
      const available = this.writeOffset - this.readOffset;
      if (available < 4) break;
      const headerLen = view.getUint32(this.readOffset, false);
      if (headerLen > MAX_HEADER_BYTES) {
        this.reset();
        throw new Error("Invalid screen frame header length.");
      }
      if (available < 8 + headerLen) break;
      const jpegLen = view.getUint32(this.readOffset + 4 + headerLen, false);
      if (jpegLen > MAX_JPEG_BYTES) {
        this.reset();
        throw new Error("Screen frame payload exceeds limit.");
      }
      const total = 8 + headerLen + jpegLen;
      if (available < total) break;
      const headerStart = this.readOffset + 4;
      const headerText = decoder.decode(this.buf.subarray(headerStart, headerStart + headerLen));
      const jpegStart = this.readOffset + 8 + headerLen;
      const jpeg = jpegLen > 0 ? this.buf.slice(jpegStart, jpegStart + jpegLen) : undefined;
      this.readOffset += total;
      const header = JSON.parse(headerText) as Omit<DecodedScreenFrame, "jpeg">;
      frames.push({ ...header, ...(jpeg ? { jpeg } : {}) });
    }
    if (this.readOffset === this.writeOffset) {
      this.readOffset = 0;
      this.writeOffset = 0;
      if (this.buf.byteLength > MAX_IDLE_BUF_BYTES) {
        this.buf = new Uint8Array(INITIAL_BUF_BYTES);
      }
    }
    return frames;
  }

  reset(): void {
    this.buf = new Uint8Array(INITIAL_BUF_BYTES);
    this.readOffset = 0;
    this.writeOffset = 0;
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
  private readonly canFlush: () => boolean;

  constructor(
    onFlush: (events: BrowserInputEvent[]) => void,
    options: { intervalMs?: number; maxBatchSize?: number; canFlush?: () => boolean } = {},
  ) {
    this.onFlush = onFlush;
    this.intervalMs = options.intervalMs ?? 40;
    this.maxBatchSize = options.maxBatchSize ?? 200;
    this.canFlush = options.canFlush ?? (() => true);
  }

  enqueue(event: BrowserInputEvent): void {
    const prev = this.queue.length > 0 ? this.queue[this.queue.length - 1] : undefined;
    // Coalesce consecutive move events so rapid pointer motion does not flood the batch.
    if (event.t === "move" && prev?.t === "move") {
      this.queue[this.queue.length - 1] = event;
    } else if (event.t === "wheel" && prev?.t === "wheel") {
      // Coalesce consecutive wheel events so smooth touch-scrolling stays responsive under 200-event batch caps.
      this.queue[this.queue.length - 1] = {
        t: "wheel",
        dx: prev.dx + event.dx,
        dy: prev.dy + event.dy,
        x: event.x,
        y: event.y,
      };
    } else {
      this.queue.push(event);
    }
    if (this.queue.length >= this.maxBatchSize && this.canFlush()) {
      this.flush();
      return;
    }
    if (!this.timer && this.canFlush()) {
      this.timer = setTimeout(() => this.flush(), this.intervalMs);
    }
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.queue.length === 0 || !this.canFlush()) return;
    const batch = this.queue.splice(0, this.maxBatchSize);
    this.onFlush(batch);
    if (this.queue.length > 0 && !this.timer && this.canFlush()) {
      this.timer = setTimeout(() => this.flush(), this.intervalMs);
    }
  }

  clear(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.queue = [];
  }

  hasPending(): boolean {
    return this.queue.length > 0;
  }

  dispose(): void {
    this.clear();
  }
}
