import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, openDb } from './db.ts';
import { applySchedule } from './schedule.ts';
import { selectDrill } from './select/drill.ts';
import * as store from './store.ts';

function unit(...values: number[]): Float32Array {
  const magnitude = Math.sqrt(values.reduce((sum, v) => sum + v * v, 0));
  return Float32Array.from(values.map((v) => v / magnitude));
}

const DAY = 86_400_000;
const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();

beforeEach(() => { openDb(':memory:'); });
afterEach(() => { closeDb(); });

/** Creates `count` passages on one source, oldest first. */
function seedPassages(count: number, ageDays = 100): string[] {
  const { source } = store.upsertSource({
    origin: 'obsidian',
    externalId: 'note.md',
    title: 'A note',
    contentHash: `hash-${count}-${ageDays}`,
    createdAt: iso(ageDays),
  });

  store.replacePassages(
    source.id,
    Array.from({ length: count }, (_, i) => ({
      text: `Passage number ${i} with enough words to be a real one.`,
      headingPath: `A note > Section ${i}`,
      embedding: unit(1, i),
    })),
    iso(ageDays),
  );

  return store.searchPassages(unit(1, 0), { limit: count }).map((h) => h.passage.id);
}

describe('triage', () => {
  it('surfaces undecided passages and keeps offering the same ones', () => {
    seedPassages(3);

    const first = store.surfaceTriageCandidates(2);
    expect(first).toHaveLength(2);

    const second = store.surfaceTriageCandidates(2);
    expect(second.map((c) => c.passage.id)).toEqual(first.map((c) => c.passage.id));
  });

  it('never offers a skipped passage again', () => {
    const ids = seedPassages(2);
    store.surfaceTriageCandidates(2);
    store.decideTriage(ids[0], 'skip');

    const remaining = store.surfaceTriageCandidates(5);
    expect(remaining.map((c) => c.passage.id)).not.toContain(ids[0]);
  });

  it('offers the oldest material first', () => {
    const { source: old } = store.upsertSource({
      origin: 'obsidian', externalId: 'old.md', title: 'Old', contentHash: 'h1', createdAt: iso(400),
    });
    store.replacePassages(old.id, [
      { text: 'The older idea, written a long time ago.', headingPath: null, embedding: unit(1, 0) },
    ], iso(400));

    const { source: recent } = store.upsertSource({
      origin: 'obsidian', externalId: 'new.md', title: 'New', contentHash: 'h2', createdAt: iso(1),
    });
    store.replacePassages(recent.id, [
      { text: 'The thing I wrote yesterday and still remember.', headingPath: null, embedding: unit(0, 1) },
    ], iso(1));

    expect(store.surfaceTriageCandidates(1)[0].source.title).toBe('Old');
  });
});

