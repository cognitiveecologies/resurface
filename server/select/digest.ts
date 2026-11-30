import { fallbackTheme, FALLBACK_TITLE, synthesizeTheme, type ThemeContext } from '../ai/theme.ts';
import { hasAi } from '../ai/runtime.ts';
import { centroid, cosine } from '../ingest/embed.ts';
import { modeOrder, pickIndex, writingKind, type AnchorKind } from './anchors.ts';
import * as store from '../store.ts';
import type { WritingThread } from '../store.ts';
import type { DigestDetail, SearchHit } from '../../shared/types.ts';

/**
 * Assembles today's theme, or decides there isn't a real one.
 *
 * With Mind Garden, each day is anchored on a chance highlight, a brain dump or
 * an essay (about a third each; see `anchors.ts`). Their own writing is never shown
 * back, only used to find and frame related reading from any period, which is
 * ranked toward what is new relative to it. The only floor is the 30-day
 * cooldown. Without Mind Garden, two floors keep this honest: material
 * has to be genuinely old (21 days) to count as "resurfaced". Either way a
 * "digest" that repeats itself every morning isn't resurfacing anything.
 */

/** Legacy path only: below this age, a passage is still "recent", not forgotten. */
const AGE_FLOOR_DAYS = 21;
/** Legacy path only: how far back the seed looks for "what the reader's been thinking about". */
const SEED_WINDOW_DAYS = 7;
/** How long a shown passage stays off the table. */
const COOLDOWN_DAYS = 30;
/** Candidates handed to the model — enough to find a real thread, not a wall of text. */
const CANDIDATE_COUNT = 12;
/** Below this, nothing here rhymes closely enough to be worth calling a theme. */
const MIN_SCORE = 0.4;
/** Fewer than this and there's no real thread — a padded theme is worse than none. */
const MIN_THEME_SIZE = 3;

/** Anchors tried within a kind before moving on to the next kind. */
const ANCHOR_ATTEMPTS = 4;
/** Highlights nearer than this to their own writing count as ground they have already covered. */
const NOVELTY_FLOOR = 0.7;
/** How hard a highlight is marked down per unit of cosine past the floor. */
const NOVELTY_WEIGHT = 1.5;

/** At most this many candidates from any one book, so a theme spans their reading. */
const MAX_PER_WORK = 2;

/** How much of the anchoring brain dump the model is shown. */
const THREAD_EXCERPT_CHARS = 1800;

/** How many days back the archive looks for themes worth a second look. */
const HISTORY_LOOKBACK_DAYS = 14;

/**
 * Backfills and returns past themes, newest first — the archive the reader opts
 * into when they want to revisit a digest they didn't get to, never
 * something pushed at them. Each date is assembled sequentially, not in
 * parallel: `assembleTodayDigest` excludes passages already used by *other*
 * digests within the cooldown window, so an earlier call in this same loop
 * has to land before the next one reads that exclusion set, or the same
 * passage could get offered twice in one backfill.
 */
export async function assemblePastDigests(days: number = HISTORY_LOOKBACK_DAYS): Promise<DigestDetail[]> {
  const results: DigestDetail[] = [];
  for (let i = 1; i <= days; i++) {
    const digest = await assemblePastDigest(i);
    if (digest) results.push(digest);
  }
  return results;
}

/**
 * One past day, `daysAgo` back. The archive page walks these one at a time
 * (oldest-cooldown ordering still holds because the caller awaits each) so a
 * first backfill — one model call per day — shows themes as they land instead
 * of holding the whole page on a spinner.
 */
export async function assemblePastDigest(daysAgo: number): Promise<DigestDetail | null> {
  const date = new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
  return assembleTodayDigest(date);
}


export async function assembleTodayDigest(date: string = todayIso()): Promise<DigestDetail | null> {
  const existing = store.getDigestByDate(date);
  if (existing) {
    // A digest saved without a written theme is the fallback: the model was
    // unavailable (rate-limited, logged out) when the day was first built.
    // Left alone it would stay a bare list of quotes all day, so once the model
    // is reachable again, rebuild it. If that fails too, it is saved as a
    // fallback again and tried on the next visit.
    if (!isFallbackDigest(existing) || !hasAi()) return existing;
    store.deleteDigestByDate(date);
  }

  // Once Mind Garden has been ingested, only its `idea` quotes may be shown —
  // never the older Obsidian/Readwise passages, and never their own writing.
  const curatedOnly = store.hasCuratedPassages();
  const cooldown = store.recentlySurfacedPassageIds(COOLDOWN_DAYS);
  const found = curatedOnly ? findAnchored(date, cooldown) : findByRecency(cooldown);
  if (!found) return null;

  const theme =
    (await synthesizeTheme(found.candidates, found.context)) ?? fallbackTheme(found.candidates);

  return store.createDigest({
    date,
    themeTitle: theme.title,
    themeNote: theme.note,
    entries: theme.members.map((m) => ({ passageId: m.passage.passage.id, reason: m.reason })),
    anchorKind: found.anchor?.kind ?? null,
    anchorRef: found.anchor?.ref ?? null,
  });
}

function isFallbackDigest(d: DigestDetail): boolean {
  return d.digest.themeNote === null && d.digest.themeTitle === FALLBACK_TITLE;
}

interface Found {
  candidates: SearchHit[];
  context?: ThemeContext;
  anchor?: { kind: AnchorKind; ref: string };
}

/** Keeps the best `max` hits from each work, preserving rank order. */
export function capPerWork(hits: SearchHit[], max: number): SearchHit[] {
  const seen = new Map<string, number>();
  return hits.filter((hit) => {
    const key = `${hit.source.title}\u0000${hit.source.author ?? ''}`;
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return n < max;
  });
}

