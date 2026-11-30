import { hasAi } from '../ai/client.ts';
import * as store from '../store.ts';
import { chunkMarkdown } from './chunk.ts';
import { CLEAN_VERSION, cleanNote, type CleanOptions, type CleanedNote } from './clean.ts';
import { embedPassages } from './embed.ts';

/**
 * Re-cleans notes that are already in Resurface, from Resurface's own copy of
 * them — no vault on disk required.
 *
 * Chunking only discards heading lines and blank lines, and `heading_path`
 * keeps the headings, so a note can be rebuilt from its passages without loss.
 * The rebuilt note then goes through exactly the same `cleanNote` that fresh
 * ingests use.
 */

/** Inverse of the chunker's heading bookkeeping: passages in order → markdown. */
export function rebuildMarkdown(passages: store.StoredPassage[], title: string): string {
  const out: string[] = [];
  let previous: string[] = [];

  for (const passage of passages) {
    const path = (passage.headingPath ?? '').split(' > ').filter(Boolean);
    // Path element 0 is the note title; the rest are real headings.
    const headings = path[0] === title ? path.slice(1) : path;

    const firstDifference = headings.findIndex((heading, i) => heading !== previous[i]);
    const changed = firstDifference !== -1 || headings.length !== previous.length;
    if (changed) {
      for (let level = Math.max(firstDifference, 0); level < headings.length; level++) {
        out.push(`${'#'.repeat(Math.min(level + 1, 6))} ${headings[level]}`);
      }
      previous = headings;
    }
    out.push(passage.text);
  }

  return out.join('\n\n');
}

export interface StoredCleanResult {
  sourceId: string;
  title: string;
  externalId: string;
  cleaned: CleanedNote;
  /** Applied only when `apply` was set and something actually changed. */
  rewritten: boolean;
  /** Promoted items whose passage didn't survive the rewrite. */
  itemsLost: number;
  /** Logistics note kept anyway because the reader had promoted something from it. */
  keptForItems: boolean;
}

/**
 * Thrown by an apply run when the model drops out part-way (usage limit, login
 * lapse). Carries what was done so far. Stopping beats carrying on: the
 * fallback pass is weaker, and notes finished by it would be marked
 * provisional and need redoing anyway.
 */
export class ModelUnavailableError extends Error {
  constructor(public readonly results: StoredCleanResult[], public readonly remaining: number) {
    super(`The model became unavailable; stopped with ${remaining} notes still to clean. Re-run later — finished work is kept.`);
  }
}

export interface StoredCleanOptions {
  apply: boolean;
  /** Passed through to `cleanNote`; tests inject a classifier here. */
  clean?: CleanOptions;
  onProgress?: (event: { title: string; index: number; total: number }) => void;
}

export async function cleanStoredSources(options: StoredCleanOptions): Promise<StoredCleanResult[]> {
  const sources = store.listSources('obsidian');
  const aiAvailable = hasAi();
  const results: StoredCleanResult[] = [];

  for (const [index, source] of sources.entries()) {
    options.onProgress?.({ title: source.title, index, total: sources.length });

    const state = store.sourceCleanState(source.id);
    const current = state.version === CLEAN_VERSION && (state.mode === 'ai' || !aiAvailable);
    if (options.apply && current) continue;

    const passages = store.passagesForSource(source.id);
    if (passages.length === 0) continue;

    const original = rebuildMarkdown(passages, source.title);
    const cleaned = await cleanNote(original, source.title, options.clean);

    // Applying a note the model couldn't judge would just write the weaker
    // pass's output; stop here and let a later run finish the rest.
    if (options.apply && aiAvailable && !cleaned.final) {
      throw new ModelUnavailableError(results, sources.length - index);
    }

    const itemsBefore = store.activeItemCountForSource(source.id);
    // Never silently delete something the reader chose to keep fluent.
    const keptForItems = cleaned.logistics && itemsBefore > 0;
    const effectiveLogistics = cleaned.logistics && !keptForItems;

    const chunks = effectiveLogistics ? [] : chunkMarkdown(cleaned.markdown, source.title);
    const unchanged =
      chunks.length === passages.length &&
      chunks.every((chunk, i) => chunk.text === passages[i].text && chunk.headingPath === passages[i].headingPath);

    let rewritten = false;
    let itemsLost = 0;

    if (options.apply) {
      if (!unchanged) {
        const embeddings = chunks.length > 0 ? await embedPassages(chunks.map((c) => c.text)) : [];
        store.replacePassages(
          source.id,
          chunks.map((chunk, i) => ({ text: chunk.text, headingPath: chunk.headingPath, embedding: embeddings[i] })),
          source.createdAt,
        );
        rewritten = true;
        itemsLost = itemsBefore - store.activeItemCountForSource(source.id);
      }
      store.markSourceCleaned(source.id, CLEAN_VERSION, cleaned.final && aiAvailable ? 'ai' : 'det');
    }

    results.push({
      sourceId: source.id,
      title: source.title,
      externalId: source.externalId,
      cleaned,
      rewritten,
      itemsLost,
      keptForItems,
    });
  }

  return results;
}
