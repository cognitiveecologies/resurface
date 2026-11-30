import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, openDb } from '../db.ts';
import * as store from '../store.ts';
import { chunkMarkdown } from './chunk.ts';
import { ModelUnavailableError, cleanStoredSources, rebuildMarkdown } from './clean-stored.ts';
import { embedPassages } from './embed.ts';

const IDEA =
  'Plants coordinate growth through chemical signals released into soil and air, which neighbouring plants read and answer, so a field behaves less like a crowd of individuals and more like one slowly thinking system.';
const OTHER =
  'A mycorrhizal network moves sugars and warnings between trees, which suggests that a forest allocates resources according to need rather than strictly according to the competition between individual trunks.';

beforeEach(() => {
  openDb(':memory:');
});
afterEach(() => { closeDb(); });

describe('rebuildMarkdown', () => {
  it('round-trips through the chunker: same passages and heading paths', () => {
    const note = `# Plants\n\n${IDEA}\n\n## Roots\n\n${OTHER}\n\n### Fungi\n\n${IDEA} ${OTHER}`;
    const chunks = chunkMarkdown(note, 'plants');
    const rebuilt = rebuildMarkdown(
      chunks.map((c, i) => ({ id: String(i), ord: i, text: c.text, headingPath: c.headingPath })),
      'plants',
    );
    const again = chunkMarkdown(rebuilt, 'plants');
    expect(again).toEqual(chunks);
  });
});

async function storeNote(title: string, markdown: string) {
  const chunks = chunkMarkdown(markdown, title);
  const embeddings = await embedPassages(chunks.map((c) => c.text));
  const { source } = store.upsertSource({
    origin: 'obsidian',
    externalId: `${title}.md`,
    title,
    contentHash: `old-${title}`,
    createdAt: '2020-01-01T00:00:00.000Z',
  });
  store.replacePassages(
    source.id,
    chunks.map((c, i) => ({ text: c.text, headingPath: c.headingPath, embedding: embeddings[i] })),
    source.createdAt,
  );
  return source;
}

const texts = (sourceId: string) => store.passagesForSource(sourceId).map((p) => p.text);

describe('cleanStoredSources', () => {
  it('previews without changing anything', async () => {
    const source = await storeNote('plants', `# 🌱 Plants\n\n**${IDEA}**\n\n---\n\nWould you like me to go on?`);
    const before = texts(source.id);

    const results = await cleanStoredSources({ apply: false });

    expect(results).toHaveLength(1);
    expect(results[0].cleaned.markdown).toContain(IDEA);
    expect(texts(source.id)).toEqual(before);
  });

  it('applies: stores clean text, keeps the schedule, and is idempotent', async () => {
    const source = await storeNote('plants', `# 🌱 Plants\n\n**${IDEA}**\n\n---\n\nWould you like me to go on?`);
    const [first] = store.passagesForSource(source.id);
    store.surfaceTriageCandidates(5);
    const item = store.promote({ passageId: first.id, cue: 'Plants', keyPoints: [] });
    getDb().prepare('UPDATE items SET reps = 3 WHERE id = ?').run(item.id);

    const results = await cleanStoredSources({ apply: true });

    expect(results[0].rewritten).toBe(true);
    expect(results[0].itemsLost).toBe(0);
    expect(texts(source.id)).toEqual([IDEA]);
    expect(store.getItem(item.id)?.item.reps).toBe(3);

    const second = await cleanStoredSources({ apply: true });
    expect(second).toHaveLength(0);
  });

  it('never deletes a logistics note someone promoted an item from, but does delete other logistics notes', async () => {
    const promoted = await storeNote('paris', `# Paris\n\n${OTHER}`);
    const plain = await storeNote('todo', `# Todo\n\n${IDEA}`);
    const [only] = store.passagesForSource(promoted.id);
    store.surfaceTriageCandidates(5);
    store.promote({ passageId: only.id, cue: 'Paris', keyPoints: [] });

    const results = await cleanStoredSources({
      apply: true,
      clean: { useAi: true, classify: async () => ({ verdict: 'logistics', drop: [] }) },
    });

    expect(results.find((r) => r.title === 'paris')?.keptForItems).toBe(true);
    expect(store.passagesForSource(promoted.id).length).toBeGreaterThan(0);
    expect(store.passagesForSource(plain.id)).toHaveLength(0);
  });

  it('stops without writing anything when the model drops out, instead of applying the weaker pass', async () => {
    const source = await storeNote('plants', `# Plants\n\n${IDEA}\n\nWould you like me to go on?`);
    const before = texts(source.id);
    delete process.env.RESURFACE_AI; // AI is wanted; the injected classifier then "fails"

    try {
      await expect(
        cleanStoredSources({ apply: true, clean: { useAi: true, classify: async () => null } }),
      ).rejects.toBeInstanceOf(ModelUnavailableError);
      expect(texts(source.id)).toEqual(before);
      expect(store.sourceCleanState(source.id).version).toBeNull();
    } finally {
      process.env.RESURFACE_AI = 'off';
    }
  });
});
