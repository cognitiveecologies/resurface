import 'dotenv/config';

import { openDb } from '../server/db.ts';
import { readwiseToken } from '../server/config.ts';
import { ingestReadwise } from '../server/ingest/readwise.ts';
import { countPassages } from '../server/store.ts';

/** Re-scans the last two weeks of Readwise highlights. Safe to run repeatedly. */

openDb();

if (!readwiseToken()) {
  console.error('\n  No Readwise token configured.\n\n  Set READWISE_TOKEN in .env, then run this again.\n');
  process.exit(1);
}

const started = Date.now();

const result = await ingestReadwise(({ index, total, book }) => {
  console.log(`  ${String(index + 1).padStart(4)}/${total}  ${book}`);
});

const seconds = ((Date.now() - started) / 1000).toFixed(1);

console.log(`\n  Scanned ${result.booksScanned} books, ${result.highlightsScanned} highlights in ${seconds}s.`);
console.log(`    ${result.highlightsChanged} new or changed → ${result.passagesWritten} passages`);
console.log(`    ${result.skipped} unchanged, skipped`);
console.log(`    ${countPassages()} passages in total\n`);
