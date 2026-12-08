import { createServer } from 'node:net';
import { describe, expect, test } from 'bun:test';
import { MiniClient } from './client.ts';
import {
  FRAME_EVENT,
  FRAME_LED_STATE,
  FRAME_MIC_PCM,
  FRAME_SPK_END,
  FRAME_SPK_PCM,
  FRAME_SPK_START,
  FrameDecoder,
  encodeFrame,
  type MiniEvent,
} from './protocol.ts';

describe('MiniClient TCP framing', () => {
  test('receives mic frames, sets LED state, and streams speaker PCM until playback_done', async () => {
    const seenLeds: string[] = [];
    let spkBytes = 0;

    const server = createServer((sock) => {
      const dec = new FrameDecoder();
      sock.write(
        encodeFrame(
          FRAME_EVENT,
          Buffer.from(
            JSON.stringify({
              event: 'hello',
              sample_rate: 16000,
              channels: 1,
              format: 's16le',
              mic_muted: false,
            }),
          ),
        ),
      );
      sock.write(encodeFrame(FRAME_MIC_PCM, Buffer.alloc(1024, 7)));

      sock.on('data', (chunk) => {
        for (const frame of dec.push(chunk)) {
          if (frame.type === FRAME_LED_STATE) {
            seenLeds.push(frame.payload.toString('utf8'));
          } else if (frame.type === FRAME_SPK_START) {
            spkBytes = 0;
          } else if (frame.type === FRAME_SPK_PCM) {
            spkBytes += frame.payload.length;
          } else if (frame.type === FRAME_SPK_END) {
            const id = frame.payload.readUInt32LE(0);
            sock.write(
              encodeFrame(
                FRAME_EVENT,
                Buffer.from(JSON.stringify({ event: 'playback_done', id })),
              ),
            );
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    const { port } = addr;

    const events: MiniEvent[] = [];
    const micChunks: Buffer[] = [];
    const client = new MiniClient({
      host: '127.0.0.1',
      port,
      onEvent: (ev) => events.push(ev),
      onMicFrame: (pcm) => micChunks.push(pcm),
    });

    try {
      client.start();
      await client.waitConnected(2000);
      client.setLed('listening');
      await client.playPcmStream([Buffer.alloc(2048, 1), Buffer.alloc(1024, 2)], 24_000);
      client.setLed('idle');
      await Bun.sleep(50);

      expect(micChunks.length).toBe(1);
      expect(micChunks[0]!.length).toBe(1024);
      expect(spkBytes).toBe(3072);
      expect(seenLeds).toEqual(['listening', 'idle']);
      expect(events.some((e) => e.event === 'hello')).toBe(true);
      expect(events.some((e) => e.event === 'playback_done')).toBe(true);
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
