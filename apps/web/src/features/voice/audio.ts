/**
 * Shared Web Audio helpers for live voice transports:
 * - PCM16 <-> Float32 conversion and linear resampling
 * - Base64 encoding/decoding for WebSocket PCM frames
 * - Queued AudioBufferSourceNode playback with instant flush() on barge-in
 * - Microphone capture + AnalyserNode RMS audio level metering (0..1)
 */

/** Resamples mono Float32 PCM using linear interpolation. Returns input as-is when rates match. */
export function resampleFloat32(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate <= 0 || toRate <= 0 || fromRate === toRate || samples.length === 0) return samples;
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const low = Math.floor(pos);
    const high = Math.min(samples.length - 1, low + 1);
    const frac = pos - low;
    out[i] = samples[low]! * (1 - frac) + samples[high]! * frac;
  }
  return out;
}

/** Converts mono Float32 samples (-1..1) to signed 16-bit little-endian PCM bytes. */
export function float32ToPcm16Bytes(samples: Float32Array): Uint8Array {
  const buffer = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(i * 2, int16, true);
  }
  return new Uint8Array(buffer);
}

/** Converts signed 16-bit little-endian PCM bytes (or Int16Array) to Float32 (-1..1). */
export function pcm16ToFloat32(pcm: Uint8Array | Int16Array): Float32Array {
  if (pcm instanceof Int16Array) {
    const out = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) {
      const s = pcm[i]!;
      out[i] = s < 0 ? s / 0x8000 : s / 0x7fff;
    }
    return out;
  }
  const sampleCount = Math.floor(pcm.byteLength / 2);
  const view = new DataView(pcm.buffer, pcm.byteOffset, sampleCount * 2);
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    const s = view.getInt16(i * 2, true);
    out[i] = s < 0 ? s / 0x8000 : s / 0x7fff;
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Converts Float32 PCM (optionally resampling) into base64-encoded PCM16LE. */
export function float32ToPcm16Base64(samples: Float32Array, fromRate?: number, toRate?: number): string {
  const resampled = fromRate && toRate && fromRate !== toRate ? resampleFloat32(samples, fromRate, toRate) : samples;
  return bytesToBase64(float32ToPcm16Bytes(resampled));
}

/**
 * Base64 PCM16LE silence. A vendor that listens for the end of speech needs to hear quiet after
 * the microphone stops, or the person's last words stay an unfinished turn.
 */
export function silentPcm16Base64(sampleRate: number, ms: number): string {
  return float32ToPcm16Base64(new Float32Array(Math.round((sampleRate * ms) / 1000)));
}

/** Decodes base64 PCM16LE into normalized Float32 samples (-1..1). */
export function base64Pcm16ToFloat32(base64: string): Float32Array {
  return pcm16ToFloat32(base64ToBytes(base64));
}

/** Normalized RMS level in [0, 1] suitable for visual volume meters. */
export function computeRmsLevel(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    sum += s * s;
  }
  const rms = Math.sqrt(sum / samples.length);
  // Amplify typical speech RMS (~0.05..0.25) smoothly into 0..1.
  return Math.min(1, rms * 3.5);
}

export function getAudioContextCtor(): typeof AudioContext | undefined {
  const win = globalThis as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
  return win.AudioContext ?? win.webkitAudioContext;
}

/** Extracts UTF-8 JSON text from a WebSocket message (string, Blob, or ArrayBuffer/View). */
export async function readWsText(data: unknown): Promise<string | null> {
  if (typeof data === "string") return data;
  if (data instanceof Blob) return await data.text();
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  return null;
}

/** Requests a voice-optimized microphone stream with clean error messages. */
export async function requestMicrophoneStream(): Promise<MediaStream> {
  if (!globalThis.navigator?.mediaDevices?.getUserMedia) {
    throw new Error("Microphone access is not available in this browser.");
  }
  try {
    return await globalThis.navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err) {
    if (err instanceof DOMException) {
      if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError") {
        throw new Error("Microphone permission was denied. Allow microphone access and try again.");
      }
      if (err.name === "NotFoundError" || err.name === "DevicesNotFoundError") {
        throw new Error("No microphone was found on this device.");
      }
      if (err.name === "NotReadableError") {
        throw new Error("Your microphone is busy in another app.");
      }
    }
    throw new Error("Could not access the microphone.");
  }
}

