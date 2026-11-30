import { DeepgramClient } from '@deepgram/sdk';

import { deepgramKey } from '../config.ts';

/**
 * Deepgram, behind one function. Chosen specifically because it preserves
 * disfluencies: Whisper and the browser's built-in speech API both silently
 * delete "um"/"uh" as noise, which would make every fluency metric in this
 * app a fabrication rather than a measurement.
 *
 * Nothing outside this file imports `@deepgram/sdk` — swapping providers is a
 * one-file change, and every caller works off `TranscriptWord[]`.
 */

export interface TranscriptWord {
  text: string;
  /** Seconds from the start of the recording. */
  start: number;
  end: number;
}

export interface Transcript {
  text: string;
  words: TranscriptWord[];
}

let client: DeepgramClient | null = null;

function getClient(): DeepgramClient | null {
  const key = deepgramKey();
  if (!key) return null;
  if (!client) client = new DeepgramClient({ apiKey: key });
  return client;
}

export function hasTranscription(): boolean {
  return deepgramKey() !== null;
}

/**
 * `audio` is whatever the browser's MediaRecorder produced — normally
 * `audio/webm;codecs=opus`. Deepgram detects the container from the bytes, so
 * the caller doesn't need to know or declare the codec.
 */
export async function transcribe(audio: Buffer): Promise<Transcript | null> {
  const dg = getClient();
  if (!dg) return null;

  const data = await dg.listen.v1.media.transcribeFile(audio, {
    model: 'nova-3',
    // The one setting this whole feature exists for: without it, disfluencies
    // are stripped before they ever reach the response.
    filler_words: true,
    punctuate: true,
    smart_format: true,
  });

  if (!('results' in data)) return null; // async/callback response — not used here

  const alternative = data.results.channels?.[0]?.alternatives?.[0];
  if (!alternative) return null;

  const words: TranscriptWord[] = (alternative.words ?? [])
    .filter(
      (w): w is { word: string; start: number; end: number } =>
        typeof w.word === 'string' && typeof w.start === 'number' && typeof w.end === 'number',
    )
    .map((w) => ({ text: w.word, start: w.start, end: w.end }));

  return { text: alternative.transcript ?? '', words };
}
