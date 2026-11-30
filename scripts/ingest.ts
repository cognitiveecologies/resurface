import 'dotenv/config';

import { openDb } from '../server/db.ts';
import { hasObsidianVault } from '../server/config.ts';
import { ingestVault } from '../server/ingest/obsidian.ts';
import { countPassages } from '../server/store.ts';

/**
 * Re-scans every configured source. Safe to run as often as you like — an
 * unchanged note costs one file read and nothing else.
 */

openDb();

if (!hasObsidianVault()) {
  console.error(
    '\n  No vault configured.\n\n' +
      '  Set OBSIDIAN_VAULT_PATH in .env to your vault\'s absolute path, then run this again.\n',
  );
  process.exit(1);
}

const started = Date.now();

const result = await ingestVault(({ index, total, changed, file }) => {
  // Only narrate real work — printing a line per unchanged note would bury
  // the interesting output on a vault that mostly hasn't moved.
  if (!changed) return;
  console.log(`  ${String(index + 1).padStart(4)}/${total}  ${file}`);
});

const seconds = ((Date.now() - started) / 1000).toFixed(1);

console.log(`\n  Scanned ${result.notesScanned} notes in ${seconds}s.`);
console.log(`    ${result.notesChanged} new or changed → ${result.passagesWritten} passages`);
console.log(`    ${result.skipped} unchanged, skipped`);
console.log(`    ${countPassages()} passages in total\n`);
