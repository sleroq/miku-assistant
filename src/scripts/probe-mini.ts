import { MiniClient } from '../mini/client.ts';
import { loadConfig } from '../config.ts';

function generateSinePcm(freqHz: number, durationMs: number, sampleRate: number): Buffer {
  const frames = Math.floor((sampleRate * durationMs) / 1000);
  const buf = Buffer.allocUnsafe(frames * 2);
  for (let i = 0; i < frames; i++) {
    const env = Math.sin((Math.PI * i) / frames);
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * env * 7000);
    buf.writeInt16LE(sample, i * 2);
  }
  return buf;
}

function pcmRms(buf: Buffer): number {
  const samples = Math.floor(buf.length / 2);
  if (samples === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples; i++) {
    const s = buf.readInt16LE(i * 2);
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples);
}

async function main() {
  const config = loadConfig();
  let micFrames = 0;
  let peakRms = 0;

  const mini = new MiniClient({
    host: config.mini.host,
    port: config.mini.port,
    onEvent(ev) {
      console.log('[mini event]', JSON.stringify(ev));
    },
    onMicFrame(pcm) {
      micFrames++;
      const rms = pcmRms(pcm);
      if (rms > peakRms) peakRms = rms;
    },
  });

  mini.start();
  await mini.waitConnected(5000);
  console.log(`Connected to Station Mini at ${config.mini.host}:${config.mini.port}`);

  mini.setLed('listening');
  mini.playChime('wake');
  await Bun.sleep(600);

  mini.setLed('thinking');
  await Bun.sleep(600);

  mini.setLed('speaking');
  const tone = generateSinePcm(523.25, 350, 24_000);
  await mini.playPcmStream([tone], 24_000);
  console.log('Playback drained cleanly.');

  mini.setLed('idle');
  await Bun.sleep(200);
  console.log(`Received ${micFrames} mic frames (16 kHz mono, peak RMS=${peakRms.toFixed(1)})`);

  mini.close();
}

await main();