describe('promote', () => {
  it('creates an item due immediately and marks the passage promoted', () => {
    const [passageId] = seedPassages(1);
    const item = store.promote({ passageId, cue: 'a cue', keyPoints: ['one', 'two'] });

    expect(item.state).toBe(0);
    expect(new Date(item.due).getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    expect(store.getKeyPoints(item.id)).toEqual(['one', 'two']);
    expect(store.surfaceTriageCandidates(5).map((c) => c.passage.id)).not.toContain(passageId);
  });

  it('is idempotent — a double promote returns the same item', () => {
    const [passageId] = seedPassages(1);
    const a = store.promote({ passageId, cue: 'a', keyPoints: [] });
    const b = store.promote({ passageId, cue: 'b', keyPoints: [] });

    expect(b.id).toBe(a.id);
    expect(store.dueItems()).toHaveLength(1);
  });

  it('survives a passage with no key points (the no-API-key path)', () => {
    const [passageId] = seedPassages(1);
    const item = store.promote({ passageId, cue: 'A note > Section 0', keyPoints: [] });
    expect(store.getKeyPoints(item.id)).toEqual([]);
  });
});

describe('dueItems', () => {
  it('excludes items scheduled into the future', () => {
    const [passageId] = seedPassages(1);
    const item = store.promote({ passageId, cue: 'a', keyPoints: [] });
    expect(store.dueItems()).toHaveLength(1);

    store.applyScheduleToItem(item.id, applySchedule({ ...item }, 3));
    expect(store.dueItems()).toHaveLength(0);
  });

  it('excludes archived items', () => {
    const [passageId] = seedPassages(1);
    const item = store.promote({ passageId, cue: 'a', keyPoints: [] });
    store.archiveItem(item.id);
    expect(store.dueItems()).toHaveLength(0);
  });

  it('returns the most overdue first', () => {
    const ids = seedPassages(2);
    const a = store.promote({ passageId: ids[0], cue: 'a', keyPoints: [] });
    store.promote({ passageId: ids[1], cue: 'b', keyPoints: [] });

    // Push one further into the past than the other.
    store.applyScheduleToItem(a.id, { ...a, due: iso(30) });
    expect(store.dueItems()[0].item.id).toBe(a.id);
  });
});

describe('selectDrill — the overload valve', () => {
  it('caps the session at what fits the minute budget', () => {
    const ids = seedPassages(20);
    for (const passageId of ids) store.promote({ passageId, cue: 'a', keyPoints: [] });

    // No review history yet → the 60s/item fallback → 10 minutes ≈ 10 items.
    const { items } = selectDrill(10);
    expect(items).toHaveLength(10);
  });

  it('gives a smaller budget proportionally fewer items', () => {
    const ids = seedPassages(20);
    for (const passageId of ids) store.promote({ passageId, cue: 'a', keyPoints: [] });

    expect(selectDrill(3).items).toHaveLength(3);
  });

  it('never exceeds the hard ceiling even on a huge budget', () => {
    const ids = seedPassages(40);
    for (const passageId of ids) store.promote({ passageId, cue: 'a', keyPoints: [] });

    expect(selectDrill(60).items.length).toBeLessThanOrEqual(18);
  });

  it('always offers at least one item when something is due', () => {
    const [passageId] = seedPassages(1);
    store.promote({ passageId, cue: 'a', keyPoints: [] });
    expect(selectDrill(1).items).toHaveLength(1);
  });

  it('returns nothing rather than erroring when nothing is due', () => {
    expect(selectDrill(10).items).toEqual([]);
  });
});

describe('reviews ledger', () => {
  it('records a review and keeps it append-only', () => {
    const [passageId] = seedPassages(1);
    const item = store.promote({ passageId, cue: 'a', keyPoints: ['x', 'y'] });
    const session = store.startSession(10);

    store.recordReview({
      itemId: item.id,
      sessionId: session.id,
      ladderDepth: 1,
      selfGrade: 3,
      aiCoverage: 0.5,
      keyPointsTotal: 2,
      keyPointsHit: 1,
      durationMs: 45_000,
    });
    store.recordReview({
      itemId: item.id,
      sessionId: session.id,
      ladderDepth: 3,
      selfGrade: 4,
      durationMs: 20_000,
    });

    const reviews = store.reviewsForSession(session.id);
    expect(reviews).toHaveLength(2);
    // Both attempts survive — the second does not overwrite the first.
    expect(reviews.map((r) => r.selfGrade)).toEqual([3, 4]);
    expect(reviews[0].aiCoverage).toBe(0.5);
  });

  it('stores the self grade and the AI coverage separately', () => {
    const [passageId] = seedPassages(1);
    const item = store.promote({ passageId, cue: 'a', keyPoints: ['x', 'y', 'z', 'w'] });
    const session = store.startSession(10);

    // Rated well, covered badly — the calibration gap this app exists to catch.
    const review = store.recordReview({
      itemId: item.id,
      sessionId: session.id,
      ladderDepth: 1,
      selfGrade: 4,
      aiCoverage: 0.25,
      keyPointsTotal: 4,
      keyPointsHit: 1,
    });

    expect(review.selfGrade).toBe(4);
    expect(review.keyPointsHit).toBe(1);
    expect(review.keyPointsTotal).toBe(4);
  });
});

describe('medianSecondsPerItem', () => {
  it('falls back to a minute until there is real history', () => {
    expect(store.medianSecondsPerItem()).toBe(60);
  });

  it('uses the median of recent first-beat durations once there is enough', () => {
    const ids = seedPassages(6);
    const session = store.startSession(10);

    ids.forEach((passageId, i) => {
      const item = store.promote({ passageId, cue: 'a', keyPoints: [] });
      store.recordReview({
        itemId: item.id,
        sessionId: session.id,
        ladderDepth: 1,
        selfGrade: 3,
        durationMs: (i + 1) * 10_000, // 10s … 60s
      });
    });

    expect(store.medianSecondsPerItem()).toBe(35);
  });

  it('ignores later ladder beats, which are not a whole item', () => {
    const ids = seedPassages(5);
    const session = store.startSession(10);

    ids.forEach((passageId) => {
      const item = store.promote({ passageId, cue: 'a', keyPoints: [] });
      store.recordReview({
        itemId: item.id, sessionId: session.id, ladderDepth: 1, selfGrade: 3, durationMs: 40_000,
      });
      store.recordReview({
        itemId: item.id, sessionId: session.id, ladderDepth: 3, selfGrade: 3, durationMs: 1_000,
      });
    });

    expect(store.medianSecondsPerItem()).toBe(40);
  });
});

describe('sessions', () => {
  it('records and closes a session', () => {
    const session = store.startSession(10);
    expect(session.endedAt).toBeNull();

    const ended = store.endSession(session.id, 'a short read');
    expect(ended?.endedAt).not.toBeNull();
    expect(ended?.summary).toBe('a short read');
  });

});
