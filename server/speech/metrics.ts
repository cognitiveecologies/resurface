import type { TranscriptWord } from './transcribe.ts';

/**
 * Everything here is deterministic — computed from word timings in code, never
 * by a model. These numbers have to mean the same thing in six months as they
 * do today, and an LLM asked "how many fillers" twice on the same transcript
 * is not guaranteed to agree with itself.
 */

// Deepgram's `filler_words: true` emits these as literal words in the
// transcript. Matched case-insensitively and as a whole token, never a
// substring — "sum" must never count as "um".
const FILLER_WORDS = new Set(['um', 'uh', 'uhh', 'umm', 'mm', 'hmm', 'huh']);

// Multi-word hedges. Checked against the lowercased, punctuation-stripped
// transcript text rather than word-by-word, since these are phrases.
const HEDGES = [
  'kind of', 'sort of', 'i think', 'i guess', 'i mean', 'just', 'maybe',
  'a little bit', 'a bit', 'probably', 'i suppose', 'you know',
];

/** A pause longer than this, landing mid-clause, reads as searching rather than breathing. */
const SEARCHING_PAUSE_MS = 800;

// Clause-final punctuation: a pause right after one of these is normal
// speech rhythm, not hesitation, and must not count against the speaker.
const CLAUSE_END = /[.!?,;:—-]$/;

export interface ComputedMetrics {
  wordCount: number;
  durationMs: number;
  wpm: number;
  fillerCount: number;
  fillerRate: number;
  hedgeCount: number;
  hedgeRate: number;
  midclausePauses: number;
  longestPauseMs: number;
}

function isFiller(word: string): boolean {
  return FILLER_WORDS.has(word.toLowerCase().replace(/[^a-z]/g, ''));
}

function countHedges(text: string): number {
  const normalized = ` ${text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ')} `;
  let count = 0;
  for (const hedge of HEDGES) {
    const needle = ` ${hedge} `;
    let from = 0;
    for (;;) {
      const at = normalized.indexOf(needle, from);
      if (at === -1) break;
      count++;
      from = at + needle.length - 1; // allow overlapping-free consecutive matches
    }
  }
  return count;
}

/**
 * Computes every metric from one pass over the word list. `durationMs` is
 * passed separately from the recording itself — the gap between the last
 * word's end time and the true recording length (trailing silence while
 * the reader decided they were done) is real signal, not noise, but it isn't
 * something the word list alone can tell you.
 */
export function computeMetrics(words: TranscriptWord[], durationMs: number): ComputedMetrics {
  const wordCount = words.length;
  const minutes = durationMs / 60_000;
  const wpm = minutes > 0 ? wordCount / minutes : 0;

  let fillerCount = 0;
  let midclausePauses = 0;
  let longestPauseMs = 0;

  for (let i = 0; i < words.length; i++) {
    if (isFiller(words[i].text)) fillerCount++;

    if (i > 0) {
      const gapMs = (words[i].start - words[i - 1].end) * 1000;
      if (gapMs > longestPauseMs) longestPauseMs = gapMs;

      if (gapMs > SEARCHING_PAUSE_MS) {
        const endedClause = CLAUSE_END.test(words[i - 1].text.trim());
        if (!endedClause) midclausePauses++;
      }
    }
  }

  const fullText = words.map((w) => w.text).join(' ');
  const hedgeCount = countHedges(fullText);

  return {
    wordCount,
    durationMs,
    wpm: Math.round(wpm * 10) / 10,
    fillerCount,
    fillerRate: wordCount > 0 ? Math.round((fillerCount / wordCount) * 1000) / 10 : 0,
    hedgeCount,
    hedgeRate: wordCount > 0 ? Math.round((hedgeCount / wordCount) * 1000) / 10 : 0,
    midclausePauses,
    longestPauseMs: Math.round(longestPauseMs),
  };
}
