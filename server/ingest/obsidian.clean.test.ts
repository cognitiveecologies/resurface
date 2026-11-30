import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NoteVerdict } from '../ai/clean.ts';
import { closeDb, getDb, openDb } from '../db.ts';
import * as store from '../store.ts';
import { ingestVault } from './obsidian.ts';

/**
 * The model is mocked (no network, no spend); the filesystem walk and the
 * local embeddings are real, as in the sibling obsidian test.
 */
const classify = vi.hoisted(() => vi.fn<(title: string, blocks: string[]) => Promise<NoteVerdict | null>>());
vi.mock('../ai/clean.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ai/clean.ts')>()),
  classifyNote: classify,
}));

let vaultRoot: string;

beforeEach(async () => {
  openDb(':memory:');
  classify.mockReset();
  vaultRoot = await mkdtemp(join(tmpdir(), 'resurface-clean-'));
  process.env.OBSIDIAN_VAULT_PATH = vaultRoot;
});

afterEach(async () => {
  closeDb();
  await rm(vaultRoot, { recursive: true, force: true });
  delete process.env.OBSIDIAN_VAULT_PATH;
  process.env.RESURFACE_AI = 'off';
});

async function writeNote(name: string, body: string) {
  const full = join(vaultRoot, name);
  await mkdir(join(full, '..'), { recursive: true });
  await writeFile(full, body, 'utf8');
}

const IDEA =
  'Plants coordinate growth through chemical signals released into soil and air, which neighbouring plants read and answer, so a field behaves less like a crowd of individuals and more like one slowly thinking system.';

const NOTE = `# Plant signals

## 🌱 The idea

**${IDEA}**

---

Would you like me to turn this into a one-page summary?
`;

function passageTexts(): string[] {
  return (getDb().prepare('SELECT text FROM passages ORDER BY ord').all() as { text: string }[]).map((r) => r.text);
}

describe('ingest cleaning, AI off', () => {
  it('stores the idea without emoji, bold, rules or the assistant\'s offer', async () => {
    await writeNote('plants.md', NOTE);
    await ingestVault();

    const texts = passageTexts();
    expect(texts).toHaveLength(1);
    expect(texts[0]).toBe(IDEA);
    expect(
      (getDb().prepare('SELECT heading_path FROM passages').get() as { heading_path: string }).heading_path,
    ).toBe('plants > Plant signals > The idea');
  });

  it('is idempotent: a second run over an unchanged vault writes nothing', async () => {
    await writeNote('plants.md', NOTE);
    await ingestVault();
    const second = await ingestVault();

    expect(second.notesChanged).toBe(0);
    expect(second.skipped).toBe(1);
    expect(classify).not.toHaveBeenCalled();
  });
});

describe('ingest cleaning, with the model', () => {
  // The classifier is mocked, so enabling AI here never reaches a real model.
  beforeEach(() => { delete process.env.RESURFACE_AI; });

  it('redoes a note the fallback cleaned once the model is reachable, then leaves it alone', async () => {
    await writeNote('plants.md', NOTE);

    classify.mockResolvedValueOnce(null); // model unreachable on the first run
    expect((await ingestVault()).notesChanged).toBe(1);
    expect(passageTexts()).toEqual([IDEA]); // fallback still caught the offer

    // Blocks: [# Plant signals?] — index of the offer depends on the note, so use a verdict
    // that drops nothing and confirm the reprocess happened and then sticks.
    classify.mockResolvedValue({ verdict: 'keep', drop: [] });
    expect((await ingestVault()).notesChanged).toBe(1);
    expect(classify).toHaveBeenCalledTimes(2);

    const third = await ingestVault();
    expect(third.notesChanged).toBe(0);
    expect(third.skipped).toBe(1);
    expect(classify).toHaveBeenCalledTimes(2);
  });

  it('gives a logistics note a source row and no passages', async () => {
    await writeNote('paris.md', `# Paris\n\n${'- Giverny, Fontainebleau, the Louvre, a walk in Montmartre at dusk. '.repeat(6)}`);
    classify.mockResolvedValue({ verdict: 'logistics', drop: [] });

    const result = await ingestVault();

    expect(result.notesChanged).toBe(1);
    expect(store.countPassages()).toBe(0);
    expect(store.getSourceByExternalId('obsidian', 'paris.md')).not.toBeNull();
  });
});