export interface PcmPlaybackQueueOptions {
  sampleRate?: number;
  onPlaybackEnd?: () => void;
  onAudioLevel?: (level: number) => void;
}

/**
 * Schedules incoming PCM16 audio chunks seamlessly via AudioBufferSourceNode,
 * supporting instant `flush()` when the user interrupts (barge-in).
 */
export class PcmPlaybackQueue {
  private ctx: AudioContext | null = null;
  private nextStartTime = 0;
  private activeSources = new Set<AudioBufferSourceNode>();
  private readonly defaultSampleRate: number;
  private readonly onPlaybackEnd?: () => void;
  private readonly onAudioLevel?: (level: number) => void;
  private closed = false;

  constructor(opts: PcmPlaybackQueueOptions = {}) {
    this.defaultSampleRate = opts.sampleRate ?? 24_000;
    this.onPlaybackEnd = opts.onPlaybackEnd;
    this.onAudioLevel = opts.onAudioLevel;
  }

  private ensureContext(): AudioContext | null {
    if (this.closed) return null;
    if (this.ctx) {
      if (this.ctx.state === "suspended") void this.ctx.resume().catch(() => {});
      return this.ctx;
    }
    const Ctor = getAudioContextCtor();
    if (!Ctor) return null;
    try {
      this.ctx = new Ctor({ sampleRate: this.defaultSampleRate });
    } catch {
      this.ctx = new Ctor();
    }
    if (this.ctx.state === "suspended") void this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  /**
   * Creates and resumes the playback AudioContext synchronously inside a user
   * gesture (e.g. clicking "Start call") so iOS Safari / Capacitor allow audio
   * chunks that arrive later on a WebSocket callback.
   */
  unlock(): void {
    this.ensureContext();
  }

  enqueueBase64(base64: string, sampleRate = this.defaultSampleRate): void {
    if (this.closed || !base64) return;
    const samples = base64Pcm16ToFloat32(base64);
    this.enqueueFloat32(samples, sampleRate);
  }

  enqueueFloat32(samples: Float32Array, sampleRate = this.defaultSampleRate): void {
    if (this.closed || samples.length === 0) return;
    if (this.onAudioLevel) this.onAudioLevel(computeRmsLevel(samples));
    const ctx = this.ensureContext();
    if (!ctx) return;

    const buffer = ctx.createBuffer(1, samples.length, sampleRate);
    buffer.getChannelData(0).set(samples);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);

    const now = ctx.currentTime;
    const startAt = Math.max(now, this.nextStartTime);
    this.nextStartTime = startAt + buffer.duration;
    this.activeSources.add(source);

    source.onended = () => {
      this.activeSources.delete(source);
      if (this.activeSources.size === 0 && !this.closed) {
        this.nextStartTime = 0;
        this.onAudioLevel?.(0);
        this.onPlaybackEnd?.();
      }
    };
    source.start(startAt);
  }

  /** Immediately stops all playing/scheduled buffers (used on barge-in/interrupt). */
  flush(): void {
    for (const source of this.activeSources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // Source may already have stopped.
      }
      try {
        source.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
    }
    this.activeSources.clear();
    this.nextStartTime = 0;
    this.onAudioLevel?.(0);
  }

  get isPlaying(): boolean {
    return this.activeSources.size > 0;
  }

