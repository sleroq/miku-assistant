import { z } from 'zod';

export const FRAME_PING = 0x00;
export const FRAME_MIC_PCM = 0x01;
export const FRAME_EVENT = 0x02;
export const FRAME_SPK_PCM = 0x10;
export const FRAME_SPK_START = 0x11;
export const FRAME_SPK_END = 0x12;
export const FRAME_SPK_STOP = 0x13;
export const FRAME_LED_STATE = 0x14;
export const FRAME_CHIME = 0x15;

export const MAX_FRAME_LEN = 65_536;
export const HEADER_BYTES = 5;

export type LedState = 'idle' | 'listening' | 'thinking' | 'speaking' | 'alert' | 'error';
export type ChimeName = 'wake' | 'done' | 'error';

export const miniEventSchema = z.discriminatedUnion('event', [
  z.object({
    event: z.literal('hello'),
    sample_rate: z.number(),
    channels: z.number(),
    format: z.string(),
    mic_muted: z.boolean(),
  }),
  z.object({ event: z.literal('mic_mute'), muted: z.boolean() }),
  z.object({ event: z.literal('playback_done'), id: z.number() }),
  z.object({ event: z.literal('playback_stopped') }),
]);

export type MiniEvent = z.infer<typeof miniEventSchema>;

export type WireFrame = {
  type: number;
  payload: Buffer;
};

export function encodeFrame(type: number, payload: Buffer | Uint8Array = Buffer.alloc(0)): Buffer {
  if (payload.byteLength > MAX_FRAME_LEN) {
    throw new Error(`Frame payload exceeds ${MAX_FRAME_LEN} bytes`);
  }
  const out = Buffer.allocUnsafe(HEADER_BYTES + payload.byteLength);
  out[0] = type & 0xff;
  out.writeUInt32LE(payload.byteLength, 1);
  if (payload.byteLength > 0) {
    out.set(payload, HEADER_BYTES);
  }
  return out;
}

export function encodeSpkStart(utteranceId: number, sampleRate: number): Buffer {
  const payload = Buffer.allocUnsafe(8);
  payload.writeUInt32LE(utteranceId >>> 0, 0);
  payload.writeUInt32LE(sampleRate >>> 0, 4);
  return encodeFrame(FRAME_SPK_START, payload);
}

export function encodeSpkEnd(utteranceId: number): Buffer {
  const payload = Buffer.allocUnsafe(4);
  payload.writeUInt32LE(utteranceId >>> 0, 0);
  return encodeFrame(FRAME_SPK_END, payload);
}

export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer | Uint8Array | string): WireFrame[] {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.buf = this.buf.length === 0 ? incoming : Buffer.concat([this.buf, incoming]);

    const frames: WireFrame[] = [];
    while (this.buf.length >= HEADER_BYTES) {
      const type = this.buf[0]!;
      const len = this.buf.readUInt32LE(1);
      if (len > MAX_FRAME_LEN) {
        this.buf = Buffer.alloc(0);
        throw new Error(`Corrupt mini-voice frame length: ${len}`);
      }
      if (this.buf.length < HEADER_BYTES + len) break;
      const payload = this.buf.subarray(HEADER_BYTES, HEADER_BYTES + len);
      frames.push({ type, payload: Buffer.from(payload) });
      this.buf = this.buf.subarray(HEADER_BYTES + len);
    }
    return frames;
  }

  reset(): void {
    this.buf = Buffer.alloc(0);
  }
}
