import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, openDb } from '../db.ts';
import * as store from '../store.ts';
import { buildThemePrompt } from '../ai/theme.ts';
import { assembleTodayDigest, capPerWork, rankForNovelty } from '../select/digest.ts';
import { ingestMindGarden, isExcludedWork, isWorthResurfacing } from './mindgarden.ts';

/**
 * Builds a throwaway file with just the columns of Mind Garden's schema that the
 * ingest reads, so the real query runs against a real SQLite file.
 */
let dir: string;
let mgPath: string;

const LONG = 'An idea worth keeping because of what it actually says about attention and memory over time, in full.';

function makeMindGarden(): DatabaseSync {
  const db = new DatabaseSync(mgPath);
  db.exec(`
    CREATE TABLE work (id TEXT PRIMARY KEY, title TEXT, author TEXT, genre TEXT);
    CREATE TABLE quote (id TEXT PRIMARY KEY, text TEXT, author TEXT, work TEXT, work_id TEXT, role TEXT,
                        note_text TEXT, created_at TEXT, archived_at TEXT);
    CREATE TABLE source (id TEXT PRIMARY KEY, kind TEXT, title TEXT, text_md TEXT, written_on TEXT,
                         created_at TEXT, archived_at TEXT);
    INSERT INTO work VALUES ('w1', 'Slow Harbours', 'Ada Finch', NULL);
    INSERT INTO work VALUES ('w2', 'The Knot Room', 'Ben Arkwright', NULL);
    INSERT INTO work VALUES ('w3', 'Glue and Paper', 'Lena Marsh', NULL);
    INSERT INTO work VALUES ('w4', 'A House by the Weir', 'Tom Okafor', NULL);
  `);
  return db;
}

function addQuote(db: DatabaseSync, id: string, text: string, role = 'idea', archived: string | null = null, note: string | null = null, workId = 'w1') {
  db.prepare(`INSERT INTO quote VALUES (?, ?, 'Finch', 'Slow Harbours', ?, ?, ?, '2026-10-05T00:00:00.000Z', ?)`)
    .run(id, text, workId, role, note, archived);
}

beforeEach(async () => {
  openDb(':memory:');
  process.env.RESURFACE_AI = 'off';
  dir = await mkdtemp(join(tmpdir(), 'resurface-mg-'));
  mgPath = join(dir, 'mind-garden.db');
  process.env.MIND_GARDEN_DB = mgPath;
});

afterEach(async () => {
  closeDb();
  delete process.env.MIND_GARDEN_DB;
  await rm(dir, { recursive: true, force: true });
});

describe('isWorthResurfacing', () => {
  it('rejects fragments and pasted pages', () => {
    expect(isWorthResurfacing('Too short to recall.')).toBe(false);
    expect(isWorthResurfacing(LONG)).toBe(true);
    expect(isWorthResurfacing(`${LONG} `.repeat(40))).toBe(false);
  });
});

describe('isExcludedWork', () => {
  it('keeps out self-help, how-to and productivity genres, and anything on the extra list', () => {
    const w = (genre: string | null, title = 'T', author = 'A') => ({ genre, title, author });
    expect(isExcludedWork(w('self-help'))).toBe(true);
    expect(isExcludedWork(w('self-help / quantum spirituality'))).toBe(true);
    expect(isExcludedWork(w('how-to / academic guide'))).toBe(true);
    expect(isExcludedWork(w('learning / productivity essay'))).toBe(true);
    expect(isExcludedWork(w('philosophy'))).toBe(false);
    expect(isExcludedWork(w(null))).toBe(false);
    expect(isExcludedWork(w('philosophy', 'On Uneven Ground', 'Iris Vale'), ['vale'])).toBe(true);
  });
});

