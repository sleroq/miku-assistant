/*
 * Domain contracts between the TypeScript assistant runtime and the local
 * voice sidecar on desktop (wake-word + VAD + STT + Miku TTS).
 */

export type SidecarHealth = {
  ok: boolean;
  wakeWord: string;
  sttModel: string;
  ttsEngine: string;
  sampleRateIn: number;
  sampleRateOut: number;
};

export type WakeDetectionEvent = {
  type: 'wake';
  keyword: string;
  score: number;
};

export type SpeechSegmentEvent = {
  type: 'utterance';
  /** Raw 16 kHz mono s16le PCM bytes captured after the wake word until end-of-speech VAD. */
  pcm16le16k: Buffer;
  durationMs: number;
};

export type TranscribeResult = {
  text: string;
  language: string;
  durationMs: number;
};

export type SynthesizeRequest = {
  text: string;
  language?: 'en' | 'ru' | 'auto';
};

export interface VoiceSidecarClient {
  health(signal?: AbortSignal): Promise<SidecarHealth>;
  transcribe(pcm16le16k: Buffer, signal?: AbortSignal): Promise<TranscribeResult>;
  synthesizeStream(
    req: SynthesizeRequest,
    signal?: AbortSignal,
  ): AsyncIterable<Buffer>;
}
