import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, openDb } from './db.ts';
import * as store from './store.ts';

function unit(...values: number[]): Float32Array {
  const magnitude = Math.sqrt(values.reduce((sum, v) => sum + v * v, 0));
  return Float32Array.from(values.map((v) => v / magnitude));
}

const DAY = 86_400_000;
const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();

beforeEach(() => { openDb(':memory:'); });
afterEach(() => { closeDb(); });

function addPassage(externalId: string, text: string, ageDays: number, embedding: Float32Array) {
  const { source } = store.upsertSource({
    origin: 'obsidian', externalId, title: externalId, contentHash: `h-${externalId}`, createdAt: iso(ageDays),
  });
  store.replacePassages(source.id, [{ text, headingPath: null, embedding }], iso(ageDays));
  return store.searchPassages(embedding, { limit: 1 })[0].passage.id;
}

describe('recentSeedPassageIds', () => {
  it('includes only passages within the window', () => {
    addPassage('recent.md', 'written this week', 2, unit(1, 0));
    addPassage('old.md', 'written ages ago', 60, unit(0, 1));

    const ids = store.recentSeedPassageIds(7);
    expect(ids).toHaveLength(1);
  });

  it('returns nothing when everything is old', () => {
    addPassage('old.md', 'ancient', 200, unit(1, 0));
    expect(store.recentSeedPassageIds(7)).toEqual([]);
  });
});

describe('recentlySurfacedPassageIds', () => {
  it('excludes a passage shown in a digest within the cooldown', () => {
    const id = addPassage('a.md', 'shown before', 50, unit(1, 0));
    store.createDigest({
      date: new Date(Date.now() - 5 * DAY).toISOString().slice(0, 10),
      themeTitle: 'Theme',
      themeNote: null,
      entries: [{ passageId: id, reason: null }],
    });

    expect(store.recentlySurfacedPassageIds(30).has(id)).toBe(true);
  });

  it('does not exclude a passage shown before the cooldown window', () => {
    const id = addPassage('a.md', 'shown long ago', 90, unit(1, 0));
    store.createDigest({
      date: new Date(Date.now() - 80 * DAY).toISOString().slice(0, 10),
      themeTitle: 'Theme',
      themeNote: null,
      entries: [{ passageId: id, reason: null }],
    });

    expect(store.recentlySurfacedPassageIds(30).has(id)).toBe(false);
  });
});

describe('createDigest', () => {
  it('is idempotent per date — a second call returns the first, unchanged', () => {
    const idA = addPassage('a.md', 'first candidate', 50, unit(1, 0));
    const idB = addPassage('b.md', 'second candidate', 50, unit(0, 1));
    const date = new Date().toISOString().slice(0, 10);

    const first = store.createDigest({
      date, themeTitle: 'Original theme', themeNote: 'a note',
      entries: [{ passageId: idA, reason: 'why' }],
    });
    const second = store.createDigest({
      date, themeTitle: 'A different theme entirely', themeNote: 'different note',
      entries: [{ passageId: idB, reason: 'other' }],
    });

    expect(second.digest.id).toBe(first.digest.id);
    expect(second.digest.themeTitle).toBe('Original theme');
    expect(second.entries.map((e) => e.passage.id)).toEqual([idA]);
  });

  it('hydrates entries with their reason and source, in order', () => {
    const idA = addPassage('a.md', 'candidate one', 50, unit(1, 0));
    const idB = addPassage('b.md', 'candidate two', 50, unit(0, 1));

    const digest = store.createDigest({
      date: new Date().toISOString().slice(0, 10),
      themeTitle: 'Theme', themeNote: null,
      entries: [
        { passageId: idB, reason: 'second reason' },
        { passageId: idA, reason: 'first reason' },
      ],
    });

    expect(digest.entries.map((e) => e.passage.id)).toEqual([idB, idA]);
    expect(digest.entries[0].reason).toBe('second reason');
    expect(digest.entries[0].source.externalId).toBe('b.md');
  });

  it('returns null from getDigestByDate for a date with no digest', () => {
    expect(store.getDigestByDate('2020-01-01')).toBeNull();
  });
});
