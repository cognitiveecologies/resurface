import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The only file that touches SQLite directly.
 *
 * Uses Node's built-in `node:sqlite` rather than a native npm package: no
 * compilation step, no postinstall script, nothing that can break on a fresh
 * `npm install` or a Node upgrade. Everything below is plain SQL, so swapping
 * the driver would mean rewriting this file and nothing else.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = resolve(HERE, '..', 'data');
export const AUDIO_DIR = resolve(DATA_DIR, 'audio');

let db: DatabaseSync;

export function getDb(): DatabaseSync {
  if (!db) throw new Error('Database not open. Call openDb() first.');
  return db;
}

export function openDb(file?: string): DatabaseSync {
  const path = file ?? resolve(DATA_DIR, 'resurface.db');
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
    mkdirSync(AUDIO_DIR, { recursive: true });
  }

  db = new DatabaseSync(path);
  // WAL keeps reads fast and survives an ungraceful shutdown; FULL sync means
  // a finished review is on disk before the request returns. `reviews` is a
  // ledger — losing a page of it is not acceptable.
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA foreign_keys = ON');

  migrate(db);
  return db;
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = undefined as unknown as DatabaseSync;
  }
}

/** Ordered, append-only. Never edit a migration that has shipped — add a new one. */
const MIGRATIONS: { name: string; sql: string }[] = [
  {
    name: '001_initial',
    sql: `
      -- One thing read or written. UNIQUE(origin, external_id) is what makes
      -- re-ingesting the same vault idempotent.
      CREATE TABLE sources (
        id           TEXT PRIMARY KEY,
        origin       TEXT NOT NULL CHECK (origin IN ('obsidian','readwise','connections','upload')),
        external_id  TEXT NOT NULL,
        title        TEXT NOT NULL,
        author       TEXT,
        url          TEXT,
        content_hash TEXT NOT NULL,
        -- When the material was made, not when we saw it. The digest's age
        -- floor reads this, so importing an old vault must not make every
        -- note in it look brand new.
        created_at   TEXT NOT NULL,
        ingested_at  TEXT NOT NULL,
        updated_at   TEXT NOT NULL,
        UNIQUE(origin, external_id)
      );
      CREATE INDEX idx_sources_hash ON sources(content_hash);

      -- A chunk of a source: the unit of embedding, resurfacing and recall.
      -- Deleted and rewritten wholesale when a source's content_hash changes.
      CREATE TABLE passages (
        id           TEXT PRIMARY KEY,
        source_id    TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        ord          INTEGER NOT NULL,
        text         TEXT NOT NULL,
        heading_path TEXT,
        -- Float32Array, little-endian. Brute-force cosine over these is
        -- comfortable well past 50k rows, which is far more than one person
        -- writes — a vector index would be premature here.
        embedding    BLOB,
        created_at   TEXT NOT NULL,
        UNIQUE(source_id, ord)
      );
      CREATE INDEX idx_passages_source ON passages(source_id);
      CREATE INDEX idx_passages_created ON passages(created_at);

      -- A passage promoted out of triage into the schedule. Ingesting does
      -- NOT create one of these; that gap is the defence against backlog.
      CREATE TABLE items (
        id             TEXT PRIMARY KEY,
        passage_id     TEXT NOT NULL UNIQUE REFERENCES passages(id) ON DELETE CASCADE,
        cue            TEXT NOT NULL,
        created_at     TEXT NOT NULL,
        archived_at    TEXT,
        -- FSRS state, names matching ts-fsrs' Card so the mapping stays obvious.
        due            TEXT NOT NULL,
        stability      REAL NOT NULL DEFAULT 0,
        difficulty     REAL NOT NULL DEFAULT 0,
        elapsed_days   REAL NOT NULL DEFAULT 0,
        scheduled_days REAL NOT NULL DEFAULT 0,
        reps           INTEGER NOT NULL DEFAULT 0,
        lapses         INTEGER NOT NULL DEFAULT 0,
        state          INTEGER NOT NULL DEFAULT 0 CHECK (state IN (0,1,2,3)),
        last_review    TEXT
      );
      CREATE INDEX idx_items_due ON items(due) WHERE archived_at IS NULL;

      -- One sitting. Bounds the day and groups reviews for the closing read.
      CREATE TABLE sessions (
        id             TEXT PRIMARY KEY,
        started_at     TEXT NOT NULL,
        ended_at       TEXT,
        budget_minutes INTEGER NOT NULL,
        summary        TEXT
      );
      CREATE INDEX idx_sessions_started ON sessions(started_at);

      -- Append-only. Never updated, never deleted — the record of how recall
      -- actually went must not be rewritable by a later change to grading.
      CREATE TABLE reviews (
        id               TEXT PRIMARY KEY,
        item_id          TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        session_id       TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        reviewed_at      TEXT NOT NULL,
        ladder_depth     INTEGER NOT NULL CHECK (ladder_depth IN (1,2,3)),
        self_grade       INTEGER NOT NULL CHECK (self_grade IN (1,2,3,4)),
        -- Stored beside self_grade, never instead of it. The gap between the
        -- two is the calibration signal.
        ai_coverage      REAL,
        key_points_total INTEGER,
        key_points_hit   INTEGER,
        transcript       TEXT,
        audio_path       TEXT,
        duration_ms      INTEGER
      );
      CREATE INDEX idx_reviews_item ON reviews(item_id);
      CREATE INDEX idx_reviews_session ON reviews(session_id);
      CREATE INDEX idx_reviews_at ON reviews(reviewed_at);

      -- Computed from word timings in code, not by the model: these have to be
      -- reproducible and comparable across months.
      CREATE TABLE speech_metrics (
        review_id        TEXT PRIMARY KEY REFERENCES reviews(id) ON DELETE CASCADE,
        word_count       INTEGER NOT NULL,
        duration_ms      INTEGER NOT NULL,
        wpm              REAL NOT NULL,
        filler_count     INTEGER NOT NULL,
        filler_rate      REAL NOT NULL,
        hedge_count      INTEGER NOT NULL,
        hedge_rate       REAL NOT NULL,
        midclause_pauses INTEGER NOT NULL,
        longest_pause_ms INTEGER NOT NULL,
        shape_score      REAL
      );

      CREATE TABLE digests (
        id          TEXT PRIMARY KEY,
        date        TEXT NOT NULL UNIQUE,
        theme_title TEXT NOT NULL,
        theme_note  TEXT,
        created_at  TEXT NOT NULL
      );

      CREATE TABLE digest_passages (
        digest_id  TEXT NOT NULL REFERENCES digests(id) ON DELETE CASCADE,
        passage_id TEXT NOT NULL REFERENCES passages(id) ON DELETE CASCADE,
        ord        INTEGER NOT NULL,
        reason     TEXT,
        PRIMARY KEY (digest_id, passage_id)
      );
      CREATE INDEX idx_digest_passages_passage ON digest_passages(passage_id);

      -- Candidates awaiting a keep-this-fluent decision. A decided row is kept
      -- rather than deleted so a skipped passage is never re-offered.
      CREATE TABLE triage_queue (
        passage_id  TEXT PRIMARY KEY REFERENCES passages(id) ON DELETE CASCADE,
        surfaced_at TEXT NOT NULL,
        decided_at  TEXT,
        decision    TEXT CHECK (decision IN ('promote','skip'))
      );
      CREATE INDEX idx_triage_undecided ON triage_queue(surfaced_at) WHERE decided_at IS NULL;

      -- Idempotency for edges pushed into Connections, so a retry can't create
      -- a second ghost edge for the same thought.
      CREATE TABLE connections_pushed (
        passage_id TEXT NOT NULL REFERENCES passages(id) ON DELETE CASCADE,
        atom_id    TEXT NOT NULL,
        edge_id    TEXT,
        pushed_at  TEXT NOT NULL,
        PRIMARY KEY (passage_id, atom_id)
      );

      CREATE TABLE settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `,
  },
  {
    // FSRS 5.x tracks how far through the learning steps a card is. Without
    // it, a card in Learning restarts its steps on every load and short-
    // interval scheduling silently misbehaves.
    name: '002_learning_steps',
    sql: `ALTER TABLE items ADD COLUMN learning_steps INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    // The key points a good answer would cover, as a JSON string array.
    //
    // Derived once when the passage is promoted, not per review: it halves the
    // AI cost of a drill, and — more importantly — it keeps the cue and the
    // marking scheme *stable*. A cue that is rephrased on every encounter
    // isn't the same memory being tested, so the schedule would be measuring
    // something different each time.
    name: '003_item_key_points',
    sql: `ALTER TABLE items ADD COLUMN key_points TEXT;`,
  },
  {
    // Unused column kept for schema compatibility (an earlier outbox for
    // reporting finished sessions to another app). Migrations are append-only.
    name: '004_life_garden_session_outbox',
    sql: `
      ALTER TABLE sessions ADD COLUMN life_garden_synced_at TEXT;
      UPDATE sessions
      SET life_garden_synced_at = COALESCE(ended_at, started_at)
      WHERE ended_at IS NOT NULL;
    `,
  },
  {
    // Cache of the AI cleaning pass's decisions, keyed by a hash of exactly
    // what the model was shown. Previewing the cleanup and then applying it
    // costs one pass between them, and re-ingesting a note whose text hasn't
    // changed never calls the model again.
    name: '005_clean_verdicts',
    sql: `
      CREATE TABLE clean_verdicts (
        text_hash     TEXT PRIMARY KEY,
        clean_version INTEGER NOT NULL,
        verdict_json  TEXT NOT NULL,
        created_at    TEXT NOT NULL
      );
    `,
  },
  {
    // Which cleaner last produced a source's passages. Lets the backfill that
    // re-cleans already-stored notes (no vault needed) skip what's current and
    // redo notes cleaned only by the no-key fallback.
    name: '006_source_clean_state',
    sql: `
      ALTER TABLE sources ADD COLUMN clean_version INTEGER;
      ALTER TABLE sources ADD COLUMN clean_mode TEXT;
    `,
  },
  {
    // The Connections integration is gone. Its idempotency table (which atom a
    // passage had been pushed as) has no readers or writers left. Migrations
    // 001 stays as shipped — including its `sources.origin` CHECK, which still
    // lists 'connections' but is never written to.
    name: '007_drop_connections_pushed',
    sql: `DROP TABLE IF EXISTS connections_pushed;`,
  },
  {
    // What anchored a day's theme: 'random' (a chance highlight), 'braindump' or
    // 'essay' (a piece of their own writing), with a reference to which. Lets the
    // digest avoid anchoring on the same piece twice in a row. NULL on digests
    // made before this existed, or without Mind Garden.
    name: '008_digest_anchor',
    sql: `
      ALTER TABLE digests ADD COLUMN anchor_kind TEXT;
      ALTER TABLE digests ADD COLUMN anchor_ref TEXT;
    `,
  },
];

function migrate(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS migrations (
      name       TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `);

  const applied = new Set(
    database.prepare('SELECT name FROM migrations').all().map((r) => (r as { name: string }).name),
  );

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.name)) continue;
    database.exec('BEGIN');
    try {
      database.exec(migration.sql);
      database
        .prepare('INSERT INTO migrations (name, applied_at) VALUES (?, ?)')
        .run(migration.name, new Date().toISOString());
      database.exec('COMMIT');
    } catch (err) {
      database.exec('ROLLBACK');
      throw new Error(`Migration ${migration.name} failed: ${(err as Error).message}`);
    }
  }
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/**
 * `node:sqlite` returns null-prototype row objects. Copying them to plain
 * objects keeps spreads, JSON and React predictable.
 */
