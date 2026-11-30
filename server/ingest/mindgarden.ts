import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { hasAi } from '../ai/client.ts';
import { mindGardenDbPath, mindGardenExclusions } from '../config.ts';
import * as store from '../store.ts';
import { chunkMarkdown, countWords } from './chunk.ts';
import { CLEAN_VERSION, cleanNote } from './clean.ts';
import { embedPassages } from './embed.ts';

/**
 * Mind Garden → sources + passages.
 *
 * Mind Garden replaced the Obsidian vault as where the reader's material lives, and
 * it has already done the hard curation: it knows which highlights were kept for
 * what they *say* (role `idea`) versus how they're written (`craft`), and which
 * pasted text is their own writing (`mine`) versus found material (`found`, where
 * the pasted ChatGPT lives). Resurface takes only two things from it:
 *
 *  1. **`idea` quotes** — highlights Mind Garden judged worth keeping for their
 *     content. Prose-craft lines from fiction are left out: they make poor
 *     recall prompts and read as noise in a theme.
 *  2. **`mine` writing (brain dumps)** — what they wrote themselves, passed through
 *     the same `cleanNote` as the old Obsidian ingest and chunked the same way.
 *     Stored for its embeddings and text only: it is **never resurfaced**
 *     (`CURATED_WHERE` is quotes-only). The digest uses a brain dump a day as the
 *     seed that finds related reading and as context for the theme.
 *
 * Not taken: `found` pastes, and the textbook entries/summaries (Claude's
 * prose, which is exactly the AI junk this is meant to keep out).
 *
 * The database is opened read-only. Idempotency is by content hash over a full
 * rescan, as with every other source. Origin is `upload` with a `mindgarden:`
 * external-id prefix — `sources.origin` has a CHECK constraint that can't take a
 * new value without rebuilding a table that passages cascade from.
 */

/** Shorter than this and a highlight is a fragment, not something to recall. */
const MIN_QUOTE_WORDS = 10;
/** Longer than this is a pasted page, not a quote. */
const MAX_QUOTE_CHARS = 1500;

/**
 * Mind Garden labels each work's genre. These genres are kept out: self-help and
 * how-to books and productivity writing make poor material to reflect on — they
 * pulled themes toward advice rather than ideas — and a video transcript is
 * speech, not a considered passage.
 */
const EXCLUDED_GENRE = /self[- ]?help|how[- ]to|productivity|video transcript/i;

/** Whether a work is kept out of the feed. Pure, so it is tested directly. */
export function isExcludedWork(
  work: { genre: string | null; title: string | null; author: string | null },
  extra: string[] = [],
): boolean {
  if (work.genre && EXCLUDED_GENRE.test(work.genre)) return true;
  const haystack = `${work.title ?? ''}\n${work.author ?? ''}`.toLowerCase();
  return extra.some((needle) => haystack.includes(needle));
}

export interface MindGardenResult {
  quotesScanned: number;
  quotesEligible: number;
  /** Idea quotes left out because their work is self-help, a how-to guide, etc. */
  quotesExcluded: number;
  writingScanned: number;
  sourcesChanged: number;
  passagesWritten: number;
  skipped: number;
  passagesRetired: number;
}

interface QuoteRow {
  id: string;
  text: string;
  author: string | null;
  work: string | null;
  work_title: string | null;
  work_author: string | null;
  work_genre: string | null;
  note_text: string | null;
  created_at: string;
}

interface WritingRow {
  id: string;
  title: string;
  text_md: string;
  written_on: string | null;
  created_at: string;
}

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Whether a quote is worth resurfacing. Pure, so it is tested directly. */
export function isWorthResurfacing(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length > MAX_QUOTE_CHARS) return false;
  return countWords(trimmed) >= MIN_QUOTE_WORDS;
}