describe('ingestMindGarden', () => {
  it('leaves self-help works out and retires them if already stored', async () => {
    const mg = makeMindGarden();
    mg.exec(`UPDATE work SET genre = 'philosophy' WHERE id = 'w1'; UPDATE work SET genre = 'self-help' WHERE id = 'w2';`);
    addQuote(mg, 'keep', LONG, 'idea', null, null, 'w1');
    addQuote(mg, 'drop', `${LONG} Better yourself.`, 'idea', null, null, 'w2');
    mg.close();

    const result = await ingestMindGarden();
    expect(result.quotesExcluded).toBe(1);
    expect(store.listSources('upload').map((s) => s.externalId)).toEqual(['mindgarden:quote:keep']);
  });

  it('takes idea quotes only, never craft or archived ones', async () => {
    const mg = makeMindGarden();
    addQuote(mg, 'q1', LONG);
    addQuote(mg, 'q2', `${LONG} Craft.`, 'craft');
    addQuote(mg, 'q3', `${LONG} Archived.`, 'idea', '2026-10-06T00:00:00.000Z');
    addQuote(mg, 'q4', 'Too short.');
    mg.close();

    const result = await ingestMindGarden();
    expect(result.passagesWritten).toBe(1);

    const sources = store.listSources('upload');
    expect(sources).toHaveLength(1);
    expect(sources[0].externalId).toBe('mindgarden:quote:q1');
    expect(sources[0].title).toBe('Slow Harbours');
    expect(sources[0].author).toBe('Ada Finch');
  });

  it('keeps their note with the highlight, and is idempotent', async () => {
    const mg = makeMindGarden();
    addQuote(mg, 'q1', LONG, 'idea', null, 'this is the part I keep forgetting');
    mg.close();

    await ingestMindGarden();
    const again = await ingestMindGarden();
    expect(again.sourcesChanged).toBe(0);
    expect(again.skipped).toBe(1);

    const passage = store.passagesForSource(store.listSources('upload')[0].id)[0];
    expect(passage.text).toContain('— this is the part I keep forgetting');
    expect(store.countPassages()).toBe(1);
  });

  it('ingests only "mine" writing, not "found" pastes', async () => {
    const mg = makeMindGarden();
    mg.prepare(`INSERT INTO source VALUES ('s1','mine','My essay', ?, NULL, '2026-10-02T00:00:00.000Z', NULL)`)
      .run(`A paragraph of my own thinking about how a mind keeps hold of an idea once it has stopped using it. `.repeat(4));
    mg.prepare(`INSERT INTO source VALUES ('s2','found','Pasted chat', ?, NULL, '2026-10-02T00:00:00.000Z', NULL)`)
      .run('Certainly! Here is a long explanation that an AI wrote for me. '.repeat(10));
    mg.close();

    await ingestMindGarden();
    const ids = store.listSources('upload').map((s) => s.externalId);
    expect(ids).toEqual(['mindgarden:mine:s1']);
    expect(store.ownWritingThreads()).toHaveLength(1);
  });

  it('retires passages for quotes that are no longer idea quotes', async () => {
    const mg = makeMindGarden();
    addQuote(mg, 'q1', LONG);
    mg.close();
    await ingestMindGarden();
    expect(store.countPassages()).toBe(1);

    const again = new DatabaseSync(mgPath);
    again.prepare(`UPDATE quote SET role = 'craft' WHERE id = 'q1'`).run();
    again.close();

    const result = await ingestMindGarden();
    expect(result.passagesRetired).toBe(1);
    expect(store.countPassages()).toBe(0);
  });

  it('throws a clear error when Mind Garden is missing', async () => {
    process.env.MIND_GARDEN_DB = join(dir, 'nope.db');
    await expect(ingestMindGarden()).rejects.toThrow(/Mind Garden/);
  });
});

