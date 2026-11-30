import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, openDb } from '../db.ts';
import * as store from '../store.ts';
import { ingestReadwise } from './readwise.ts';

/**
 * No live Readwise account to test against, so the API is mocked at the
 * `fetch` boundary. What matters here isn't Readwise's exact response shape
 * (that's a contract with their docs) — it's the idempotency and the
 * per-highlight source design, which is the part this file actually has to
 * get right.
 */

function mockExport(pages: unknown[][]) {
  let call = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      const results = pages[call] ?? [];
      const nextPageCursor = call + 1 < pages.length ? `cursor-${call + 1}` : null;
      call++;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ count: results.length, nextPageCursor, results }),
      };
    }),
  );
}

function book(overrides: Partial<Record<string, unknown>> = {}, highlights: unknown[] = []) {
  return {
    user_book_id: 1,
    title: 'A Book',
    author: 'Someone',
    source_url: null,
    highlights,
    ...overrides,
  };
}

function highlight(id: number, text: string, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id,
    text,
    note: null,
    location: 100 + id,
    location_type: 'location',
    highlighted_at: '2024-01-01T00:00:00.000Z',
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
    url: null,
    ...overrides,
  };
}

beforeEach(() => {
  openDb(':memory:');
  process.env.READWISE_TOKEN = 'test-token';
});

afterEach(() => {
  closeDb();
  vi.unstubAllGlobals();
  delete process.env.READWISE_TOKEN;
});

describe('ingestReadwise', () => {
  it('creates one source and one passage per highlight', async () => {
    mockExport([[book({}, [highlight(1, 'First highlight'), highlight(2, 'Second highlight')])]]);

    const result = await ingestReadwise();

    expect(result.highlightsChanged).toBe(2);
    expect(result.passagesWritten).toBe(2);
    expect(store.countPassages()).toBe(2);
  });

  it('is idempotent — re-running with no changes writes nothing new', async () => {
    mockExport([[book({}, [highlight(1, 'First highlight')])]]);
    await ingestReadwise();

    mockExport([[book({}, [highlight(1, 'First highlight')])]]);
    const second = await ingestReadwise();

    expect(second.highlightsChanged).toBe(0);
    expect(second.skipped).toBe(1);
    expect(store.countPassages()).toBe(1);
  });

  it('adding a new highlight to a book leaves existing highlights untouched', async () => {
    // This is the whole reason each highlight is its own source: replacing a
    // book's passages wholesale on any change would cascade-delete every
    // other highlight's FSRS schedule the moment one new highlight arrived.
    mockExport([[book({}, [highlight(1, 'First highlight')])]]);
    await ingestReadwise();
    const before = store.getSourceByExternalId('readwise', '1');

    mockExport([[book({}, [highlight(1, 'First highlight'), highlight(2, 'A new highlight')])]]);
    const second = await ingestReadwise();

    expect(second.highlightsChanged).toBe(1); // only the new one
    expect(second.skipped).toBe(1); // the old one, unchanged
    expect(store.countPassages()).toBe(2);

    const after = store.getSourceByExternalId('readwise', '1');
    expect(after?.id).toBe(before?.id); // same source row, not recreated
  });

  it('replaces only the edited highlight when its text changes', async () => {
    mockExport([[book({}, [highlight(1, 'Original text'), highlight(2, 'Untouched text')])]]);
    await ingestReadwise();

    mockExport([[book({}, [highlight(1, 'Edited text'), highlight(2, 'Untouched text')])]]);
    const second = await ingestReadwise();

    expect(second.highlightsChanged).toBe(1);
    expect(second.skipped).toBe(1);
  });

  it('paginates through nextPageCursor until it is null', async () => {
    mockExport([
      [book({ user_book_id: 1 }, [highlight(1, 'Page one highlight')])],
      [book({ user_book_id: 2, title: 'Second Book' }, [highlight(2, 'Page two highlight')])],
    ]);

    const result = await ingestReadwise();

    expect(result.booksScanned).toBe(2);
    expect(result.highlightsChanged).toBe(2);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('creates a source for a highlight that carries a note', async () => {
    mockExport([[book({}, [highlight(1, 'The highlight text', { note: 'my own note' })])]]);
    const result = await ingestReadwise();

    expect(result.highlightsChanged).toBe(1);
    expect(store.getSourceByExternalId('readwise', '1')).not.toBeNull();
  });

  it('an edited note (text unchanged) still counts as a change, via the combined hash', async () => {
    mockExport([[book({}, [highlight(1, 'Same text', { note: 'first note' })])]]);
    await ingestReadwise();

    mockExport([[book({}, [highlight(1, 'Same text', { note: 'revised note' })])]]);
    const second = await ingestReadwise();

    expect(second.highlightsChanged).toBe(1);
  });

  it('refuses to run with no token configured', async () => {
    delete process.env.READWISE_TOKEN;
    await expect(ingestReadwise()).rejects.toThrow(/READWISE_TOKEN/);
  });

  it('surfaces a non-200 response as an error rather than silently ingesting nothing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 401, statusText: 'Unauthorized' })),
    );
    await expect(ingestReadwise()).rejects.toThrow(/401/);
  });
});
