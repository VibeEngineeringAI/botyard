import type { JSONRPCMessage, MCPTransport, MCPTransportCloseOptions, MCPTransportSendOptions } from "@ai-sdk/mcp";
import { CoordinatorError, type GuestProcess } from "@botyard/core";

/** Maximum bytes buffered for a single JSON-RPC stdout line before killing a runaway guest MCP process (4 MiB). */
export const DEFAULT_MAX_MCP_LINE_BYTES = 4 * 1024 * 1024;
/** Maximum total stdout bytes accepted from one guest MCP session in a turn (64 MiB). */
export const DEFAULT_MAX_MCP_TOTAL_BYTES = 64 * 1024 * 1024;
/** Maximum bytes kept in the bounded stderr tail ring buffer for startup diagnostics (8 KiB). */
export const DEFAULT_MAX_MCP_STDERR_BYTES = 8 * 1024;

export interface GuestStdioMCPTransportOptions {
  /** Maximum JSON-RPC line size in bytes. Default 4 MiB. */
  maxLineBytes?: number;
  /** Maximum total stdout bytes per session. Default 64 MiB. */
  maxTotalBytes?: number;
  /** Maximum stderr tail bytes retained for diagnostics. Default 8 KiB. */
  maxStderrBytes?: number;
  /** Abort signal covering initial process spawn (`start()`). */
  signal?: AbortSignal;
}

function isVmLossReason(reason: string | undefined): boolean {
  if (!reason) return false;
  if (
    reason === "guest_exited"
    || reason === "stopping"
    || reason === "owner_changed"
    || reason === "stream_error"
    || reason === "eof"
    || reason === "lost"
  ) {
    return true;
  }
  return /computer (?:process )?stopped|not running|watchdog|disconnected/i.test(reason);
}

/**
 * `@ai-sdk/mcp` transport speaking newline-delimited JSON-RPC 2.0 over a `GuestProcess`
 * spawned inside a bot's leased computer (`vm.spawn(..., { pty: false })`).
 */
export class GuestStdioMCPTransport implements MCPTransport {
  // Standard stdio MCP servers speak legacy `initialize` directly; skipping `server/discover` avoids probe latency.
  readonly supportsProtocolVersionDiscovery = false;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  protocolVersion?: string;

  private readonly open: (signal?: AbortSignal) => Promise<GuestProcess>;
  private readonly maxLineBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxStderrBytes: number;
  private readonly connectSignal?: AbortSignal;
  private readonly startAbort = new AbortController();
  private readonly decoder = new TextDecoder();
  private readonly encoder = new TextEncoder();

  private proc?: GuestProcess;
  private unsubData?: () => void;
  private unsubStderr?: () => void;
  private unsubClose?: () => void;
  private lineChunks: Uint8Array[] = [];
  private lineBytes = 0;
  private totalStdoutBytes = 0;
  private stderrChunks: Buffer[] = [];
  private stderrBytes = 0;
  private started = false;
  private closed = false;
  private closedByCaller = false;
  private closeNotified = false;
  private _exitReason?: string;
  private _lostComputer = false;

  constructor(
    open: (signal?: AbortSignal) => Promise<GuestProcess>,
    options: GuestStdioMCPTransportOptions = {},
  ) {
    this.open = open;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_MCP_LINE_BYTES;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_MCP_TOTAL_BYTES;
    this.maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_MCP_STDERR_BYTES;
    if (options.signal) this.connectSignal = options.signal;
  }

  get exitReason(): string | undefined {
    return this._exitReason;
  }

  /** True when the underlying VM/lease disconnected unexpectedly rather than being closed by the turn or exiting normally. */
  get lostComputer(): boolean {
    return !this.closedByCaller && (this._lostComputer || isVmLossReason(this._exitReason));
  }

  /** Returns the bounded stderr tail collected from the guest process (never log raw without scrubbing). */
  stderrText(): string {
    if (this.stderrBytes === 0) return "";
    return Buffer.concat(this.stderrChunks, this.stderrBytes).toString("utf8").trim();
  }

  setProtocolVersion(version: string): void {
    this.protocolVersion = version;
  }

  async start(): Promise<void> {
    if (this.started) throw new Error("GuestStdioMCPTransport already started.");
    if (this.closed) throw new Error("GuestStdioMCPTransport is closed.");
    this.started = true;

    const signal = this.connectSignal
      ? AbortSignal.any([this.connectSignal, this.startAbort.signal])
      : this.startAbort.signal;
    signal.throwIfAborted();

    const proc = await this.open(signal);
    if (this.closed) {
      await proc.close().catch(() => {});
      throw new Error("GuestStdioMCPTransport was closed while starting.");
    }
    this.proc = proc;

    this.unsubStderr = proc.onStderr?.((chunk) => {
      this.appendStderr(chunk);
    });
    this.unsubData = proc.onData((chunk) => {
      this.handleStdoutChunk(chunk);
    });
    this.unsubClose = proc.onClose((reason) => {
      this._exitReason ??= reason;
      if (!this.closedByCaller && isVmLossReason(reason)) {
        this._lostComputer = true;
      }
      this.detach();
      this.closed = true;
      this.notifyClose();
    });
  }

