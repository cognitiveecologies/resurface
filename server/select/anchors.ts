import type { WritingThread } from '../store.ts';

/**
 * How each day's theme is anchored. The digest is meant to surface *new*
 * threads in what the reader has read, so the anchor varies on purpose:
 *
 *  - `random`    — a chance highlight. Nothing of theirs steers it; this is the
 *                  discovery day.
 *  - `braindump` — a passage of their loose, exploratory writing.
 *  - `essay`     — a passage of a developed piece. Essays are their settled
 *                  positions, so they take primacy when the model is told what
 *                  they are working out.
 *
 * Roughly a third each, decided by a hash of the date rather than a random
 * number, so a day's anchor is reproducible and a past digest backfills the
 * same way every time. None of their own writing is ever shown back.
 */

export type AnchorKind = 'random' | 'braindump' | 'essay';

const KINDS: AnchorKind[] = ['random', 'braindump', 'essay'];

/** 32-bit FNV-1a. Stable across runs, which `Math.random` is not. */
export function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Below this, a piece is a dump, not a developed essay. */
const BRAIN_DUMP_MAX_CHARS = 1500;

/**
 * Mind Garden files both as "mine", so they are told apart here: a short piece,
 * or one that calls itself a brain dump, is a brain dump; anything developed is
 * an essay. (Their mini-essays run 1.9k–17k characters.)
 */
export function writingKind(thread: Pick<WritingThread, 'title' | 'texts'>): 'braindump' | 'essay' {
  const body = thread.texts.join('\n\n');
  if (/brain\s?-?dump/i.test(thread.title) || /^\s*(just )?(a )?(little )?brain\s?-?dump/i.test(body)) return 'braindump';
  return body.length < BRAIN_DUMP_MAX_CHARS ? 'braindump' : 'essay';
}

/**
 * The kinds to try today, best first: the date's hashed pick, then the others
 * in rotation. A kind with nothing behind it (no brain dumps, say) is skipped,
 * so its share goes to the others rather than to nothing.
 */
export function modeOrder(date: string, available: Set<AnchorKind>): AnchorKind[] {
  const start = hash32(`kind|${date}`) % KINDS.length;
  return [0, 1, 2].map((i) => KINDS[(start + i) % KINDS.length]).filter((k) => available.has(k));
}

/** Picks an index by hash, preferring items not in `recent`; falls back to any. */
export function pickIndex<T>(items: T[], key: string, ref: (item: T) => string, recent: Set<string>): number {
  const fresh = items.map((_, i) => i).filter((i) => !recent.has(ref(items[i])));
  const pool = fresh.length > 0 ? fresh : items.map((_, i) => i);
  return pool[hash32(key) % pool.length];
}
