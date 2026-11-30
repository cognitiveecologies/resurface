import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * `npm run icons`
 *
 * Resizes `assets/icon-source.png` (the app's real artwork) down to every
 * size iOS/Android/the browser tab actually ask for, via macOS's built-in
 * `sips` — no image library dependency, and this is a dev-time-only script
 * so a macOS-only tool is fine here (unlike anything that runs at request
 * time, which has to stay OS-agnostic).
 *
 * Re-run this whenever `assets/icon-source.png` changes.
 */

const ROOT = resolve(import.meta.dirname, '..');
const SOURCE = resolve(ROOT, 'assets', 'icon-source.png');
const OUT_DIR = resolve(ROOT, 'public');

const SIZES = [16, 32, 180, 192, 512] as const;

mkdirSync(OUT_DIR, { recursive: true });

for (const size of SIZES) {
  const outPath = resolve(OUT_DIR, `icon-${size}.png`);
  // -z resamples to an exact height/width rather than fitting within it, so
  // every output is a true square regardless of source aspect quirks.
  execFileSync('sips', ['-z', String(size), String(size), SOURCE, '--out', outPath], {
    stdio: 'pipe',
  });
  console.log(`wrote ${outPath} (${size}x${size})`);
}

console.log('\nIcons regenerated from assets/icon-source.png.');