  async send(message: JSONRPCMessage, options?: MCPTransportSendOptions): Promise<void> {
    options?.signal?.throwIfAborted();
    if (this.closed || !this.proc || this.proc.closed) {
      throw new Error("GuestStdioMCPTransport is not connected.");
    }
    const payload = this.encoder.encode(JSON.stringify(message) + "\n");
    try {
      await this.proc.write(payload, options?.signal ? { signal: options.signal } : undefined);
    } catch (error) {
      if (error instanceof CoordinatorError && (error.code === "not_running" || error.code === "not_found")) {
        this._lostComputer = true;
      }
      const err = error instanceof Error ? error : new Error(String(error));
      this.onerror?.(err);
      if (this.proc.closed) {
        this.closed = true;
        this.notifyClose();
      }
      throw err;
    }
  }

  async close(_options?: MCPTransportCloseOptions): Promise<void> {
    this.closedByCaller = true;
    await this.closeInternal();
  }

  private async closeInternal(): Promise<void> {
    if (this.closed && !this.proc) {
      this.notifyClose();
      return;
    }
    this.closed = true;
    if (!this.startAbort.signal.aborted) {
      this.startAbort.abort(new DOMException("Transport closed.", "AbortError"));
    }
    this.detach();
    this.lineChunks = [];
    this.lineBytes = 0;
    const proc = this.proc;
    this.proc = undefined;
    this.notifyClose();
    if (proc) {
      await proc.close().catch(() => {});
    }
  }

  private detach(): void {
    this.unsubData?.();
    this.unsubData = undefined;
    this.unsubStderr?.();
    this.unsubStderr = undefined;
    this.unsubClose?.();
    this.unsubClose = undefined;
  }

  private notifyClose(): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.onclose?.();
  }

  private appendStderr(chunk: Uint8Array): void {
    if (chunk.byteLength === 0 || this.maxStderrBytes <= 0) return;
    const buf = Buffer.from(chunk);
    if (buf.length >= this.maxStderrBytes) {
      this.stderrChunks = [Buffer.from(buf.subarray(buf.length - this.maxStderrBytes))];
      this.stderrBytes = this.maxStderrBytes;
      return;
    }
    this.stderrChunks.push(buf);
    this.stderrBytes += buf.length;
    while (this.stderrBytes > this.maxStderrBytes && this.stderrChunks.length > 0) {
      const overflow = this.stderrBytes - this.maxStderrBytes;
      const head = this.stderrChunks[0]!;
      if (head.length <= overflow) {
        this.stderrChunks.shift();
        this.stderrBytes -= head.length;
      } else {
        this.stderrChunks[0] = head.subarray(overflow);
        this.stderrBytes -= overflow;
      }
    }
  }

  private handleStdoutChunk(chunk: Uint8Array): void {
    if (this.closed || chunk.byteLength === 0) return;
    this.totalStdoutBytes += chunk.byteLength;
    if (this.totalStdoutBytes > this.maxTotalBytes) {
      this.failOutputLimit("output_limit_exceeded", "The MCP server exceeded the maximum output limit for this turn.");
      return;
    }
    let start = 0;
    for (let i = 0; i < chunk.byteLength; i++) {
      if (chunk[i] !== 0x0a /* \n */) continue;
      const piece = chunk.subarray(start, i);
      const total = this.lineBytes + piece.byteLength;
      if (total > this.maxLineBytes) {
        this.failOutputLimit("line_limit_exceeded", "The MCP server output exceeded the maximum line size limit.");
        return;
      }
      let lineBytes: Uint8Array;
      if (this.lineChunks.length === 0) {
        lineBytes = piece;
      } else {
        lineBytes = new Uint8Array(total);
        let offset = 0;
        for (const prev of this.lineChunks) {
          lineBytes.set(prev, offset);
          offset += prev.byteLength;
        }
        lineBytes.set(piece, offset);
        this.lineChunks = [];
        this.lineBytes = 0;
      }
      start = i + 1;
      if (lineBytes.byteLength > 0 && lineBytes[lineBytes.byteLength - 1] === 0x0d /* \r */) {
        lineBytes = lineBytes.subarray(0, lineBytes.byteLength - 1);
      }
      this.dispatchLine(lineBytes);
      if (this.closed) return;
    }
    if (start < chunk.byteLength) {
      const tail = chunk.subarray(start);
      if (this.lineBytes + tail.byteLength > this.maxLineBytes) {
        this.failOutputLimit("line_limit_exceeded", "The MCP server output exceeded the maximum line size limit.");
        return;
      }
      // Copy slice so retaining tail never pins a larger backing buffer.
      this.lineChunks.push(tail.slice());
      this.lineBytes += tail.byteLength;
    }
  }

  private failOutputLimit(reason: string, message: string): void {
    this.lineChunks = [];
    this.lineBytes = 0;
    this._exitReason ??= reason;
    this.onerror?.(new Error(message));
    void this.closeInternal();
  }

  private dispatchLine(lineBytes: Uint8Array): void {
    const text = this.decoder.decode(lineBytes).trim();
    if (!text) return;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || (parsed as { jsonrpc?: unknown }).jsonrpc !== "2.0") {
        throw new Error("Received non-JSON-RPC message from guest MCP server.");
      }
      this.onmessage?.(parsed as JSONRPCMessage);
    } catch (error) {
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
    }
  }
}
