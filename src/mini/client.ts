import { createConnection, type Socket } from 'node:net';
import {
  FRAME_CHIME,
  FRAME_EVENT,
  FRAME_LED_STATE,
  FRAME_MIC_PCM,
  FRAME_PING,
  FRAME_SPK_PCM,
  FRAME_SPK_STOP,
  FrameDecoder,
  MAX_FRAME_LEN,
  encodeFrame,
  encodeSpkEnd,
  encodeSpkStart,
  miniEventSchema,
  type ChimeName,
  type LedState,
  type MiniEvent,
} from './protocol.ts';

export type MiniClientOptions = {
  host: string;
  port?: number;
  reconnectDelayMs?: number;
  onMicFrame?: (pcm16le16k: Buffer) => void;
  onEvent?: (event: MiniEvent) => void;
  onConnectionChange?: (connected: boolean) => void;
};

export class MiniClient {
  private readonly host: string;
  private readonly port: number;
  private readonly reconnectDelayMs: number;
  private readonly onMicFrame?: (pcm: Buffer) => void;
  private readonly onEvent?: (event: MiniEvent) => void;
  private readonly onConnectionChange?: (connected: boolean) => void;

  private socket: Socket | null = null;
  private decoder = new FrameDecoder();
  private closed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private nextUtteranceId = 1;
  private playbackWaiters = new Map<number, { resolve: () => void; reject: (err: Error) => void }>();

  constructor(options: MiniClientOptions) {
    this.host = options.host;
    this.port = options.port ?? 7800;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 2000;
    this.onMicFrame = options.onMicFrame;
    this.onEvent = options.onEvent;
    this.onConnectionChange = options.onConnectionChange;
  }

  get connected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  start(): void {
    this.closed = false;
    this.connect();
  }

  waitConnected(timeoutMs = 5000): Promise<void> {
    if (this.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out connecting to Station Mini ${this.host}:${this.port}`));
      }, timeoutMs);
      const check = setInterval(() => {
        if (this.connected) {
          cleanup();
          resolve();
        }
      }, 25);
      function cleanup() {
        clearTimeout(deadline);
        clearInterval(check);
      }
    });
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.rejectWaiters(new Error('MiniClient closed'));
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }

  ping(): void {
    this.write(encodeFrame(FRAME_PING));
  }

  setLed(state: LedState): void {
    this.write(encodeFrame(FRAME_LED_STATE, Buffer.from(state, 'utf8')));
  }

  playChime(name: ChimeName): void {
    this.write(encodeFrame(FRAME_CHIME, Buffer.from(name, 'utf8')));
  }

  stopPlayback(): void {
    this.write(encodeFrame(FRAME_SPK_STOP));
    this.rejectWaiters(new Error('Playback stopped'));
  }

  async playPcmStream(
    chunks: AsyncIterable<Buffer | Uint8Array> | Iterable<Buffer | Uint8Array>,
    sampleRate = 24_000,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.connected) throw new Error('Station Mini is not connected');
    const id = this.nextUtteranceId++;
    const done = new Promise<void>((resolve, reject) => {
      this.playbackWaiters.set(id, { resolve, reject });
    });

    const onAbort = () => {
      this.stopPlayback();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      this.write(encodeSpkStart(id, sampleRate));
      for await (const raw of chunks) {
        signal?.throwIfAborted();
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        for (let off = 0; off < buf.length; off += MAX_FRAME_LEN) {
          const slice = buf.subarray(off, Math.min(off + MAX_FRAME_LEN, buf.length));
          await this.writeWithBackpressure(encodeFrame(FRAME_SPK_PCM, slice));
        }
      }
      signal?.throwIfAborted();
      this.write(encodeSpkEnd(id));
      await done;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.playbackWaiters.delete(id);
    }
  }

  private connect(): void {
    if (this.closed || this.socket) return;
    const sock = createConnection({ host: this.host, port: this.port });
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 10_000);
    this.decoder.reset();

    sock.on('connect', () => {
      this.socket = sock;
      this.onConnectionChange?.(true);
    });

    sock.on('data', (chunk) => {
      try {
        for (const frame of this.decoder.push(chunk)) {
          this.handleFrame(frame.type, frame.payload);
        }
      } catch {
        sock.destroy();
      }
    });

    sock.on('error', () => {
      // Handled by close listener.
    });

    sock.on('close', () => {
      const wasConnected = this.socket === sock;
      if (wasConnected) {
        this.socket = null;
        this.onConnectionChange?.(false);
      }
      this.rejectWaiters(new Error('Station Mini disconnected'));
      if (!this.closed) {
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.connect();
        }, this.reconnectDelayMs);
      }
    });
  }

  private handleFrame(type: number, payload: Buffer): void {
    if (type === FRAME_MIC_PCM) {
      this.onMicFrame?.(payload);
      return;
    }
    if (type === FRAME_EVENT) {
      let raw: unknown;
      try {
        raw = JSON.parse(payload.toString('utf8'));
      } catch {
        return;
      }
      const res = miniEventSchema.safeParse(raw);
      if (!res.success) return;
      const parsed = res.data;
      if (parsed.event === 'playback_done') {
        const waiter = this.playbackWaiters.get(parsed.id);
        if (waiter) {
          this.playbackWaiters.delete(parsed.id);
          waiter.resolve();
        }
      } else if (parsed.event === 'playback_stopped') {
        this.rejectWaiters(new Error('Playback stopped'));
      }
      this.onEvent?.(parsed);
    }
  }

  private write(frame: Buffer): void {
    if (this.socket && !this.socket.destroyed) {
      this.socket.write(frame);
    }
  }

  private writeWithBackpressure(frame: Buffer): Promise<void> {
    const sock = this.socket;
    if (!sock || sock.destroyed) {
      return Promise.reject(new Error('Station Mini disconnected'));
    }
    if (sock.write(frame)) return Promise.resolve();
    const activeSock = sock;
    return new Promise((resolve, reject) => {
      function onDrain() {
        activeSock.off('close', onClose);
        resolve();
      }
      function onClose() {
        activeSock.off('drain', onDrain);
        reject(new Error('Station Mini disconnected'));
      }
      activeSock.once('drain', onDrain);
      activeSock.once('close', onClose);
    });
  }

  private rejectWaiters(err: Error): void {
    for (const waiter of this.playbackWaiters.values()) {
      waiter.reject(err);
    }
    this.playbackWaiters.clear();
  }
}
