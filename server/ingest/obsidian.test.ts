import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, openDb } from '../db.ts';
import * as store from '../store.ts';
import { ingestVault } from './obsidian.ts';

/**
 * Real filesystem, real (local) embeddings — this exercises the actual walk
 * logic rather than mocking it, since `OBSIDIAN_SKIP_FOLDERS` exists
 * specifically to keep a real user's vault structure from double-counting
 * against a real Readwise sync folder. A synthetic in-memory test wouldn't
 * catch a typo in the folder-name match the way a real directory walk does.
 */

let vaultRoot: string;

beforeEach(async () => {
  openDb(':memory:');
  vaultRoot = await mkdtemp(join(tmpdir(), 'resurface-vault-'));
});

afterEach(async () => {
  closeDb();
  await rm(vaultRoot, { recursive: true, force: true });
  delete process.env.OBSIDIAN_VAULT_PATH;
  delete process.env.OBSIDIAN_SKIP_FOLDERS;
});

async function writeNote(relativePath: string, body: string) {
  const full = join(vaultRoot, relativePath);
  await mkdir(join(full, '..'), { recursive: true });
  await writeFile(full, body, 'utf8');
}

const PARAGRAPH = 'A real paragraph with enough words in it to survive the chunker\'s minimum length filter easily.';

describe('OBSIDIAN_SKIP_FOLDERS', () => {
  it('ingests everything when no skip folders are configured', async () => {
    await writeNote('keep/a.md', `## Section\n\n${PARAGRAPH}`);
    await writeNote('14- Readwise/synced.md', `## Section\n\n${PARAGRAPH}`);

    process.env.OBSIDIAN_VAULT_PATH = vaultRoot;
    const result = await ingestVault();

    expect(result.notesScanned).toBe(2);
    expect(store.listSources('obsidian')).toHaveLength(2);
  });

  it('excludes a configured top-level folder entirely', async () => {
    await writeNote('keep/a.md', `## Section\n\n${PARAGRAPH}`);
    await writeNote('14- Readwise/synced.md', `## Section\n\n${PARAGRAPH}`);
    await writeNote('14- Readwise/Books/another.md', `## Section\n\n${PARAGRAPH}`);

    process.env.OBSIDIAN_VAULT_PATH = vaultRoot;
    process.env.OBSIDIAN_SKIP_FOLDERS = '14- Readwise';
    const result = await ingestVault();

    expect(result.notesScanned).toBe(1);
    const sources = store.listSources('obsidian');
    expect(sources).toHaveLength(1);
    expect(sources[0].externalId).toBe(join('keep', 'a.md'));
  });

  it('accepts multiple comma-separated folder names', async () => {
    await writeNote('keep/a.md', `## Section\n\n${PARAGRAPH}`);
    await writeNote('14- Readwise/synced.md', `## Section\n\n${PARAGRAPH}`);
    await writeNote('99- Archive/old.md', `## Section\n\n${PARAGRAPH}`);

    process.env.OBSIDIAN_VAULT_PATH = vaultRoot;
    process.env.OBSIDIAN_SKIP_FOLDERS = '14- Readwise, 99- Archive';
    const result = await ingestVault();

    expect(result.notesScanned).toBe(1);
  });

  it('does not skip a folder whose name only partially matches', async () => {
    await writeNote('14- Readwise Extended/note.md', `## Section\n\n${PARAGRAPH}`);

    process.env.OBSIDIAN_VAULT_PATH = vaultRoot;
    process.env.OBSIDIAN_SKIP_FOLDERS = '14- Readwise';
    const result = await ingestVault();

    // Exact directory-name match only — "14- Readwise Extended" is a
    // different folder and a silent prefix match here would be a surprising
    // way to lose notes nobody asked to exclude.
    expect(result.notesScanned).toBe(1);
  });

  it('still skips the built-in directories alongside a configured one', async () => {
    await writeNote('.obsidian/config.md', `## Section\n\n${PARAGRAPH}`);
    await writeNote('14- Readwise/synced.md', `## Section\n\n${PARAGRAPH}`);
    await writeNote('keep/a.md', `## Section\n\n${PARAGRAPH}`);

    process.env.OBSIDIAN_VAULT_PATH = vaultRoot;
    process.env.OBSIDIAN_SKIP_FOLDERS = '14- Readwise';
    const result = await ingestVault();

    expect(result.notesScanned).toBe(1);
  });
});
