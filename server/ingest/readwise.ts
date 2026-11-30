import { createHash } from 'node:crypto';

import { readwiseToken } from '../config.ts';
import * as store from '../store.ts';
import { embedPassages } from './embed.ts';

/**
 * Readwise → sources + passages.
 *
 * One highlight is one `Source`, not one row inside a book-level source. A
 * book/article naturally maps to Obsidian's "one file, many chunks" shape,
 * but `replacePassages` deletes and rewrites a source's passages *wholesale*
 * — reusing it per-book would mean adding a single new highlight to a
 * 50-highlight book deletes and recreates all 50 passages, cascading away
 * the FSRS schedule of anything already promoted from that book. Making each
 * highlight its own source keeps every highlight independently idempotent:
 * unchanged highlights are skipped, an edited one replaces only itself, and
 * a new one only adds a row.
 *
 * Idempotency follows the same lookback-window pattern as the Obsidian
 * ingest: rescan a window every run rather than track a
 * cursor, so a missed run or a restart can't silently skip a highlight.
 */

const EXPORT_URL = 'https://readwise.io/api/v2/export/';
const LOOKBACK_DAYS = 14;

interface ReadwiseHighlight {
  id: number;
  text: string;
  note: string | null;
  location: number | null;
  location_type: string | null;
  highlighted_at: string | null;
  created_at: string;
  updated_at: string;
  url: string | null;
}

interface ReadwiseBook {
  user_book_id: number;
  title: string;
  author: string | null;
  source_url: string | null;
  highlights: ReadwiseHighlight[];
}

interface ExportResponse {
  count: number;
  nextPageCursor: string | null;
  results: ReadwiseBook[];
}

async function fetchPage(token: string, updatedAfter: string, cursor?: string): Promise<ExportResponse> {
  const url = new URL(EXPORT_URL);
  url.searchParams.set('updated_after', updatedAfter);
  if (cursor) url.searchParams.set('pageCursor', cursor);

  const response = await fetch(url, {
    headers: { Authorization: `Token ${token}` },
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error(`Readwise export failed: ${response.status} ${response.statusText}`);
  }
  return response.json() as Promise<ExportResponse>;
}

/** Pages through the export endpoint until `nextPageCursor` is null. */
async function fetchAllBooks(token: string, updatedAfter: string): Promise<ReadwiseBook[]> {
  const books: ReadwiseBook[] = [];
  let cursor: string | undefined;

  for (;;) {
    const page = await fetchPage(token, updatedAfter, cursor);
    books.push(...page.results);
    if (!page.nextPageCursor) break;
    cursor = page.nextPageCursor;
  }

  return books;
}

function hash(text: string, note: string | null): string {
  return createHash('sha256').update(`${text}\n---\n${note ?? ''}`).digest('hex');
}

/** Location within the book, when Readwise reports one — shown like a heading path. */
function locationLabel(h: ReadwiseHighlight): string | null {
  if (h.location === null) return null;
  const unit = h.location_type === 'page' ? 'page' : h.location_type === 'time' ? 'timestamp' : 'location';
  return `${unit} ${h.location}`;
}

export interface ReadwiseIngestResult {
  booksScanned: number;
  highlightsScanned: number;
  highlightsChanged: number;
  passagesWritten: number;
  skipped: number;
}

export interface IngestProgress {
  (event: { book: string; index: number; total: number }): void;
}

export async function ingestReadwise(onProgress?: IngestProgress): Promise<ReadwiseIngestResult> {
  const token = readwiseToken();
  if (!token) {
    throw new Error('READWISE_TOKEN is not set. Add it to .env, then run this again.');
  }

  const since = new Date(Date.now() - LOOKBACK_DAYS * 86_400_000).toISOString();
  const books = await fetchAllBooks(token, since);

  const result: ReadwiseIngestResult = {
    booksScanned: books.length,
    highlightsScanned: 0,
    highlightsChanged: 0,
    passagesWritten: 0,
    skipped: 0,
  };

  books.forEach((book, index) => {
    onProgress?.({ book: book.title, index, total: books.length });
  });

  for (const book of books) {
    for (const highlight of book.highlights) {
      result.highlightsScanned++;
      const externalId = String(highlight.id);
      const contentHash = hash(highlight.text, highlight.note);

      const existing = store.getSourceByExternalId('readwise', externalId);
      if (existing?.contentHash === contentHash) {
        result.skipped++;
        continue;
      }

      const createdAt = highlight.highlighted_at ?? highlight.created_at;
      const { source } = store.upsertSource({
        origin: 'readwise',
        externalId,
        title: book.title,
        author: book.author,
        url: highlight.url ?? book.source_url,
        contentHash,
        createdAt,
      });

      // A note appended under the highlight, exactly as the reader wrote it —
      // kept in the same passage rather than a second one, since a note is
      // commentary on the highlight, not a separable idea of its own.
      const text = highlight.note ? `${highlight.text}\n\n— ${highlight.note}` : highlight.text;
      const [embedding] = await embedPassages([text]);

      store.replacePassages(
        source.id,
        [{ text, headingPath: locationLabel(highlight), embedding }],
        createdAt,
      );

      result.highlightsChanged++;
      result.passagesWritten++;
    }
  }

  return result;
}
