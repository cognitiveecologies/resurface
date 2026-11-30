import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, extname, join, relative } from 'node:path';

import { hasAi } from '../ai/client.ts';
import { obsidianSkipFolders, requireVaultPath } from '../config.ts';
import * as store from '../store.ts';
import { chunkMarkdown, frontmatterDate, parseFrontmatter } from './chunk.ts';
import { CLEAN_VERSION, cleanNote, type CleanedNote } from './clean.ts';
import { embedPassages } from './embed.ts';

/**
 * Obsidian vault → sources + passages.
 *
 * Idempotency is by content hash over a full rescan, not a cursor. A cursor
 * would be faster but can silently skip a note if a run dies partway or the
 * clock moves; rescanning and comparing hashes cannot. An unchanged vault
 * therefore costs one `readFile` per note and zero embedding work, which is
 * what makes running this on a timer reasonable.
 */

/** Never descend into these. `.obsidian` is config; `.trash` is deleted notes. */
const SKIP_DIRS = new Set(['.obsidian', '.trash', '.git', 'node_modules']);

export interface IngestProgress {
  (event: { file: string; index: number; total: number; changed: boolean }): void;
}

export interface IngestResult {
  notesScanned: number;
  notesChanged: number;
  passagesWritten: number;
  skipped: number;
}

/** Recursively collects every `.md` path in the vault, depth-first. */
async function collectMarkdown(root: string, skipFolders: Set<string>, dir = root): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const found: string[] = [];

  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || skipFolders.has(entry.name) || entry.name.startsWith('.')) continue;
      found.push(...(await collectMarkdown(root, skipFolders, path)));
    } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') {
      found.push(path);
    }
  }

  return found;
}

function hash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * The content hash folds in which cleaner produced the stored passages, not
 * just the note's bytes. That is what makes the first ingest after a cleaning
 * change a backfill with no separate migration, and what lets a note cleaned
 * only by the no-key fallback be redone once the model is reachable.
 */
function hashesFor(raw: string): { ai: string; det: string } {
  return {
    ai: hash(`clean-v${CLEAN_VERSION}:ai\n${raw}`),
    det: hash(`clean-v${CLEAN_VERSION}:det\n${raw}`),
  };
}

/** `resurface: keep-all` in frontmatter opts a note out of chatter removal. */
function wantsKeepAll(frontmatter: Record<string, string | string[]>): boolean {
  const value = frontmatter.resurface;
  return (Array.isArray(value) ? value : [value]).some((v) => v?.trim().toLowerCase() === 'keep-all');
}

/**
 * When the note was written. Frontmatter wins because it's the only source
 * that survives a vault being copied between machines — birthtime does not,
 * and using ingest time would make a five-year-old vault look like it was all
 * written today, which would defeat the digest's age floor entirely.
 */
async function createdAtFor(path: string, frontmatterIso: string | null): Promise<string> {
  if (frontmatterIso) return frontmatterIso;
  try {
    const stats = await stat(path);
    const birth = stats.birthtime.getTime();
    // Some filesystems report 0 or the epoch for birthtime; mtime is the
    // better lie in that case.
    const chosen = birth > 86_400_000 ? stats.birthtime : stats.mtime;
    return chosen.toISOString();
  } catch {
    return new Date().toISOString();
  }
}

export async function ingestVault(onProgress?: IngestProgress): Promise<IngestResult> {
  const root = requireVaultPath();
  const files = await collectMarkdown(root, new Set(obsidianSkipFolders()));

  const result: IngestResult = {
    notesScanned: files.length,
    notesChanged: 0,
    passagesWritten: 0,
    skipped: 0,
  };

  for (const [index, path] of files.entries()) {
    const externalId = relative(root, path);
    const raw = await readFile(path, 'utf8');
    const hashes = hashesFor(raw);
    const aiAvailable = hasAi();

    const existing = store.getSourceByExternalId('obsidian', externalId);
    const upToDate =
      existing !== null && (existing.contentHash === hashes.ai || (!aiAvailable && existing.contentHash === hashes.det));
    if (upToDate) {
      result.skipped++;
      onProgress?.({ file: externalId, index, total: files.length, changed: false });
      continue;
    }

    const { frontmatter, body } = parseFrontmatter(raw);
    const title =
      (typeof frontmatter.title === 'string' && frontmatter.title) || basename(path, extname(path));
    const createdAt = await createdAtFor(path, frontmatterDate(frontmatter));

    const cleaned = await cleanNote(body, title, { keepAll: wantsKeepAll(frontmatter) });

    // Logistics notes (itineraries, to-do lists) get a source row and no
    // passages, the same as a note too short to chunk.
    const chunks = cleaned.logistics ? [] : chunkMarkdown(cleaned.markdown, title);

    // Only mark the note finished under the AI hash if the model actually ran;
    // otherwise the next run, with a reachable model, redoes it.
    const contentHash = cleaned.final && aiAvailable ? hashes.ai : hashes.det;

    // A note too short to chunk still gets a source row, so its hash is
    // remembered and it isn't re-read and re-considered on every single run.
    const { source } = store.upsertSource({
      origin: 'obsidian',
      externalId,
      title,
      contentHash,
      createdAt,
    });

    const embeddings = chunks.length > 0 ? await embedPassages(chunks.map((c) => c.text)) : [];
    store.replacePassages(
      source.id,
      chunks.map((chunk, i) => ({
        text: chunk.text,
        headingPath: chunk.headingPath,
        embedding: embeddings[i],
      })),
      createdAt,
    );

    result.notesChanged++;
    result.passagesWritten += chunks.length;
    onProgress?.({ file: externalId, index, total: files.length, changed: true });
  }

  return result;
}

export interface NotePreview {
  file: string;
  title: string;
  cleaned: CleanedNote;
}

/**
 * Runs the full cleaning on every note without writing a single passage — the
 * only thing it persists is the verdict cache, so applying the result with a
 * real ingest afterwards costs no further model calls. Feeds `clean:preview`.
 */
export async function previewVaultCleaning(
  onProgress?: (event: { file: string; index: number; total: number }) => void,
): Promise<NotePreview[]> {
  const root = requireVaultPath();
  const files = await collectMarkdown(root, new Set(obsidianSkipFolders()));
  const previews: NotePreview[] = [];

  for (const [index, path] of files.entries()) {
    const file = relative(root, path);
    const raw = await readFile(path, 'utf8');
    const { frontmatter, body } = parseFrontmatter(raw);
    const title =
      (typeof frontmatter.title === 'string' && frontmatter.title) || basename(path, extname(path));

    const cleaned = await cleanNote(body, title, { keepAll: wantsKeepAll(frontmatter) });
    previews.push({ file, title, cleaned });
    onProgress?.({ file, index, total: files.length });
  }

  return previews;
}