describe('the curated feed', () => {
  it('is empty before ingest, so callers fall back to everything', async () => {
    expect(store.hasCuratedPassages()).toBe(false);
    const mg = makeMindGarden();
    addQuote(mg, 'q1', LONG);
    mg.close();
    await ingestMindGarden();
    expect(store.hasCuratedPassages()).toBe(true);
  });

  it('digest is anchored on a brain dump, finds old and new reading alike, and never shows the brain dump', async () => {
    const mg = makeMindGarden();
    mg.prepare(`INSERT INTO source VALUES ('s1','mine','How memory holds ideas', ?, NULL, '2026-10-02T00:00:00.000Z', NULL)`)
      .run(`I keep returning to how attention builds memory, and how a mind keeps hold of an idea over time. `.repeat(4));
    const topics = [
      'Attention is the raw material of memory, and a mind that is always interrupted keeps hold of nothing for long.',
      'Deep reading builds a slow internal structure of associations that scattered browsing never gets the chance to form.',
      'To remember an idea well you have to retrieve it again after a gap, because retrieval is what strengthens memory.',
      'Memory is not storage but reconstruction, and every act of recall slightly rewrites the idea you are holding.',
    ];
    topics.forEach((t, i) => addQuote(mg, `q${i}`, t, 'idea', null, null, `w${i + 1}`));
    mg.close();

    await ingestMindGarden();
    // Quotes are from October, so a 21-day age floor would exclude nothing here
    // — but a quote added today must be eligible too.
    const digest = await assembleTodayDigest('2026-11-04');
    expect(digest).not.toBeNull();
    expect(digest!.entries.length).toBeGreaterThanOrEqual(3);
    for (const entry of digest!.entries) {
      expect(entry.source.externalId.startsWith('mindgarden:quote:')).toBe(true);
    }
    expect(store.surfaceTriageCandidates(5, true).every((c) => c.source.externalId.startsWith('mindgarden:quote:'))).toBe(true);
  }, 120_000);
});

describe('capPerWork', () => {
  it('keeps the best two per work and preserves rank order', () => {
    const hit = (title: string, n: number) => ({ source: { title, author: 'A' }, passage: { text: String(n) } }) as never;
    const out = capPerWork([hit('X', 1), hit('X', 2), hit('X', 3), hit('Y', 4)], 2) as unknown as { passage: { text: string } }[];
    expect(out.map((h) => h.passage.text)).toEqual(['1', '2', '4']);
  });
});

describe('rankForNovelty', () => {
  it('marks down highlights that sit on top of their own writing, but keeps them', () => {
    const writing = [new Float32Array([1, 0])];
    const near = { passage: { id: 'near' }, score: 0.8 } as never;
    const far = { passage: { id: 'far' }, score: 0.75 } as never;
    const vectors = new Map([
      ['near', new Float32Array([1, 0])], // identical to their writing
      ['far', new Float32Array([0, 1])], // unrelated to it
    ]);
    const out = rankForNovelty([near, far], vectors, writing) as unknown as { passage: { id: string } }[];
    expect(out.map((h) => h.passage.id)).toEqual(['far', 'near']);
    // With no writing to compare to, order is untouched.
    expect(rankForNovelty([near, far], vectors, [])).toEqual([near, far]);
  });
});

describe('buildThemePrompt', () => {
  const hit = { passage: { text: 'A quote.', headingPath: null }, source: { title: 'Book' } } as never;

  it('marks their writing as context, with essays given primacy', () => {
    const prompt = buildThemePrompt([hit], {
      mode: 'essay',
      thread: { title: 'My essay', excerpt: 'my words' },
      essays: ['My essay'],
      braindumps: ['A dump'],
      recentThemes: ['Last week'],
    });
    expect(prompt).toContain('context only, not a candidate');
    expect(prompt).toContain('HER ESSAYS (settled positions, take primacy): My essay');
    expect(prompt).toContain('RECENT THEMES (do not restate): Last week');
    expect(prompt.indexOf('my words')).toBeLessThan(prompt.indexOf('[0] Book'));
  });

  it('on a random day shows no passage of theirs, and without context is just the candidates', () => {
    const prompt = buildThemePrompt([hit], { mode: 'random', essays: ['E'], braindumps: [], recentThemes: [] });
    expect(prompt).toContain('a chance highlight');
    expect(prompt).not.toContain("THE READER'S PASSAGE");
    expect(buildThemePrompt([hit])).not.toContain('HER ESSAYS');
  });
});