/**
 * Ranks hits by how well they fit the anchor *and* how new they are. A highlight
 * very close to something the reader has already written is a theme they have already
 * identified, so it is marked down by how far it sits past `NOVELTY_FLOOR`
 * (measured against their real writing: the median highlight is 0.66 from its
 * nearest piece of their writing, the 90th percentile 0.74). It is demoted, never
 * banned — a close match can still make the list if nothing else is as good.
 */
export function rankForNovelty(
  hits: SearchHit[],
  vectors: Map<string, Float32Array>,
  writing: Float32Array[],
): SearchHit[] {
  if (writing.length === 0) return hits;
  const adjusted = hits.map((hit) => {
    const v = vectors.get(hit.passage.id);
    const nearest = v ? Math.max(...writing.map((w) => cosine(v, w))) : 0;
    return { hit, score: hit.score - NOVELTY_WEIGHT * Math.max(0, nearest - NOVELTY_FLOOR) };
  });
  return adjusted.sort((x, y) => y.score - x.score).map((x) => x.hit);
}

/**
 * Today's anchor is one of three kinds, about a third of days each (see
 * `anchors.ts`): a chance highlight, a passage of a brain dump, or a passage of
 * an essay. Whatever the kind, the reading that comes back can be from any time,
 * there is no recency window, and it is re-ranked toward what is new relative to
 * their own writing. If an anchor finds too little, another is tried.
 */
function findAnchored(date: string, cooldown: Set<string>): Found | null {
  const threads = store.ownWritingThreads();
  const essays = threads.filter((t) => writingKind(t) === 'essay');
  const dumps = threads.filter((t) => writingKind(t) === 'braindump');
  const available = new Set<AnchorKind>(['random']);
  if (dumps.length > 0) available.add('braindump');
  if (essays.length > 0) available.add('essay');

  const recent = new Set(store.recentAnchors().map((a) => a.ref));
  const writing = store.writingEmbeddings();
  const names = {
    essays: essays.map((t) => t.title),
    braindumps: dumps.map((t) => t.title),
    recentThemes: store.recentThemeTitles(),
  };

  for (const kind of modeOrder(date, available)) {
    for (let attempt = 0; attempt < ANCHOR_ATTEMPTS; attempt++) {
      const anchor = pickAnchor(kind, date, attempt, { essays, dumps, cooldown, recent });
      if (!anchor) break;

      const hits = store.searchPassages(anchor.seed, {
        // Wide net: novelty re-ranking and the per-work cap both discard some.
        limit: CANDIDATE_COUNT * 5,
        exclude: cooldown,
        minScore: MIN_SCORE,
        curatedOnly: true,
      });
      const ranked = rankForNovelty(hits, store.getEmbeddingMap(hits.map((h) => h.passage.id)), writing);
      const candidates = capPerWork(ranked, MAX_PER_WORK).slice(0, CANDIDATE_COUNT);
      if (candidates.length < MIN_THEME_SIZE) {
        recent.add(anchor.ref); // so the next attempt picks something else
        continue;
      }

      return {
        candidates,
        anchor: { kind, ref: anchor.ref },
        context: { mode: kind, thread: anchor.thread, ...names },
      };
    }
  }
  return null;
}

interface PickedAnchor {
  ref: string;
  seed: Float32Array;
  thread?: { title: string; excerpt: string };
}

function pickAnchor(
  kind: AnchorKind,
  date: string,
  attempt: number,
  pool: { essays: WritingThread[]; dumps: WritingThread[]; cooldown: Set<string>; recent: Set<string> },
): PickedAnchor | null {
  const key = `${date}|${kind}|${attempt}`;

  if (kind === 'random') {
    const ids = store.eligibleQuoteIds(pool.cooldown);
    if (ids.length === 0) return null;
    const id = ids[pickIndex(ids, key, (x) => x, pool.recent)];
    const seed = store.getEmbeddingMap([id]).get(id);
    return seed ? { ref: id, seed } : null;
  }

  const threads = kind === 'essay' ? pool.essays : pool.dumps;
  if (threads.length === 0) return null;
  // A long essay's centroid is mush, so the seed is a short stretch of it: one
  // passage and the next. Different days land on different stretches.
  const options = threads.flatMap((t) => t.passageIds.map((_, start) => ({ t, start })));
  const pick = options[pickIndex(options, key, (o) => `${o.t.sourceId}#${o.start}`, pool.recent)];
  const ids = pick.t.passageIds.slice(pick.start, pick.start + 2);
  const seed = centroid(store.getEmbeddings(ids));
  if (!seed) return null;
  return {
    ref: `${pick.t.sourceId}#${pick.start}`,
    seed,
    thread: { title: pick.t.title, excerpt: pick.t.texts.slice(pick.start, pick.start + 2).join('\n\n').slice(0, THREAD_EXCERPT_CHARS) },
  };
}

/**
 * Without Mind Garden there is no writing to anchor on, so the seed is
 * what was ingested lately and the material must be genuinely old — the
 * original behaviour, kept for an install that hasn't got a Mind Garden.
 */
function findByRecency(cooldown: Set<string>): Found | null {
  const seedIds = store.recentSeedPassageIds(SEED_WINDOW_DAYS);
  const seed = centroid(store.getEmbeddings(seedIds));
  if (!seed) return null;

  const candidates = store.searchPassages(seed, {
    limit: CANDIDATE_COUNT,
    createdBefore: new Date(Date.now() - AGE_FLOOR_DAYS * 86_400_000).toISOString(),
    exclude: new Set([...seedIds, ...cooldown]),
    minScore: MIN_SCORE,
  });
  return candidates.length < MIN_THEME_SIZE ? null : { candidates };
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}
