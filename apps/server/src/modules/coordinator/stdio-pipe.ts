import { CoordinatorError, type GuestProcess } from "@botyard/core";

/** Maximum queued bytes waiting for an initial stdout listener or pending write. */
export const STDIO_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
/** Maximum buffered/forwarded stderr bytes per stdio process to prevent OOM on noisy processes. */
export const STDIO_MAX_STDERR_BYTES = 64 * 1024;
/** Maximum concurrent stdio processes per guest VM. */
export const MAX_GUEST_STDIO_SESSIONS = 16;
/** Maximum single wire frame payload on the runner HTTP stdio stream (2 MiB). */
export const STDIO_MAX_FRAME_BYTES = 2 * 1024 * 1024;

export const STDIO_FRAME_STDOUT = 0x01;
export const STDIO_FRAME_STDERR = 0x02;
export const STDIO_FRAME_CLOSED = 0x03;
export const STDIO_FRAME_HEARTBEAT = 0x04;

export type StdioFrameType =
  | typeof STDIO_FRAME_STDOUT
  | typeof STDIO_FRAME_STDERR
  | typeof STDIO_FRAME_CLOSED
  | typeof STDIO_FRAME_HEARTBEAT;

/** Encodes a single 5-byte length-prefixed binary frame for runner<->API stdio streaming. */
export function encodeStdioFrame(type: StdioFrameType, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(5 + payload.byteLength);
  out[0] = type;
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(1, payload.byteLength, false);
  if (payload.byteLength > 0) out.set(payload, 5);
  return out;
}

/** Splits payloads exceeding STDIO_MAX_FRAME_BYTES into multiple frames. */
export function encodeStdioChunks(type: typeof STDIO_FRAME_STDOUT | typeof STDIO_FRAME_STDERR, data: Uint8Array): Uint8Array[] {
  if (data.byteLength <= STDIO_MAX_FRAME_BYTES) return [encodeStdioFrame(type, data)];
  const frames: Uint8Array[] = [];
  for (let offset = 0; offset < data.byteLength; offset += STDIO_MAX_FRAME_BYTES) {
    frames.push(encodeStdioFrame(type, data.subarray(offset, Math.min(data.byteLength, offset + STDIO_MAX_FRAME_BYTES))));
  }
  return frames;
}

/**
 * Incrementally decodes 5-byte length-prefixed stdio frames in O(n) time with no quadratic copies.
 * Rejects on unknown frame types, oversized payloads, or truncated EOF, cancelling upstream on failure.
 */