export function plain<T>(row: unknown): T {
  return { ...(row as object) } as T;
}

export function plainAll<T>(rows: unknown[]): T[] {
  return rows.map((r) => plain<T>(r));
}

/** Runs `fn` in a transaction, rolling back if it throws. */
export function tx<T>(fn: () => T): T {
  const database = getDb();
  database.exec('BEGIN');
  try {
    const result = fn();
    database.exec('COMMIT');
    return result;
  } catch (err) {
    database.exec('ROLLBACK');
    throw err;
  }
}

export function newId(): string {
  return crypto.randomUUID();
}

export function now(): string {
  return new Date().toISOString();
}

export function getSetting(key: string): string | null {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? (row as { value: string }).value : null;
}

export function setSetting(key: string, value: string): void {
  getDb()
    .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value);
}

/* ------------------------------------------------------------------ *
 * Embeddings
 * ------------------------------------------------------------------ */

/** Float32Array → BLOB. Stored little-endian; `node:sqlite` wants a Uint8Array. */
export function packEmbedding(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer.slice(0) as ArrayBuffer);
}

/**
 * BLOB → Float32Array. Copies rather than viewing the row's buffer directly,
 * because the underlying bytes are not guaranteed to outlive the statement.
 */
export function unpackEmbedding(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}
