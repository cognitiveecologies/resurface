import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, openDb } from './db.ts';
import * as store from './store.ts';

/**
 * Synthetic unit vectors rather than the real encoder: these tests are about
 * ranking and storage, and loading a 130MB model to assert that sorting works
 * would make the suite slow and non-deterministic for no extra coverage.
 */
function unit(...values: number[]): Float32Array {
  const magnitude = Math.sqrt(values.reduce((sum, v) => sum + v * v, 0));
  return Float32Array.from(values.map((v) => v / magnitude));
}

const DAY = 86_400_000;
const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();

beforeEach(() => { openDb(':memory:'); });
afterEach(() => { closeDb(); });

function addSource(externalId: string, contentHash: string, createdAt = iso(100)) {
  return store.upsertSource({
    origin: 'obsidian',
    externalId,
    title: externalId,
    contentHash,
    createdAt,
  });
}

describe('upsertSource', () => {
  it('reports a new source as changed', () => {
    const { changed } = addSource('a.md', 'hash-1');
    expect(changed).toBe(true);
  });

  it('reports an unchanged hash as unchanged, and does not duplicate the row', () => {
    const first = addSource('a.md', 'hash-1');
    const second = addSource('a.md', 'hash-1');

    expect(second.changed).toBe(false);
    expect(second.source.id).toBe(first.source.id);
    expect(store.listSources()).toHaveLength(1);
  });

  it('reports a changed hash as changed while keeping the same row', () => {
    const first = addSource('a.md', 'hash-1');
    const second = addSource('a.md', 'hash-2');

    expect(second.changed).toBe(true);
    expect(second.source.id).toBe(first.source.id);
    expect(store.listSources()).toHaveLength(1);
  });

  it('keeps sources with the same path but different origins apart', () => {
    addSource('a.md', 'hash-1');
    store.upsertSource({
      origin: 'readwise',
      externalId: 'a.md',
      title: 'a',
      contentHash: 'hash-1',
      createdAt: iso(1),
    });
    expect(store.listSources()).toHaveLength(2);
  });
});

describe('replacePassages', () => {
  it('replaces wholesale rather than appending', () => {
    const { source } = addSource('a.md', 'hash-1');

    store.replacePassages(source.id, [
      { text: 'one', headingPath: 'a', embedding: unit(1, 0) },
      { text: 'two', headingPath: 'a', embedding: unit(0, 1) },
    ], iso(100));
    expect(store.countPassages()).toBe(2);

    store.replacePassages(source.id, [
      { text: 'only', headingPath: 'a', embedding: unit(1, 1) },
    ], iso(100));
    expect(store.countPassages()).toBe(1);
  });

  it('cascades passages away when the source is deleted', () => {
    const { source } = addSource('a.md', 'hash-1');
    store.replacePassages(source.id, [
      { text: 'one', headingPath: null, embedding: unit(1, 0) },
    ], iso(100));

    getDb().prepare('DELETE FROM sources WHERE id = ?').run(source.id);

    expect(store.countPassages()).toBe(0);
  });
});

describe('searchPassages', () => {
  beforeEach(() => {
    const { source } = addSource('a.md', 'hash-1');
    store.replacePassages(source.id, [
      { text: 'due east', headingPath: null, embedding: unit(1, 0) },
      { text: 'north east', headingPath: null, embedding: unit(1, 1) },
      { text: 'due north', headingPath: null, embedding: unit(0, 1) },
    ], iso(100));
  });

  it('ranks by cosine similarity, closest first', () => {
    const hits = store.searchPassages(unit(1, 0));
    expect(hits.map((h) => h.passage.text)).toEqual(['due east', 'north east', 'due north']);
    expect(hits[0].score).toBeCloseTo(1, 5);
  });

  it('respects the limit', () => {
    expect(store.searchPassages(unit(1, 0), { limit: 2 })).toHaveLength(2);
  });

  it('drops hits below minScore instead of padding with noise', () => {
    const hits = store.searchPassages(unit(1, 0), { minScore: 0.9 });
    expect(hits.map((h) => h.passage.text)).toEqual(['due east']);
  });

  it('honours the exclude set', () => {
    const all = store.searchPassages(unit(1, 0));
    const hits = store.searchPassages(unit(1, 0), { exclude: new Set([all[0].passage.id]) });
    expect(hits.map((h) => h.passage.text)).toEqual(['north east', 'due north']);
  });

  it('hydrates the owning source onto every hit', () => {
    const [hit] = store.searchPassages(unit(1, 0), { limit: 1 });
    expect(hit.source.externalId).toBe('a.md');
    expect(hit.source.origin).toBe('obsidian');
  });
});

describe('searchPassages age floor', () => {
  it('excludes anything created after createdBefore', () => {
    const { source: old } = addSource('old.md', 'h1', iso(90));
    store.replacePassages(old.id, [
      { text: 'old thought', headingPath: null, embedding: unit(1, 0) },
    ], iso(90));

    const { source: fresh } = addSource('new.md', 'h2', iso(2));
    store.replacePassages(fresh.id, [
      { text: 'todays thought', headingPath: null, embedding: unit(1, 0) },
    ], iso(2));

    const hits = store.searchPassages(unit(1, 0), { createdBefore: iso(21) });
    expect(hits.map((h) => h.passage.text)).toEqual(['old thought']);
  });
});

describe('getEmbeddings', () => {
  it('round-trips a vector through the BLOB encoding intact', () => {
    const { source } = addSource('a.md', 'hash-1');
    const original = unit(0.3, -0.7, 0.2, 0.6);
    store.replacePassages(source.id, [
      { text: 'one', headingPath: null, embedding: original },
    ], iso(100));

    const [id] = store.searchPassages(original, { limit: 1 }).map((h) => h.passage.id);
    const [restored] = store.getEmbeddings([id]);

    expect(Array.from(restored)).toEqual(Array.from(original));
  });

  it('returns nothing for an empty id list without hitting the database', () => {
    expect(store.getEmbeddings([])).toEqual([]);
  });
});
