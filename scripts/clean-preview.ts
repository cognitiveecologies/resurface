import 'dotenv/config';

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDb } from '../server/db.ts';
import { hasAi } from '../server/ai/client.ts';
import { hasObsidianVault } from '../server/config.ts';
import { ModelUnavailableError, cleanStoredSources } from '../server/ingest/clean-stored.ts';
import { previewVaultCleaning, type NotePreview } from '../server/ingest/obsidian.ts';

/**
 * `npm run clean:preview`          — notes already stored in Resurface (no vault needed)
 * `npm run clean:preview -- --vault` — re-read the Obsidian vault on disk instead
 * `npm run clean:apply`            — apply the stored-notes cleaning for real
 *
 * Runs the full note cleaning and writes data/clean-report.md — what is
 * dropped, and from which notes. Without --apply it changes no passage. The
 * model's decisions are cached, so applying after previewing costs no further
 * calls.
 */
const APPLY = process.argv.includes('--apply');
const FROM_VAULT = process.argv.includes('--vault');

const HERE = dirname(fileURLToPath(import.meta.url));
const REPORT = resolve(HERE, '..', 'data', 'clean-report.md');

openDb();

if (FROM_VAULT && !hasObsidianVault()) {
  console.error('\n  No vault found at OBSIDIAN_VAULT_PATH. Run without --vault to clean the notes already in Resurface.\n');
  process.exit(1);
}

console.log(hasAi() ? '\n  Cleaning with the AI pass (verdicts are cached).' : '\n  No ANTHROPIC_API_KEY — previewing the deterministic fallback only.');

const progress = (index: number, total: number, label: string) => {
  if ((index + 1) % 10 === 0 || index + 1 === total) console.log(`  ${index + 1}/${total}  ${label}`);
};

let previews: NotePreview[];
let applied: Awaited<ReturnType<typeof cleanStoredSources>> = [];

if (FROM_VAULT) {
  previews = await previewVaultCleaning(({ index, total, file }) => progress(index, total, file));
} else {
  try {
    applied = await cleanStoredSources({
      apply: APPLY,
      onProgress: ({ index, total, title }) => progress(index, total, title),
    });
  } catch (err) {
    if (!(err instanceof ModelUnavailableError)) throw err;
    console.error(`\n  ${err.message}`);
    console.error(`  ${err.results.filter((r) => r.rewritten).length} notes were rewritten before it stopped.\n`);
    process.exit(1);
  }
  previews = applied.map((r) => ({ file: r.externalId, title: r.title, cleaned: r.cleaned }));
}

const quote = (text: string) =>
  text
    .trim()
    .split('\n')
    .map((line) => `    > ${line}`)
    .join('\n');

const pct = (before: number, after: number) => (before === 0 ? 0 : Math.round(((before - after) / before) * 100));

const logistics = previews.filter((p) => p.cleaned.logistics);
const touched = previews.filter((p) => !p.cleaned.logistics && p.cleaned.removed.length > 0);
const heavy = touched.filter((p) => pct(p.cleaned.wordsBefore, p.cleaned.wordsAfter) > 50);
const provisional = previews.filter((p) => !p.cleaned.final);

const wordsBefore = previews.reduce((sum, p) => sum + p.cleaned.wordsBefore, 0);
const wordsAfter = previews.reduce((sum, p) => sum + (p.cleaned.logistics ? 0 : p.cleaned.wordsAfter), 0);

const out: string[] = [
  '# Clean preview',
  '',
  `${previews.length} notes · ${wordsBefore.toLocaleString()} → ${wordsAfter.toLocaleString()} words (${pct(wordsBefore, wordsAfter)}% removed, counting emoji/markdown noise)`,
  `${logistics.length} excluded as logistics · ${touched.length} had conversation blocks dropped · ${heavy.length} lose over half their words`,
  provisional.length > 0 ? `${provisional.length} fell back to the pattern pass (the model could not be reached for them).` : '',
  '',
  'To keep a note exactly as written (formatting cleanup only), add `resurface: keep-all` to its frontmatter.',
  '',
];

out.push(`## Excluded as logistics (${logistics.length})`, '');
for (const p of logistics) out.push(`- ${p.file} — ${p.cleaned.wordsBefore} words`);

out.push('', `## Losing over half their words (${heavy.length}) — check these first`, '');
for (const p of heavy.sort((a, b) => pct(b.cleaned.wordsBefore, b.cleaned.wordsAfter) - pct(a.cleaned.wordsBefore, a.cleaned.wordsAfter))) {
  out.push(`- ${p.file} — ${p.cleaned.wordsBefore} → ${p.cleaned.wordsAfter} words (−${pct(p.cleaned.wordsBefore, p.cleaned.wordsAfter)}%)`);
}

out.push('', `## Every note with dropped blocks (${touched.length})`, '');
for (const p of touched) {
  out.push(`### ${p.file}`, `${p.cleaned.wordsBefore} → ${p.cleaned.wordsAfter} words`, '');
  for (const removal of p.cleaned.removed) {
    out.push(`- **${removal.kind}**`, quote(removal.text.length > 400 ? `${removal.text.slice(0, 400)}…` : removal.text), '');
  }
}

mkdirSync(dirname(REPORT), { recursive: true });
writeFileSync(REPORT, out.join('\n'));

if (APPLY) {
  const rewritten = applied.filter((r) => r.rewritten);
  const lost = applied.filter((r) => r.itemsLost > 0);
  const kept = applied.filter((r) => r.keptForItems);
  console.log(`\n  Applied: ${rewritten.length} notes rewritten.`);
  if (kept.length > 0) console.log(`  Kept despite looking like logistics (you promoted something from them): ${kept.map((r) => r.title).join(', ')}`);
  if (lost.length > 0) console.log(`  Promoted items that did not survive the rewrite: ${lost.map((r) => `${r.title} (${r.itemsLost})`).join(', ')}`);
}

console.log(`\n  ${logistics.length} logistics notes · ${touched.length} notes with dropped blocks · ${heavy.length} losing over half`);
console.log(`  Report: ${REPORT}\n`);