export async function readStdioFrames(
  stream: ReadableStream<Uint8Array>,
  onFrame: (type: StdioFrameType, payload: Uint8Array) => void,
  signal?: AbortSignal,
): Promise<void> {
  const reader = stream.getReader();
  const header = new Uint8Array(5);
  const headerView = new DataView(header.buffer);
  let headerPos = 0;
  let frameType: StdioFrameType | undefined;
  let payload: Uint8Array | undefined;
  let payloadPos = 0;
  let failed = false;

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      let offset = 0;
      while (offset < value.byteLength) {
        if (payload === undefined) {
          const need = 5 - headerPos;
          const take = Math.min(need, value.byteLength - offset);
          header.set(value.subarray(offset, offset + take), headerPos);
          headerPos += take;
          offset += take;
          if (headerPos < 5) continue;

          const type = header[0]!;
          if (type !== STDIO_FRAME_STDOUT && type !== STDIO_FRAME_STDERR && type !== STDIO_FRAME_CLOSED && type !== STDIO_FRAME_HEARTBEAT) {
            throw new Error(`Unknown runner stdio frame type: ${type}`);
          }
          const len = headerView.getUint32(1, false);
          if (len > STDIO_MAX_FRAME_BYTES) {
            throw new Error("Runner stdio frame exceeded maximum payload size.");
          }
          headerPos = 0;
          if (len === 0) {
            onFrame(type, new Uint8Array(0));
            continue;
          }
          frameType = type;
          payload = new Uint8Array(len);
          payloadPos = 0;
        } else {
          const need = payload.byteLength - payloadPos;
          const take = Math.min(need, value.byteLength - offset);
          payload.set(value.subarray(offset, offset + take), payloadPos);
          payloadPos += take;
          offset += take;
          if (payloadPos === payload.byteLength) {
            const finishedType = frameType!;
            const finishedPayload = payload;
            frameType = undefined;
            payload = undefined;
            payloadPos = 0;
            onFrame(finishedType, finishedPayload);
          }
        }
      }
    }
    if (!signal?.aborted && (headerPos > 0 || payload !== undefined)) {
      throw new Error("Runner stdio stream ended mid-frame.");
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (failed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

export interface GuestProcessController {
  readonly process: GuestProcess;
  readonly closed: boolean;
  pushData(chunk: Uint8Array): void;
  pushStderr(chunk: Uint8Array): void;
  emitClose(reason: string): void;
}

/**
 * Creates a `GuestProcess` facade with bounded early buffering (so output/close arriving
 * between `spawn()` and listener attachment is never lost) and serialized bounded writes.
 */
export function createGuestProcessController(options: {
  write: (data: Uint8Array, signal?: AbortSignal) => Promise<void>;
  close: () => Promise<void>;
  maxBufferBytes?: number;
  maxStderrBytes?: number;
}): GuestProcessController {
  const maxBufferBytes = options.maxBufferBytes ?? STDIO_MAX_BUFFER_BYTES;
  const maxStderrBytes = options.maxStderrBytes ?? STDIO_MAX_STDERR_BYTES;
  const dataListeners = new Set<(chunk: Uint8Array) => void>();
  const stderrListeners = new Set<(chunk: Uint8Array) => void>();
  const closeListeners = new Set<(reason: string) => void>();

  let pendingData: Uint8Array[] = [];
  let pendingDataBytes = 0;
  let pendingStderr: Uint8Array[] = [];
  let pendingStderrBytes = 0;
  let totalStderrBytes = 0;
  let closeReason: string | undefined;
  let closeBackendPromise: Promise<void> | undefined;
  let writeChain: Promise<void> = Promise.resolve();
  let queuedWriteBytes = 0;

  const closeBackendOnce = (): Promise<void> => {
    if (!closeBackendPromise) {
      closeBackendPromise = options.close().catch(() => {});
    }
    return closeBackendPromise;
  };

  const emitClose = (reason: string) => {
    if (closeReason !== undefined) return;
    closeReason = reason;
    for (const listener of [...closeListeners]) {
      try { listener(reason); } catch { /* ignore listener errors */ }
    }
    closeListeners.clear();
  };

  const pushData = (chunk: Uint8Array) => {
    if (closeReason !== undefined || chunk.byteLength === 0) return;
    if (dataListeners.size > 0) {
      for (const listener of [...dataListeners]) listener(chunk);
      return;
    }
    if (pendingDataBytes + chunk.byteLength > maxBufferBytes) {
      pendingData = [];
      pendingDataBytes = 0;
      emitClose("stdout_buffer_overflow");
      void closeBackendOnce();
      return;
    }
    pendingData.push(chunk);
    pendingDataBytes += chunk.byteLength;
  };

  const pushStderr = (chunk: Uint8Array) => {
    if (closeReason !== undefined || chunk.byteLength === 0) return;
    const remaining = maxStderrBytes - totalStderrBytes;
    if (remaining <= 0) return;
    const bounded = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
    totalStderrBytes += bounded.byteLength;
    if (stderrListeners.size > 0) {
      for (const listener of [...stderrListeners]) listener(bounded);
      return;
    }
    if (pendingStderrBytes + bounded.byteLength <= maxStderrBytes) {
      pendingStderr.push(bounded);
      pendingStderrBytes += bounded.byteLength;
    }
  };

  const proc: GuestProcess = {
    get closed() {
      return closeReason !== undefined;
    },
    async write(data: Uint8Array, writeOptions?: { signal?: AbortSignal }): Promise<void> {
      writeOptions?.signal?.throwIfAborted();
      if (closeReason !== undefined) {
        throw new CoordinatorError("not_running", "The guest stdio process is closed.");
      }
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      if (bytes.byteLength === 0) return;
      if (queuedWriteBytes + bytes.byteLength > maxBufferBytes) {
        throw new Error("Guest stdio write queue limit exceeded.");
      }
      queuedWriteBytes += bytes.byteLength;
      const next = writeChain.then(async () => {
        try {
          writeOptions?.signal?.throwIfAborted();
          if (closeReason !== undefined) {
            throw new CoordinatorError("not_running", "The guest stdio process is closed.");
          }
          await options.write(bytes, writeOptions?.signal);
        } finally {
          queuedWriteBytes = Math.max(0, queuedWriteBytes - bytes.byteLength);
        }
      });
      writeChain = next.catch(() => {});
      await next;
    },
    onData(listener: (chunk: Uint8Array) => void): () => void {
      dataListeners.add(listener);
      if (pendingData.length > 0) {
        const queued = pendingData;
        pendingData = [];
        pendingDataBytes = 0;
        for (const chunk of queued) listener(chunk);
      }
      return () => {
        dataListeners.delete(listener);
      };
    },
    onStderr(listener: (chunk: Uint8Array) => void): () => void {
      stderrListeners.add(listener);
      if (pendingStderr.length > 0) {
        const queued = pendingStderr;
        pendingStderr = [];
        pendingStderrBytes = 0;
        for (const chunk of queued) listener(chunk);
      }
      return () => {
        stderrListeners.delete(listener);
      };
    },
    onClose(listener: (reason: string) => void): () => void {
      if (closeReason !== undefined) {
        const reason = closeReason;
        let active = true;
        queueMicrotask(() => {
          if (active) listener(reason);
        });
        return () => {
          active = false;
        };
      }
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    async close(): Promise<void> {
      pendingData = [];
      pendingDataBytes = 0;
      pendingStderr = [];
      pendingStderrBytes = 0;
      emitClose("closed");
      await closeBackendOnce();
    },
  };

  return {
    process: proc,
    get closed() {
      return closeReason !== undefined;
    },
    pushData,
    pushStderr,
    emitClose,
  };
}
