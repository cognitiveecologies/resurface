import { DatabaseSync, backup } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * `npm run backup`
 *
 * 5,981 sources, 8,308 passages, and every one of their locally computed
 * embeddings live in one SQLite file. Recomputing them is hours of work, so
 * this copies it safely — using SQLite's own backup, which is consistent even
 * with the dev server holding the database open mid-write — and keeps the most
 * recent 30.
 *
 * A plain `fs.copyFile` of the bare `.db` would be wrong here: the database is
 * in WAL mode, so recent writes live in `resurface.db-wal` and a copy of the
 * main file alone is torn or empty.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SOURCE = resolve(ROOT, 'data', 'resurface.db');
const BACKUP_DIR = resolve(ROOT, 'backups');
const KEEP = 30;

if (!existsSync(SOURCE)) {
  console.error(`Nothing to back up yet — ${SOURCE} does not exist.`);
  process.exit(1);
}

mkdirSync(BACKUP_DIR, { recursive: true });

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const target = resolve(BACKUP_DIR, `resurface-${stamp}.db`);

// SQLite's own online backup: a consistent snapshot even while the app is
// running and mid-write, and it folds the WAL in, so the result is one
// self-contained file with no sidecars. The destination is passed as an
// argument rather than interpolated into SQL, so a quote or apostrophe in the
// path can't break it.
const db = new DatabaseSync(SOURCE, { readOnly: true });
await backup(db, target);
db.close();

// The copy inherits WAL mode from the source, which would leave `-shm`/`-wal`
// sidecars next to it. Switch the copy to DELETE mode so the backup is truly
// one portable file — nothing else to lose track of when it's moved or
// uploaded elsewhere.
const finalize = new DatabaseSync(target);
finalize.exec('PRAGMA journal_mode = DELETE');
finalize.close();

// Read the snapshot back before trusting it. The failure this script exists to
// prevent is a backup that is silently empty, which you only discover on the
// day you need it.
const check = new DatabaseSync(target, { readOnly: true });
const verdict = check.prepare('PRAGMA quick_check').get() as Record<string, string>;
const passages = check.prepare('SELECT count(*) AS n FROM passages').get() as { n: number };
const sources = check.prepare('SELECT count(*) AS n FROM sources').get() as { n: number };
check.close();

if (Object.values(verdict)[0] !== 'ok') {
  console.error(`Backup at ${target} failed its integrity check — not trusting it.`);
  process.exit(1);
}

const old = readdirSync(BACKUP_DIR)
  .filter((f) => f.startsWith('resurface-') && f.endsWith('.db'))
  .sort()
  .reverse()
  .slice(KEEP);

for (const file of old) unlinkSync(resolve(BACKUP_DIR, file));

const mb = (statSync(target).size / 1_000_000).toFixed(1);
console.log(`Backed up to ${target}`);
console.log(`  ${mb} MB — ${sources.n} sources, ${passages.n} passages, integrity ok.`);
if (old.length > 0) console.log(`Pruned ${old.length} older backup(s); keeping the newest ${KEEP}.`);
