import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, openDb } from './db.ts';
import * as store from './store.ts';

function unit(...values: number[]): Float32Array {
  const magnitude = Math.sqrt(values.reduce((sum, v) => sum + v * v, 0));
  return Float32Array.from(values.map((v) => v / magnitude));
}

const when = new Date(Date.now() - 100 * 86_400_000).toISOString();

beforeEach(() => { openDb(':memory:'); });
afterEach(() => { closeDb(); });

function seed() {
  const { source } = store.upsertSource({
    origin: 'obsidian',
    externalId: 'note.md',
    title: 'A note',
    contentHash: 'v1',
    createdAt: when,
  });
  store.replacePassages(
    source.id,
    [
      { text: 'First idea 🧠 **bold**', headingPath: 'A note', embedding: unit(1, 0, 0) },
      { text: 'Second idea', headingPath: 'A note', embedding: unit(0, 1, 0) },
    ],
    when,
  );
  const ids = store.searchPassages(unit(1, 0, 0), { limit: 2 }).map((h) => h.passage.id);
  return { source, first: ids[0], second: ids[1] };
}

const itemCount = () =>
  (getDb().prepare('SELECT COUNT(*) AS n FROM items WHERE archived_at IS NULL').get() as { n: number }).n;

describe('replacePassages carry-over', () => {
  it('keeps a promoted item (and its reps) when the passage is only reformatted', () => {
    const { source, first } = seed();
    // As in the app: surfaced in triage first, then promoted.
    store.surfaceTriageCandidates(2);
    const item = store.promote({ passageId: first, cue: 'First idea', keyPoints: ['a'] });
    getDb().prepare('UPDATE items SET reps = 4 WHERE id = ?').run(item.id);

    // Same meaning, cleaned text: a near-identical embedding.
    store.replacePassages(
      source.id,
      [
        { text: 'First idea', headingPath: 'A note', embedding: unit(1, 0.05, 0) },
        { text: 'Second idea', headingPath: 'A note', embedding: unit(0, 1, 0) },
      ],
      when,
    );

    const kept = store.getItem(item.id);
    expect(kept).not.toBeNull();
    expect(kept!.item.reps).toBe(4);
    expect(kept!.passage.text).toBe('First idea');

    const decision = getDb()
      .prepare('SELECT decision FROM triage_queue WHERE passage_id = ?')
      .get(kept!.passage.id) as { decision: string } | undefined;
    expect(decision?.decision).toBe('promote');
  });

  it('lets the item go when the passage genuinely changed', () => {
    const { source, first } = seed();
    store.promote({ passageId: first, cue: 'First idea', keyPoints: [] });
    expect(itemCount()).toBe(1);

    store.replacePassages(
      source.id,
      [{ text: 'Something else entirely', headingPath: 'A note', embedding: unit(0, 0, 1) }],
      when,
    );

    expect(itemCount()).toBe(0);
  });

  it('carries digest history across a reformat', () => {
    const { source, first } = seed();
    store.createDigest({
      date: '2026-01-01',
      themeTitle: 't',
      themeNote: null,
      entries: [{ passageId: first, reason: 'because' }],
    });

    store.replacePassages(
      source.id,
      [{ text: 'First idea', headingPath: 'A note', embedding: unit(1, 0.02, 0) }],
      when,
    );

    const digest = store.getDigestByDate('2026-01-01');
    expect(digest?.entries).toHaveLength(1);
  });

  it('still works on a first write and when nothing changes shape', () => {
    const { source } = seed();
    expect(store.countPassages()).toBe(2);
    store.replacePassages(source.id, [], when);
    expect(store.countPassages()).toBe(0);
  });
});

describe('Connections removal', () => {
  it('leaves no connections_pushed table behind after migrating', () => {
    const row = getDb().prepare("SELECT name FROM sqlite_master WHERE name = 'connections_pushed'").get();
    expect(row).toBeUndefined();
  });
});

