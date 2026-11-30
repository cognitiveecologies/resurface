import 'dotenv/config';

import { openDb } from '../server/db.ts';
import { mindGardenDbPath } from '../server/config.ts';
import { ingestMindGarden } from '../server/ingest/mindgarden.ts';
import { countPassages } from '../server/store.ts';

/**
 * Pulls Mind Garden's `idea` quotes and the reader's own writing into Resurface.
 * Read-only against Mind Garden; safe to run as often as you like.
 */

openDb();

if (!mindGardenDbPath()) {
  console.error("\n  Mind Garden's database wasn't found.\n\n  Set MIND_GARDEN_DB in .env to its mind-garden.db path, then run this again.\n");
  process.exit(1);
}

const started = Date.now();
const result = await ingestMindGarden(({ label, index, total }) => {
  if (index % 50 === 0) console.log(`  ${String(index + 1).padStart(5)}/${total}  ${label}`);
});
const seconds = ((Date.now() - started) / 1000).toFixed(1);

console.log(`\n  Scanned ${result.quotesScanned} idea quotes (${result.quotesEligible} long enough) and ${result.writingScanned} of your own writings in ${seconds}s.`);
console.log(`    ${result.sourcesChanged} new or changed → ${result.passagesWritten} passages`);
console.log(`    ${result.skipped} unchanged, skipped`);
if (result.passagesRetired > 0) console.log(`    ${result.passagesRetired} retired (no longer idea quotes in Mind Garden)`);
console.log(`    ${countPassages()} passages in total\n`);
