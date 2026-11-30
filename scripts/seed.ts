/**
 * Fills ./data from the bundled sample vault (examples/sample-vault: public-domain
 * passages and one invented note), then promotes a few passages into the drill
 * with hand-written cues, so every screen has something on it.
 *
 *   npm run seed
 *
 * Runs with AI off, so seeding makes no model calls. Embeddings are computed
 * locally; the first run downloads the embedding model into data/models.
 * Refuses to touch a database that already has passages in it.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.OBSIDIAN_VAULT_PATH = resolve(fileURLToPath(import.meta.url), '..', '..', 'examples', 'sample-vault');
process.env.RESURFACE_AI = 'off';

const { openDb } = await import('../server/db.ts');
const store = await import('../server/store.ts');
const { ingestVault } = await import('../server/ingest/obsidian.ts');

openDb();

if (store.countPassages() > 0) {
  console.log('Resurface already has passages in it — leaving it alone.');
  process.exit(0);
}

const result = await ingestVault();
console.log(`Ingested ${result.notesScanned} sample notes → ${result.passagesWritten} passages.`);

const CARDS: { match: string; cue: string; keyPoints: string[] }[] = [
  {
    match: 'My experience is what I agree to attend to',
    cue: 'William James on what experience is made of',
    keyPoints: ['Most of what reaches the senses never enters experience', 'Interest decides what is noticed', 'What we attend to is what shapes the mind'],
  },
  {
    match: 'entangled bank',
    cue: 'Darwin closes the Origin by looking at a riverbank. What does he see?',
    keyPoints: ['Many kinds of plants, birds, insects and worms together', 'Different forms depend on each other in complex ways', 'All produced by laws acting around us'],
  },
  {
    match: 'live deliberately',
    cue: 'Why did Thoreau go to the woods?',
    keyPoints: ['To live deliberately', 'To face only the essential facts of life', 'So as not to find, at death, that he had not lived'],
  },
  {
    match: 'retire into thyself',
    cue: 'Marcus Aurelius on the retreats people long for',
    keyPoints: ['People seek retreats: the country, the sea, the mountains', 'Longing for them is common', 'You can retire into yourself whenever you choose'],
  },
];

let promoted = 0;
for (const source of store.listSources()) {
  for (const passage of store.passagesForSource(source.id)) {
    const card = CARDS.find((c) => passage.text.includes(c.match));
    if (!card) continue;
    store.promote({ passageId: passage.id, cue: card.cue, keyPoints: card.keyPoints });
    promoted++;
  }
}
console.log(`Promoted ${promoted} passages into the drill.`);
