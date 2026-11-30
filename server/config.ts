import { statSync } from 'node:fs';

/**
 * Every optional capability in one place, so "what is actually wired up right
 * now" is a single import rather than scattered `process.env` reads. Nothing
 * here throws — a missing key degrades one feature, it doesn't stop the app.
 */

export function deepgramKey(): string | null {
  return process.env.DEEPGRAM_API_KEY?.trim() || null;
}

export function readwiseToken(): string | null {
  return process.env.READWISE_TOKEN?.trim() || null;
}

/**
 * The SQLite file of a Mind Garden install (optional companion app), from
 * MIND_GARDEN_DB. Only returned if it exists, so a missing or unset path reads
 * as "not configured" rather than failing mid-ingest.
 */
export function mindGardenDbPath(): string | null {
  const raw = process.env.MIND_GARDEN_DB?.trim();
  if (!raw) return null;
  try {
    return statSync(raw).isFile() ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Extra works or authors to keep out of what Resurface shows, beyond the genre
 * rule in the Mind Garden ingest. Comma-separated, matched as a case-insensitive
 * substring of the work's title or author.
 */
export function mindGardenExclusions(): string[] {
  return (process.env.MIND_GARDEN_EXCLUDE ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
}

/**
 * The vault path, only if it actually exists and is a directory — a typo'd
 * path should read as "not configured" rather than blowing up mid-ingest.
 */
export function obsidianVaultPath(): string | null {
  const raw = process.env.OBSIDIAN_VAULT_PATH?.trim();
  if (!raw) return null;
  try {
    return statSync(raw).isDirectory() ? raw : null;
  } catch {
    return null;
  }
}

export function hasObsidianVault(): boolean {
  return obsidianVaultPath() !== null;
}

/**
 * Top-level folder names to never descend into, beyond the built-in
 * `.obsidian`/`.trash`/`.git`/`node_modules`. Exists for cases like a
 * Readwise-sync plugin folder inside the vault — content that's already
 * ingested more precisely via the dedicated Readwise integration, where
 * ingesting the Obsidian copies too would just double it up.
 */
export function obsidianSkipFolders(): string[] {
  const raw = process.env.OBSIDIAN_SKIP_FOLDERS?.trim();
  if (!raw) return [];
  return raw.split(',').map((name) => name.trim()).filter(Boolean);
}

/** Used by the ingest scripts to fail loudly *before* doing any work. */
export function requireVaultPath(): string {
  const path = obsidianVaultPath();
  if (!path) {
    const raw = process.env.OBSIDIAN_VAULT_PATH?.trim();
    throw new Error(
      raw
        ? `OBSIDIAN_VAULT_PATH is set to "${raw}", which is not a directory that exists.`
        : 'OBSIDIAN_VAULT_PATH is not set. Add it to .env (see .env.example).',
    );
  }
  return path;
}