export async function ingestMindGarden(
  onProgress?: (event: { label: string; index: number; total: number }) => void,
): Promise<MindGardenResult> {
  const path = mindGardenDbPath();
  if (!path) {
    throw new Error(
      "Mind Garden's database wasn't found. Set MIND_GARDEN_DB in .env to the path of its mind-garden.db.",
    );
  }

  const result: MindGardenResult = {
    quotesScanned: 0,
    quotesEligible: 0,
    quotesExcluded: 0,
    writingScanned: 0,
    sourcesChanged: 0,
    passagesWritten: 0,
    skipped: 0,
    passagesRetired: 0,
  };

  const mg = new DatabaseSync(path, { readOnly: true });
  const wanted = new Set<string>();
  const exclusions = mindGardenExclusions();

  try {
    const quotes = mg
      .prepare(
        `SELECT q.id, q.text, q.author, q.work, w.title AS work_title, w.author AS work_author, w.genre AS work_genre,
                q.note_text, q.created_at
         FROM quote q LEFT JOIN work w ON w.id = q.work_id
         WHERE q.archived_at IS NULL AND q.role = 'idea'
         ORDER BY q.created_at`,
      )
      .all() as unknown as QuoteRow[];
    result.quotesScanned = quotes.length;

    const writing = mg
      .prepare(
        `SELECT id, title, text_md, written_on, created_at FROM source
         WHERE kind = 'mine' AND archived_at IS NULL ORDER BY created_at`,
      )
      .all() as unknown as WritingRow[];
    result.writingScanned = writing.length;

    const total = quotes.length + writing.length;

    for (const [index, row] of quotes.entries()) {
      const text = row.text.trim();
      if (!isWorthResurfacing(text)) continue;

      const title = row.work_title ?? row.work ?? 'Untitled';
      const author = row.work_author ?? row.author ?? null;
      if (isExcludedWork({ genre: row.work_genre, title, author }, exclusions)) {
        result.quotesExcluded++;
        continue;
      }
      result.quotesEligible++;
      const note = row.note_text?.trim() || null;
      const externalId = `${store.MIND_GARDEN_PREFIX}quote:${row.id}`;
      wanted.add(externalId);

      const contentHash = sha(`quote\n${title}\n${author ?? ''}\n${text}\n---\n${note ?? ''}`);
      if (store.getSourceByExternalId('upload', externalId)?.contentHash === contentHash) {
        result.skipped++;
        continue;
      }

      const { source } = store.upsertSource({
        origin: 'upload',
        externalId,
        title,
        author,
        contentHash,
        createdAt: row.created_at,
      });
      // Their note under a highlight stays with it, as in the Readwise ingest.
      const passageText = note ? `${text}\n\n— ${note}` : text;
      const [embedding] = await embedPassages([passageText]);
      store.replacePassages(source.id, [{ text: passageText, headingPath: null, embedding }], row.created_at);

      result.sourcesChanged++;
      result.passagesWritten++;
      onProgress?.({ label: title, index, total });
    }

    for (const [offset, row] of writing.entries()) {
      const externalId = `${store.MIND_GARDEN_OWN_PREFIX}${row.id}`;
      wanted.add(externalId);
      const createdAt = row.written_on ?? row.created_at;

      // Folds in which cleaner produced the passages, exactly as the Obsidian
      // ingest does: bumping CLEAN_VERSION is the backfill, and a note cleaned
      // only by the fallback is redone once the model is reachable.
      const aiAvailable = hasAi();
      const hashes = {
        ai: sha(`mg-clean-v${CLEAN_VERSION}:ai\n${row.title}\n${row.text_md}`),
        det: sha(`mg-clean-v${CLEAN_VERSION}:det\n${row.title}\n${row.text_md}`),
      };
      const existing = store.getSourceByExternalId('upload', externalId);
      if (existing && (existing.contentHash === hashes.ai || (!aiAvailable && existing.contentHash === hashes.det))) {
        result.skipped++;
        continue;
      }

      const cleaned = await cleanNote(row.text_md, row.title);
      const chunks = cleaned.logistics ? [] : chunkMarkdown(cleaned.markdown, row.title);
      const { source } = store.upsertSource({
        origin: 'upload',
        externalId,
        title: row.title,
        contentHash: cleaned.final && aiAvailable ? hashes.ai : hashes.det,
        createdAt,
      });

      const embeddings = chunks.length > 0 ? await embedPassages(chunks.map((c) => c.text)) : [];
      store.replacePassages(
        source.id,
        chunks.map((chunk, i) => ({ text: chunk.text, headingPath: chunk.headingPath, embedding: embeddings[i] })),
        createdAt,
      );

      result.sourcesChanged++;
      result.passagesWritten += chunks.length;
      onProgress?.({ label: row.title, index: quotes.length + offset, total });
    }
  } finally {
    mg.close();
  }

  // A quote Mind Garden has since archived or re-read as `craft` stops being
  // offered. Its source row stays; its passages go unless they promoted one.
  for (const source of store.listSources('upload')) {
    if (!source.externalId.startsWith(store.MIND_GARDEN_PREFIX) || wanted.has(source.externalId)) continue;
    const ids = store.passagesForSource(source.id).map((p) => p.id);
    result.passagesRetired += store.deletePassages(ids).deleted;
  }

  return result;
}
