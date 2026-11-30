import { describe, expect, it } from 'vitest';

import { computeMetrics } from './metrics.ts';
import type { TranscriptWord } from './transcribe.ts';

/** Builds a word list at a fixed rate, one word every `gapMs`. */
function wordsAt(texts: string[], gapMs = 400): TranscriptWord[] {
  let t = 0;
  return texts.map((text) => {
    const start = t / 1000;
    t += gapMs;
    return { text, start, end: t / 1000 - 0.05 };
  });
}

describe('computeMetrics — hand-checked transcript', () => {
  // A transcript with known, hand-counted positions for every metric:
  // "so, um, the the- uh the paper argues that, you know, retrieval kind of
  //  matters more than review."
  //
  // Fillers (2): um, uh
  // Hedges (2): "you know", "kind of"
  // 15 words total.
  const transcript = [
    'so,', 'um,', 'the', 'the-', 'uh', 'the', 'paper', 'argues', 'that,',
    'you', 'know,', 'retrieval', 'kind', 'of', 'matters', 'more', 'than', 'review.',
  ];

  it('counts exactly the two filler tokens, not the retained disfluency "the the-"', () => {
    const metrics = computeMetrics(wordsAt(transcript), 8_000);
    expect(metrics.fillerCount).toBe(2);
  });

  it('counts exactly the two hedge phrases', () => {
    const metrics = computeMetrics(wordsAt(transcript), 8_000);
    expect(metrics.hedgeCount).toBe(2);
  });

  it('never matches a filler as a substring of a real word', () => {
    // "sum" and "uhm-related" must not trip the "um"/"uh" match.
    const metrics = computeMetrics(wordsAt(['the', 'sum', 'is', 'large']), 3_000);
    expect(metrics.fillerCount).toBe(0);
  });

  it('is case-insensitive and punctuation-tolerant on fillers', () => {
    const metrics = computeMetrics(wordsAt(['Um,', 'UH.', 'well']), 3_000);
    expect(metrics.fillerCount).toBe(2);
  });

  it('reports word count and duration exactly as given', () => {
    const metrics = computeMetrics(wordsAt(transcript), 8_000);
    expect(metrics.wordCount).toBe(18);
    expect(metrics.durationMs).toBe(8_000);
  });

  it('computes words per minute from the recording length, not the last word', () => {
    // 30 words spoken across a 15-second recording is 120 wpm — even though
    // The reader went quiet for the last few seconds before stopping.
    const words = wordsAt(Array.from({ length: 30 }, (_, i) => `word${i}`), 300);
    const metrics = computeMetrics(words, 15_000);
    expect(metrics.wpm).toBe(120);
  });

  it('rates are per 100 words, comparable across answers of different lengths', () => {
    const short = computeMetrics(wordsAt(['um', 'yes']), 1_000);
    const long = computeMetrics(wordsAt(['um', ...Array(98).fill('word')]), 20_000);
    expect(short.fillerRate).toBe(50); // 1 filler / 2 words
    expect(long.fillerRate).toBe(1); // 1 filler / 99 words
  });
});

describe('computeMetrics — pauses', () => {
  it('counts a long pause mid-clause as searching', () => {
    const words: TranscriptWord[] = [
      { text: 'the', start: 0, end: 0.3 },
      { text: 'argument', start: 0.35, end: 0.8 },
      // 1.2s gap, and "argument" has no clause-ending punctuation — searching.
      { text: 'is', start: 2.0, end: 2.2 },
    ];
    const metrics = computeMetrics(words, 3_000);
    expect(metrics.midclausePauses).toBe(1);
  });

  it('does not count a long pause right after a clause boundary', () => {
    const words: TranscriptWord[] = [
      { text: 'first', start: 0, end: 0.3 },
      { text: 'point.', start: 0.35, end: 0.8 },
      // Same 1.2s gap, but it follows a sentence-ending period — a breath, not
      // a stumble.
      { text: 'Second', start: 2.0, end: 2.3 },
    ];
    const metrics = computeMetrics(words, 3_000);
    expect(metrics.midclausePauses).toBe(0);
  });

  it('does not count a short mid-clause gap', () => {
    const words = wordsAt(['this', 'flows', 'normally'], 400);
    expect(computeMetrics(words, 2_000).midclausePauses).toBe(0);
  });

  it('reports the single longest gap regardless of clause position', () => {
    const words: TranscriptWord[] = [
      { text: 'one', start: 0, end: 0.2 },
      { text: 'two', start: 0.3, end: 0.5 },
      { text: 'three', start: 3.0, end: 3.2 }, // 2.5s gap, the longest
      { text: 'four.', start: 3.3, end: 3.5 },
      { text: 'five', start: 5.5, end: 5.7 }, // 2.0s gap but after a period
    ];
    const metrics = computeMetrics(words, 6_000);
    expect(metrics.longestPauseMs).toBe(2500);
  });
});

describe('computeMetrics — edge cases', () => {
  it('handles an empty transcript without dividing by zero', () => {
    const metrics = computeMetrics([], 5_000);
    expect(metrics).toMatchObject({
      wordCount: 0, fillerCount: 0, fillerRate: 0, hedgeCount: 0, hedgeRate: 0,
      midclausePauses: 0, longestPauseMs: 0, wpm: 0,
    });
  });

  it('handles a single word with no gaps to measure', () => {
    const metrics = computeMetrics([{ text: 'hello', start: 0, end: 0.4 }], 1_000);
    expect(metrics.midclausePauses).toBe(0);
    expect(metrics.longestPauseMs).toBe(0);
  });

  it('does not double-count overlapping hedge phrases as separate hits', () => {
    // "you know" appears once; must not also register a phantom second hit.
    const metrics = computeMetrics(wordsAt(['you', 'know', 'what', 'happened']), 400);
    expect(metrics.hedgeCount).toBe(1);
  });
});