  close(): void {
    this.closed = true;
    this.flush();
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}

export interface VolumeMeterHandle {
  setMuted(muted: boolean): void;
  stop(): void;
}

/**
 * Lightweight microphone AnalyserNode volume meter (0..1) for transports that
 * handle audio transport natively (e.g. WebRTC).
 */
export function createVolumeMeter(stream: MediaStream, onLevel: (level: number) => void): VolumeMeterHandle {
  const Ctor = getAudioContextCtor();
  if (!Ctor) {
    return {
      setMuted(muted) {
        if (muted) onLevel(0);
      },
      stop() {
        onLevel(0);
      },
    };
  }
  let muted = false;
  let stopped = false;
  let ctx: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let analyser: AnalyserNode | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  try {
    ctx = new Ctor();
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});
    source = ctx.createMediaStreamSource(stream);
    analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    const data = new Float32Array(analyser.fftSize);
    timer = setInterval(() => {
      if (stopped) return;
      if (muted || !analyser) {
        onLevel(0);
        return;
      }
      if (typeof analyser.getFloatTimeDomainData === "function") {
        analyser.getFloatTimeDomainData(data);
        onLevel(computeRmsLevel(data));
      }
    }, 60);
  } catch {
    // Non-fatal: voice call still works without the visual level meter.
  }

  return {
    setMuted(next) {
      muted = next;
      if (muted) onLevel(0);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      try {
        source?.disconnect();
      } catch {
        // Ignore
      }
      try {
        analyser?.disconnect();
      } catch {
        // Ignore
      }
      if (ctx) {
        void ctx.close().catch(() => {});
        ctx = null;
      }
      onLevel(0);
    },
  };
}

export interface MicPcmCaptureOptions {
  targetSampleRate: number;
  onPcmBase64: (base64: string) => void;
  onAudioLevel?: (level: number) => void;
}

/**
 * Captures microphone audio, resamples to `targetSampleRate` PCM16LE base64 chunks,
 * and reports normalized 0..1 audio level for the UI meter.
 */
export class MicPcmCapture {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private silentGain: GainNode | null = null;
  private muted = false;
  private stopped = false;
  private readonly opts: MicPcmCaptureOptions;

  constructor(opts: MicPcmCaptureOptions) {
    this.opts = opts;
  }

  async start(): Promise<void> {
    if (this.stopped) return;
    const stream = await requestMicrophoneStream();
    if (this.stopped) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    this.stream = stream;
    for (const track of stream.getAudioTracks()) track.enabled = !this.muted;

    const Ctor = getAudioContextCtor();
    if (!Ctor) {
      this.stop();
      throw new Error("Live audio capture is not supported in this browser.");
    }

    // Firefox throws on createMediaStreamSource when AudioContext's sampleRate
    // doesn't match the mic stream's native rate; fall back to native rate and
    // let resampleFloat32 convert to targetSampleRate.
    try {
      this.ctx = new Ctor({ sampleRate: this.opts.targetSampleRate });
      this.source = this.ctx.createMediaStreamSource(stream);
    } catch {
      if (this.ctx) {
        void this.ctx.close().catch(() => {});
        this.ctx = null;
      }
      this.ctx = new Ctor();
      this.source = this.ctx.createMediaStreamSource(stream);
    }
    if (this.ctx.state === "suspended") void this.ctx.resume().catch(() => {});

    if (typeof this.ctx.createScriptProcessor !== "function") {
      this.stop();
      throw new Error("Live audio capture is not supported in this browser.");
    }

    this.processor = this.ctx.createScriptProcessor(2048, 1, 1);
    this.silentGain = this.ctx.createGain();
    this.silentGain.gain.value = 0;

    this.processor.onaudioprocess = (event) => {
      if (this.stopped) return;
      if (this.muted) {
        this.opts.onAudioLevel?.(0);
        return;
      }
      const input = event.inputBuffer.getChannelData(0);
      this.opts.onAudioLevel?.(computeRmsLevel(input));
      const base64 = float32ToPcm16Base64(input, this.ctx?.sampleRate, this.opts.targetSampleRate);
      if (base64) this.opts.onPcmBase64(base64);
    };

    this.source.connect(this.processor);
    this.processor.connect(this.silentGain);
    this.silentGain.connect(this.ctx.destination);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.stream) {
      for (const track of this.stream.getAudioTracks()) track.enabled = !muted;
    }
    if (muted) this.opts.onAudioLevel?.(0);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.processor) {
      this.processor.onaudioprocess = null;
      try {
        this.processor.disconnect();
      } catch {
        // Ignore
      }
      this.processor = null;
    }
    if (this.source) {
      try {
        this.source.disconnect();
      } catch {
        // Ignore
      }
      this.source = null;
    }
    if (this.silentGain) {
      try {
        this.silentGain.disconnect();
      } catch {
        // Ignore
      }
      this.silentGain = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.opts.onAudioLevel?.(0);
  }
}
