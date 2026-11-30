import { getDb, newId, now, packEmbedding, plain, plainAll, tx, unpackEmbedding } from './db.ts';
import { cosine } from './ingest/embed.ts';
import { newSchedule, type ScheduleFields } from './schedule.ts';
import type { ComputedMetrics } from './speech/metrics.ts';
import type {
  Digest,
  DigestDetail,
  Grade,
  Item,
  ItemState,
  ItemWithPassage,
  LadderDepth,
  Passage,
  PassageWithSource,
  Review,
  SearchHit,
  Session,
  Source,
  SourceOrigin,
  SpeechMetrics,
  TriageCandidate,
  TriageDecision,
  WeeklyTrend,
} from '../shared/types.ts';

/**
 * All query and mutation logic, and all row↔domain mapping. Routes never touch
 * SQL directly.
 */

/* ------------------------------------------------------------------ *
 * Row mapping
 * ------------------------------------------------------------------ */

interface SourceRow {
  id: string;
  origin: SourceOrigin;
  external_id: string;
  title: string;
  author: string | null;
  url: string | null;
  content_hash: string;
  created_at: string;
  ingested_at: string;
  updated_at: string;
}

interface PassageRow {
  id: string;
  source_id: string;
  ord: number;
  text: string;
  heading_path: string | null;
  created_at: string;
}

function toSource(row: SourceRow): Source {
  return {
    id: row.id,
    origin: row.origin,
    externalId: row.external_id,
    title: row.title,
    author: row.author,
    url: row.url,
    contentHash: row.content_hash,
    createdAt: row.created_at,
    ingestedAt: row.ingested_at,
    updatedAt: row.updated_at,
  };
}

function toPassage(row: PassageRow): Passage {
  return {
    id: row.id,
    sourceId: row.source_id,
    ord: row.ord,
    text: row.text,
    headingPath: row.heading_path,
    createdAt: row.created_at,
  };
}

const SOURCE_COLUMNS =
  'id, origin, external_id, title, author, url, content_hash, created_at, ingested_at, updated_at';

/* ------------------------------------------------------------------ *
 * Sources
 * ------------------------------------------------------------------ */

export function getSourceByExternalId(origin: SourceOrigin, externalId: string): Source | null {
  const row = getDb()
    .prepare(`SELECT ${SOURCE_COLUMNS} FROM sources WHERE origin = ? AND external_id = ?`)
    .get(origin, externalId);
  return row ? toSource(plain<SourceRow>(row)) : null;
}

export function listSources(origin?: SourceOrigin): Source[] {
  const db = getDb();
  const rows = origin
    ? db.prepare(`SELECT ${SOURCE_COLUMNS} FROM sources WHERE origin = ? ORDER BY title`).all(origin)
    : db.prepare(`SELECT ${SOURCE_COLUMNS} FROM sources ORDER BY title`).all();
  return plainAll<SourceRow>(rows).map(toSource);
}

export interface UpsertSourceInput {
  origin: SourceOrigin;
  externalId: string;
  title: string;
  author?: string | null;
  url?: string | null;
  contentHash: string;
  createdAt: string;
}

/**
 * Inserts or updates by (origin, externalId). Returns the source and whether
 * its content actually changed — callers use that to skip re-chunking and
 * re-embedding an untouched note, which is what makes a repeat ingest cheap.
 */
export function upsertSource(input: UpsertSourceInput): { source: Source; changed: boolean } {
  const existing = getSourceByExternalId(input.origin, input.externalId);
  const timestamp = now();

  if (existing) {
    if (existing.contentHash === input.contentHash) return { source: existing, changed: false };
    getDb()
      .prepare(
        `UPDATE sources SET title = ?, author = ?, url = ?, content_hash = ?, created_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.title,
        input.author ?? null,
        input.url ?? null,
        input.contentHash,
        input.createdAt,
        timestamp,
        existing.id,
      );
    const source: Source = {
      ...existing,
      title: input.title,
      author: input.author ?? null,
      url: input.url ?? null,
      contentHash: input.contentHash,
      createdAt: input.createdAt,
      updatedAt: timestamp,
    };
    return { source, changed: true };
  }

  const source: Source = {
    id: newId(),
    origin: input.origin,
    externalId: input.externalId,
    title: input.title,
    author: input.author ?? null,
    url: input.url ?? null,
    contentHash: input.contentHash,
    createdAt: input.createdAt,
    ingestedAt: timestamp,
    updatedAt: timestamp,
  };

  getDb()
    .prepare(
      `INSERT INTO sources (${SOURCE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      source.id,
      source.origin,
      source.externalId,
      source.title,
      source.author,
      source.url,
      source.contentHash,
      source.createdAt,
      source.ingestedAt,
      source.updatedAt,
    );

  return { source, changed: true };
}

/* ------------------------------------------------------------------ *
 * Passages
 * ------------------------------------------------------------------ */

export interface PassageInput {
  text: string;
  headingPath: string | null;
  embedding: Float32Array;
}

/**
 * A rewritten passage inherits the old one's dependents (schedule, triage
 * decision, digest history) only if it still says
 * essentially the same thing. Below this, the thing being recalled has
 * changed and the dependents go with the old row.
 */
export const CARRY_OVER_MIN_SIMILARITY = 0.9;

/** Tables that hang off a passage and are worth keeping across a rewrite. */
const PASSAGE_DEPENDENTS = ['items', 'triage_queue', 'digest_passages'] as const;

/**
 * Replaces every passage of a source in one transaction.
 *
 * Rewriting wholesale rather than diffing is deliberate: an edit that shifts a
 * paragraph would make positional diffing produce mostly-false changes, and a
 * partial write here would leave a note half-old and half-new.
 *
 * What a rewrite must not do is silently erase the reader's history. Re-cleaning a
 * note changes its text without changing what it says, and `ON DELETE CASCADE`
 * would take every promoted item's FSRS schedule, every skipped triage
 * decision and the digest history with it. So each old passage that has
 * dependents is matched to its nearest new passage by embedding, and the
 * dependents are re-pointed if the match is close enough
 * (`CARRY_OVER_MIN_SIMILARITY`). A genuine rewrite falls below that and
 * cascades exactly as before — the honest outcome, since what's being
 * recalled has changed.
 */
export function replacePassages(sourceId: string, passages: PassageInput[], createdAt: string): void {
  tx(() => {
    const db = getDb();

    // Highest-rep item first, so if two old passages collapse onto one new one
    // the better-rehearsed schedule is the one that survives.
    const old = plainAll<{ id: string; embedding: Uint8Array | null }>(
      db
        .prepare(
          `SELECT p.id, p.embedding FROM passages p
           LEFT JOIN items i ON i.passage_id = p.id
           WHERE p.source_id = ?
           ORDER BY COALESCE(i.reps, -1) DESC`,
        )
        .all(sourceId),
    );

    // Park the old rows on negative `ord` so the new ones can take 0..n
    // without tripping UNIQUE(source_id, ord).
    db.prepare('UPDATE passages SET ord = -ord - 1 WHERE source_id = ?').run(sourceId);

    const insert = db.prepare(
      `INSERT INTO passages (id, source_id, ord, text, heading_path, embedding, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );

    const inserted = passages.map((passage, ord) => {
      const id = newId();
      insert.run(id, sourceId, ord, passage.text, passage.headingPath, packEmbedding(passage.embedding), createdAt);
      return { id, embedding: passage.embedding };
    });

    if (inserted.length > 0) {
      const hasDependents = PASSAGE_DEPENDENTS.map(
        (table) => db.prepare(`SELECT 1 FROM ${table} WHERE passage_id = ? LIMIT 1`),
      );

      for (const previous of old) {
        if (!previous.embedding) continue;
        if (!hasDependents.some((statement) => statement.get(previous.id))) continue;

        const previousVector = unpackEmbedding(previous.embedding);
        let best: { id: string; score: number } | null = null;
        for (const candidate of inserted) {
          const score = cosine(previousVector, candidate.embedding);
          if (!best || score > best.score) best = { id: candidate.id, score };
        }
        if (!best || best.score < CARRY_OVER_MIN_SIMILARITY) continue;

        // OR IGNORE: a collision with a row already carried onto this passage
        // leaves the loser on the old id, where the final delete cascades it.
        for (const table of PASSAGE_DEPENDENTS) {
          db.prepare(`UPDATE OR IGNORE ${table} SET passage_id = ? WHERE passage_id = ?`).run(best.id, previous.id);
        }
      }
    }

    db.prepare('DELETE FROM passages WHERE source_id = ? AND ord < 0').run(sourceId);
  });
}

export interface StoredPassage {
  id: string;
  ord: number;
  text: string;
  headingPath: string | null;
}

export function passagesForSource(sourceId: string): StoredPassage[] {
  return plainAll<{ id: string; ord: number; text: string; heading_path: string | null }>(
    getDb().prepare('SELECT id, ord, text, heading_path FROM passages WHERE source_id = ? ORDER BY ord').all(sourceId),
  ).map((row) => ({ id: row.id, ord: row.ord, text: row.text, headingPath: row.heading_path }));
}

export function sourceCleanState(sourceId: string): { version: number | null; mode: string | null } {
  const row = getDb().prepare('SELECT clean_version, clean_mode FROM sources WHERE id = ?').get(sourceId) as
    | { clean_version: number | null; clean_mode: string | null }
    | undefined;
  return { version: row?.clean_version ?? null, mode: row?.clean_mode ?? null };
}

export function markSourceCleaned(sourceId: string, version: number, mode: 'ai' | 'det'): void {
  getDb().prepare('UPDATE sources SET clean_version = ?, clean_mode = ? WHERE id = ?').run(version, mode, sourceId);
}

/** Active (unarchived) promoted items hanging off a source's passages. */
export function activeItemCountForSource(sourceId: string): number {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM items i JOIN passages p ON p.id = i.passage_id
       WHERE p.source_id = ? AND i.archived_at IS NULL`,
    )
    .get(sourceId) as { n: number };
  return row.n;
}

/* ------------------------------------------------------------------ *
 * Clean-verdict cache
 * ------------------------------------------------------------------ */

export function getCleanVerdict(textHash: string): string | null {
  const row = getDb().prepare('SELECT verdict_json FROM clean_verdicts WHERE text_hash = ?').get(textHash);
  return row ? (row as { verdict_json: string }).verdict_json : null;
}

export function putCleanVerdict(textHash: string, cleanVersion: number, verdictJson: string): void {
  getDb()
    .prepare(
      `INSERT INTO clean_verdicts (text_hash, clean_version, verdict_json, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(text_hash) DO UPDATE SET verdict_json = excluded.verdict_json`,
    )
    .run(textHash, cleanVersion, verdictJson, now());
}

/**
 * Removes individual passages. A passage the reader promoted into the schedule is
 * never removed here — that is a decision they made, so it is skipped and
 * counted rather than silently cascaded away.
 */
export function deletePassages(ids: string[]): { deleted: number; skippedPromoted: number } {
  return tx(() => {
    const db = getDb();
    let deleted = 0;
    let skippedPromoted = 0;
    for (const id of ids) {
      if (db.prepare('SELECT 1 FROM items WHERE passage_id = ? LIMIT 1').get(id)) { skippedPromoted++; continue; }
      deleted += Number(db.prepare('DELETE FROM passages WHERE id = ?').run(id).changes);
    }
    return { deleted, skippedPromoted };
  });
}

export function countPassages(): number {
  const row = getDb().prepare('SELECT COUNT(*) AS n FROM passages').get();
  return (row as { n: number }).n;
}

export function getPassage(id: string): PassageWithSource | null {
  const row = getDb()
    .prepare(
      `SELECT p.id, p.source_id, p.ord, p.text, p.heading_path, p.created_at,
              s.id AS s_id, s.origin, s.external_id, s.title, s.author, s.url,
              s.content_hash, s.created_at AS s_created_at, s.ingested_at, s.updated_at
       FROM passages p JOIN sources s ON s.id = p.source_id
       WHERE p.id = ?`,
    )
    .get(id);
  if (!row) return null;
  return hydrate(plain<Record<string, unknown>>(row));
}

/** Maps a joined passage+source row back into the two domain objects. */
function hydrate(row: Record<string, unknown>): PassageWithSource {
  return {
    passage: toPassage({
      id: row.id as string,
      source_id: row.source_id as string,
      ord: row.ord as number,
      text: row.text as string,
      heading_path: row.heading_path as string | null,
      created_at: row.created_at as string,
    }),
    source: toSource({
      id: row.s_id as string,
      origin: row.origin as SourceOrigin,
      external_id: row.external_id as string,
      title: row.title as string,
      author: row.author as string | null,
      url: row.url as string | null,
      content_hash: row.content_hash as string,
      created_at: row.s_created_at as string,
      ingested_at: row.ingested_at as string,
      updated_at: row.updated_at as string,
    }),
  };
}

/* ------------------------------------------------------------------ *
 * The curated feed
 * ------------------------------------------------------------------ */

/**
 * Everything ingested from Mind Garden carries this `external_id` prefix, with
 * origin `upload` (the `sources.origin` CHECK from migration 001 can't take a
 * new value without rebuilding the table, which cascades into passages).
 */
export const MIND_GARDEN_PREFIX = 'mindgarden:';
export const MIND_GARDEN_OWN_PREFIX = 'mindgarden:mine:';
export const MIND_GARDEN_QUOTE_PREFIX = 'mindgarden:quote:';

/**
 * The surfaced feed: what the digest and triage may *show*, once Mind Garden has
 * been ingested — its `idea` quotes, nothing else. Older Obsidian/Readwise
 * passages stay in the database (and anything already promoted keeps drilling)
 * but are no longer offered, which is what stops pasted-AI text coming back.
 * Their own brain dumps (`mindgarden:mine:`) are stored too, but are deliberately
 * outside this: they inform the themes (`ownWritingThreads`) and are never
 * offered back as material. Needs `sources` aliased as `s`.
 */
export const CURATED_WHERE = `(s.origin = 'upload' AND s.external_id LIKE '${MIND_GARDEN_QUOTE_PREFIX}%')`;

/** Whether any Mind Garden material is stored — callers fall back to everything if not. */
export function hasCuratedPassages(): boolean {
  const row = getDb()
    .prepare(
      `SELECT 1 FROM passages p JOIN sources s ON s.id = p.source_id WHERE ${CURATED_WHERE} LIMIT 1`,
    )
    .get();
  return row !== undefined;
}

/* ------------------------------------------------------------------ *
 * Semantic search
 * ------------------------------------------------------------------ */

export interface SearchOptions {
  limit?: number;
  /** Exclude passages created after this ISO date — the digest's age floor. */
  createdBefore?: string;
  /** Passage ids to leave out, e.g. things surfaced recently. */
  exclude?: Set<string>;
  /** Drop hits below this cosine score rather than padding the list with noise. */
  minScore?: number;
  /** Only passages from the Mind Garden feed (see `CURATED_WHERE`). */
  curatedOnly?: boolean;
}

/**
 * Brute-force cosine over every stored embedding.
 *
 * Rows are streamed and only the running top-K is retained, so memory stays
 * flat rather than holding every 384-float vector at once. At personal scale
 * (tens of thousands of passages) this is a few milliseconds and a vector
 * index would be premature — but it is linear, so this is the function to
 * revisit first if the corpus ever gets genuinely large.
 */
export function searchPassages(queryVector: Float32Array, options: SearchOptions = {}): SearchHit[] {
  const limit = options.limit ?? 12;
  const minScore = options.minScore ?? 0;

  const conditions: string[] = ['p.embedding IS NOT NULL'];
  const params: unknown[] = [];
  if (options.curatedOnly) conditions.push(CURATED_WHERE);
  if (options.createdBefore) {
    conditions.push('p.created_at < ?');
    params.push(options.createdBefore);
  }

  const statement = getDb().prepare(
    `SELECT p.id, p.source_id, p.ord, p.text, p.heading_path, p.created_at, p.embedding,
            s.id AS s_id, s.origin, s.external_id, s.title, s.author, s.url,
            s.content_hash, s.created_at AS s_created_at, s.ingested_at, s.updated_at
     FROM passages p JOIN sources s ON s.id = p.source_id
     WHERE ${conditions.join(' AND ')}`,
  );

  const top: SearchHit[] = [];

  for (const raw of statement.iterate(...(params as never[]))) {
    const row = plain<Record<string, unknown>>(raw);
    if (options.exclude?.has(row.id as string)) continue;

    const score = cosine(queryVector, unpackEmbedding(row.embedding as Uint8Array));
    if (score < minScore) continue;
    if (top.length === limit && score <= top[top.length - 1].score) continue;

    const hit: SearchHit = { ...hydrate(row), score };
    const at = top.findIndex((existing) => existing.score < score);
    if (at === -1) top.push(hit);
    else top.splice(at, 0, hit);
    if (top.length > limit) top.pop();
  }

  return top;
}

/** Every embedding for a set of passages — used to build the digest's seed. */
export function getEmbeddings(passageIds: string[]): Float32Array[] {
  if (passageIds.length === 0) return [];
  const placeholders = passageIds.map(() => '?').join(', ');
  const rows = getDb()
    .prepare(`SELECT embedding FROM passages WHERE id IN (${placeholders}) AND embedding IS NOT NULL`)
    .all(...passageIds);
  return rows.map((row) => unpackEmbedding(plain<{ embedding: Uint8Array }>(row).embedding));
}

/* ------------------------------------------------------------------ *
 * Digest
 * ------------------------------------------------------------------ */

/**
 * Passages created in the last `days` — the proxy for "what the reader has been
 * thinking about lately", used to build the digest's seed vector.
 */
export function recentSeedPassageIds(days = 7, limit = 200, curatedOnly = false): string[] {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = getDb()
    .prepare(
      `SELECT p.id FROM passages p JOIN sources s ON s.id = p.source_id
       WHERE p.created_at >= ? ${curatedOnly ? `AND ${CURATED_WHERE}` : ''}
       ORDER BY p.created_at DESC LIMIT ?`,
    )
    .all(since, limit);
  return plainAll<{ id: string }>(rows).map((r) => r.id);
}

/** embedding by passage id — `searchPassages` doesn't return vectors. */
export function getEmbeddingMap(passageIds: string[]): Map<string, Float32Array> {
  const out = new Map<string, Float32Array>();
  if (passageIds.length === 0) return out;
  const placeholders = passageIds.map(() => '?').join(', ');
  const rows = plainAll<{ id: string; embedding: Uint8Array }>(
    getDb().prepare(`SELECT id, embedding FROM passages WHERE id IN (${placeholders}) AND embedding IS NOT NULL`).all(...passageIds),
  );
  for (const row of rows) out.set(row.id, unpackEmbedding(row.embedding));
  return out;
}

/** Every vector of their own writing — what a candidate is compared to, to judge how new it is. */
export function writingEmbeddings(): Float32Array[] {
  return plainAll<{ embedding: Uint8Array }>(
    getDb()
      .prepare(
        `SELECT p.embedding FROM passages p JOIN sources s ON s.id = p.source_id
         WHERE s.origin = 'upload' AND s.external_id LIKE '${MIND_GARDEN_OWN_PREFIX}%' AND p.embedding IS NOT NULL`,
      )
      .all(),
  ).map((r) => unpackEmbedding(r.embedding));
}

/** Ids of every quote that may be shown and isn't on cooldown — the pool a "random" day draws from. */
export function eligibleQuoteIds(exclude: Set<string>): string[] {
  return plainAll<{ id: string }>(
    getDb()
      .prepare(
        `SELECT p.id FROM passages p JOIN sources s ON s.id = p.source_id
         WHERE ${CURATED_WHERE} AND p.embedding IS NOT NULL ORDER BY p.id`,
      )
      .all(),
  )
    .map((r) => r.id)
    .filter((id) => !exclude.has(id));
}

/** What the last few digests were anchored on, newest first. */
export function recentAnchors(limit = 14): { kind: string; ref: string }[] {
  return plainAll<{ anchor_kind: string; anchor_ref: string }>(
    getDb()
      .prepare(`SELECT anchor_kind, anchor_ref FROM digests WHERE anchor_kind IS NOT NULL ORDER BY date DESC LIMIT ?`)
      .all(limit),
  ).map((r) => ({ kind: r.anchor_kind, ref: r.anchor_ref }));
}

/** Titles of recent themes, so a new one doesn't restate them. */
export function recentThemeTitles(limit = 30): string[] {
  return plainAll<{ theme_title: string }>(
    getDb().prepare(`SELECT theme_title FROM digests ORDER BY date DESC LIMIT ?`).all(limit),
  ).map((r) => r.theme_title);
}

export interface WritingThread {
  sourceId: string;
  title: string;
  passageIds: string[];
  texts: string[];
}

/**
 * Their brain dumps from Mind Garden, one thread per note, in a stable order. They
 * are never shown back to them: the digest uses one a day as the seed that finds
 * related reading, and as context for what the theme should speak to.
 */
export function ownWritingThreads(): WritingThread[] {
  const rows = plainAll<{ source_id: string; title: string; id: string; text: string }>(
    getDb()
      .prepare(
        `SELECT s.id AS source_id, s.title, p.id, p.text FROM passages p JOIN sources s ON s.id = p.source_id
         WHERE s.origin = 'upload' AND s.external_id LIKE '${MIND_GARDEN_OWN_PREFIX}%' AND p.embedding IS NOT NULL
         ORDER BY s.external_id, p.ord`,
      )
      .all(),
  );
  const threads: WritingThread[] = [];
  for (const row of rows) {
    let thread = threads[threads.length - 1];
    if (!thread || thread.sourceId !== row.source_id) {
      thread = { sourceId: row.source_id, title: row.title, passageIds: [], texts: [] };
      threads.push(thread);
    }
    thread.passageIds.push(row.id);
    thread.texts.push(row.text);
  }
  return threads;
}

/**
 * Passages already shown in a digest within `days` — excluded so the same
 * resurfaced thing doesn't repeat every morning. Read from `digest_passages`
 * joined to `digests.date` rather than a separate cooldown table, since the
 * digest history already records exactly this.
 */
export function recentlySurfacedPassageIds(days = 30): Set<string> {
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT dp.passage_id FROM digest_passages dp
       JOIN digests d ON d.id = dp.digest_id
       WHERE d.date >= ?`,
    )
    .all(since);
  return new Set(plainAll<{ passage_id: string }>(rows).map((r) => r.passage_id));
}

interface DigestRow {
  id: string;
  date: string;
  theme_title: string;
  theme_note: string | null;
  created_at: string;
}

function toDigest(row: DigestRow): Digest {
  return { id: row.id, date: row.date, themeTitle: row.theme_title, themeNote: row.theme_note, createdAt: row.created_at };
}

export function getDigestByDate(date: string): DigestDetail | null {
  const row = getDb()
    .prepare('SELECT id, date, theme_title, theme_note, created_at FROM digests WHERE date = ?')
    .get(date);
  if (!row) return null;

  const digest = toDigest(plain<DigestRow>(row));

  const entries = getDb()
    .prepare(
      `SELECT dp.reason, ${JOIN_PASSAGE_SOURCE}
       FROM digest_passages dp
       JOIN passages p ON p.id = dp.passage_id
       JOIN sources s ON s.id = p.source_id
       WHERE dp.digest_id = ?
       ORDER BY dp.ord`,
    )
    .all(digest.id);

  return {
    digest,
    entries: plainAll<Record<string, unknown>>(entries).map((row) => ({
      ...hydrate(row),
      reason: row.reason as string | null,
    })),
  };
}

export interface CreateDigestInput {
  /** What anchored the theme — see migration 008. */
  anchorKind?: string | null;
  anchorRef?: string | null;
  date: string;
  themeTitle: string;
  themeNote: string | null;
  entries: { passageId: string; reason: string | null }[];
}

/** Removes a stored digest; its entries go with it (`ON DELETE CASCADE`). */
export function deleteDigestByDate(date: string): boolean {
  return getDb().prepare('DELETE FROM digests WHERE date = ?').run(date).changes > 0;
}

/**
 * One digest per date, enforced by the `digests.date` UNIQUE constraint — a
 * second call for a day that already has one returns the existing digest
 * unchanged, so today's theme can't shuffle out from under a page reload.
 */
export function createDigest(input: CreateDigestInput): DigestDetail {
  return tx(() => {
    const existing = getDigestByDate(input.date);
    if (existing) return existing;

    const db = getDb();
    const id = newId();
    const createdAt = now();

    db.prepare(
      `INSERT INTO digests (id, date, theme_title, theme_note, created_at, anchor_kind, anchor_ref)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.date, input.themeTitle, input.themeNote, createdAt, input.anchorKind ?? null, input.anchorRef ?? null);

    const insert = db.prepare(
      'INSERT INTO digest_passages (digest_id, passage_id, ord, reason) VALUES (?, ?, ?, ?)',
    );
    input.entries.forEach((entry, ord) => insert.run(id, entry.passageId, ord, entry.reason));

    return getDigestByDate(input.date)!;
  });
}

/* ------------------------------------------------------------------ *
 * Triage
 * ------------------------------------------------------------------ */

const JOIN_PASSAGE_SOURCE = `
  p.id, p.source_id, p.ord, p.text, p.heading_path, p.created_at,
  s.id AS s_id, s.origin, s.external_id, s.title, s.author, s.url,
  s.content_hash, s.created_at AS s_created_at, s.ingested_at, s.updated_at
`;

/**
 * Offers up to `limit` passages that have never been triaged.
 *
 * Oldest first, because the point of the app is material that has had time to
 * decay — and a first ingest of a whole vault would otherwise put the most
 * recently written note at the front of the queue, which is the one thing
 * the reader definitely hasn't forgotten.
 *
 * Rows are recorded as surfaced so the same handful is offered until decided,
 * rather than reshuffling on every visit.
 */
export function surfaceTriageCandidates(limit = 5, curatedOnly = false): TriageCandidate[] {
  return tx(() => {
    const db = getDb();

    const pending = db
      .prepare(
        `SELECT ${JOIN_PASSAGE_SOURCE}, t.surfaced_at
         FROM triage_queue t
         JOIN passages p ON p.id = t.passage_id
         JOIN sources s ON s.id = p.source_id
         WHERE t.decided_at IS NULL ${curatedOnly ? `AND ${CURATED_WHERE}` : ''}
         ORDER BY t.surfaced_at
         LIMIT ?`,
      )
      .all(limit);

    const candidates = plainAll<Record<string, unknown>>(pending).map(toCandidate);
    if (candidates.length >= limit) return candidates;

    const fresh = db
      .prepare(
        `SELECT ${JOIN_PASSAGE_SOURCE}
         FROM passages p
         JOIN sources s ON s.id = p.source_id
         WHERE p.id NOT IN (SELECT passage_id FROM triage_queue)
           AND p.id NOT IN (SELECT passage_id FROM items)
           ${curatedOnly ? `AND ${CURATED_WHERE}` : ''}
         ORDER BY p.created_at
         LIMIT ?`,
      )
      .all(limit - candidates.length);

    const surfacedAt = now();
    const insert = db.prepare(
      'INSERT INTO triage_queue (passage_id, surfaced_at) VALUES (?, ?)',
    );

    for (const raw of plainAll<Record<string, unknown>>(fresh)) {
      insert.run(raw.id as string, surfacedAt);
      candidates.push({ ...hydrate(raw), surfacedAt });
    }

    return candidates;
  });
}

function toCandidate(row: Record<string, unknown>): TriageCandidate {
  return { ...hydrate(row), surfacedAt: row.surfaced_at as string };
}

/**
 * Records a triage decision. A skipped passage keeps its row rather than being
 * deleted, so it is never offered again — the whole point of triage is that
 * saying no to something is permanent enough to be worth doing.
 */
export function decideTriage(passageId: string, decision: TriageDecision): void {
  getDb()
    .prepare('UPDATE triage_queue SET decided_at = ?, decision = ? WHERE passage_id = ?')
    .run(now(), decision, passageId);
}

/* ------------------------------------------------------------------ *
 * Items
 * ------------------------------------------------------------------ */

interface ItemRow {
  id: string;
  passage_id: string;
  cue: string;
  key_points: string | null;
  created_at: string;
  archived_at: string | null;
  due: string;
  stability: number;
  difficulty: number;
  elapsed_days: number;
  scheduled_days: number;
  learning_steps: number;
  reps: number;
  lapses: number;
  state: ItemState;
  last_review: string | null;
}

const ITEM_COLUMNS =
  'id, passage_id, cue, key_points, created_at, archived_at, due, stability, difficulty, ' +
  'elapsed_days, scheduled_days, learning_steps, reps, lapses, state, last_review';

function toItem(row: ItemRow): Item {
  return {
    id: row.id,
    passageId: row.passage_id,
    cue: row.cue,
    createdAt: row.created_at,
    archivedAt: row.archived_at,
    due: row.due,
    stability: row.stability,
    difficulty: row.difficulty,
    elapsedDays: row.elapsed_days,
    scheduledDays: row.scheduled_days,
    learningSteps: row.learning_steps,
    reps: row.reps,
    lapses: row.lapses,
    state: row.state,
    lastReview: row.last_review,
  };
}

/** Key points live beside the item but never travel to the client mid-drill. */
export function getKeyPoints(itemId: string): string[] {
  const row = getDb().prepare('SELECT key_points FROM items WHERE id = ?').get(itemId);
  if (!row) return [];
  const raw = plain<{ key_points: string | null }>(row).key_points;
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as string[]) : [];
  } catch {
    return [];
  }
}

export interface PromoteInput {
  passageId: string;
  cue: string;
  keyPoints: string[];
}

/**
 * Promotes a passage into the schedule. Idempotent on `passage_id` — a double
 * submit returns the existing item rather than creating a rival schedule for
 * the same text.
 */
export function promote(input: PromoteInput): Item {
  return tx(() => {
    const db = getDb();

    const existing = db
      .prepare(`SELECT ${ITEM_COLUMNS} FROM items WHERE passage_id = ?`)
      .get(input.passageId);
    if (existing) {
      decideTriage(input.passageId, 'promote');
      return toItem(plain<ItemRow>(existing));
    }

    const schedule = newSchedule();
    const item: Item = {
      id: newId(),
      passageId: input.passageId,
      cue: input.cue,
      createdAt: now(),
      archivedAt: null,
      ...schedule,
    };

    db.prepare(
      `INSERT INTO items (${ITEM_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      item.id,
      item.passageId,
      item.cue,
      JSON.stringify(input.keyPoints),
      item.createdAt,
      item.archivedAt,
      item.due,
      item.stability,
      item.difficulty,
      item.elapsedDays,
      item.scheduledDays,
      item.learningSteps,
      item.reps,
      item.lapses,
      item.state,
      item.lastReview,
    );

    decideTriage(input.passageId, 'promote');
    return item;
  });
}

export function getItem(id: string): ItemWithPassage | null {
  const row = getDb()
    .prepare(
      `SELECT i.id AS i_id, i.passage_id, i.cue, i.created_at AS i_created_at, i.archived_at,
              i.due, i.stability, i.difficulty, i.elapsed_days, i.scheduled_days,
              i.learning_steps, i.reps, i.lapses, i.state, i.last_review,
              ${JOIN_PASSAGE_SOURCE}
       FROM items i
       JOIN passages p ON p.id = i.passage_id
       JOIN sources s ON s.id = p.source_id
       WHERE i.id = ?`,
    )
    .get(id);
  if (!row) return null;
  return hydrateItem(plain<Record<string, unknown>>(row));
}

function hydrateItem(row: Record<string, unknown>): ItemWithPassage {
  return {
    ...hydrate(row),
    item: toItem({
      id: row.i_id as string,
      passage_id: row.passage_id as string,
      cue: row.cue as string,
      key_points: null,
      created_at: row.i_created_at as string,
      archived_at: row.archived_at as string | null,
      due: row.due as string,
      stability: row.stability as number,
      difficulty: row.difficulty as number,
      elapsed_days: row.elapsed_days as number,
      scheduled_days: row.scheduled_days as number,
      learning_steps: row.learning_steps as number,
      reps: row.reps as number,
      lapses: row.lapses as number,
      state: row.state as ItemState,
      last_review: row.last_review as string | null,
    }),
  };
}

/**
 * Items whose due date has passed, most overdue first.
 *
 * Deliberately returns a plain list with no count exposed above it — the
 * selector in `select/drill.ts` takes what fits the minute budget and the rest
 * is simply not today's problem. Nothing in the app ever renders how many were
 * left behind.
 */
export function dueItems(asOf: string = now(), limit = 100): ItemWithPassage[] {
  const rows = getDb()
    .prepare(
      `SELECT i.id AS i_id, i.passage_id, i.cue, i.created_at AS i_created_at, i.archived_at,
              i.due, i.stability, i.difficulty, i.elapsed_days, i.scheduled_days,
              i.learning_steps, i.reps, i.lapses, i.state, i.last_review,
              ${JOIN_PASSAGE_SOURCE}
       FROM items i
       JOIN passages p ON p.id = i.passage_id
       JOIN sources s ON s.id = p.source_id
       WHERE i.archived_at IS NULL AND i.due <= ?
       ORDER BY i.due
       LIMIT ?`,
    )
    .all(asOf, limit);
  return plainAll<Record<string, unknown>>(rows).map(hydrateItem);
}

export function applyScheduleToItem(itemId: string, schedule: ScheduleFields): void {
  getDb()
    .prepare(
      `UPDATE items SET due = ?, stability = ?, difficulty = ?, elapsed_days = ?,
              scheduled_days = ?, learning_steps = ?, reps = ?, lapses = ?, state = ?, last_review = ?
       WHERE id = ?`,
    )
    .run(
      schedule.due,
      schedule.stability,
      schedule.difficulty,
      schedule.elapsedDays,
      schedule.scheduledDays,
      schedule.learningSteps,
      schedule.reps,
      schedule.lapses,
      schedule.state,
      schedule.lastReview,
      itemId,
    );
}

export function archiveItem(itemId: string): void {
  getDb().prepare('UPDATE items SET archived_at = ? WHERE id = ?').run(now(), itemId);
}

/* ------------------------------------------------------------------ *
 * Sessions and reviews
 * ------------------------------------------------------------------ */

interface SessionRow {
  id: string;
  started_at: string;
  ended_at: string | null;
  budget_minutes: number;
  summary: string | null;
}

function toSession(row: SessionRow): Session {
  return {
    id: row.id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    budgetMinutes: row.budget_minutes,
    summary: row.summary,
  };
}

export function startSession(budgetMinutes: number): Session {
  const session: Session = {
    id: newId(),
    startedAt: now(),
    endedAt: null,
    budgetMinutes,
    summary: null,
  };
  getDb()
    .prepare('INSERT INTO sessions (id, started_at, ended_at, budget_minutes, summary) VALUES (?, ?, ?, ?, ?)')
    .run(session.id, session.startedAt, null, budgetMinutes, null);
  return session;
}

export function getSession(id: string): Session | null {
  const row = getDb()
    .prepare('SELECT id, started_at, ended_at, budget_minutes, summary FROM sessions WHERE id = ?')
    .get(id);
  return row ? toSession(plain<SessionRow>(row)) : null;
}

export function endSession(id: string, summary: string | null): Session | null {
  getDb().prepare('UPDATE sessions SET ended_at = ?, summary = ? WHERE id = ?').run(now(), summary, id);
  return getSession(id);
}

/**
 * Drill sittings since a moment, with how many answers were given and for how
 * long — read by another app (a study planner, say) that sent the reader off to drill
 * here and wants to know how it went. Additive: nothing in this app calls it.
 */
export function sessionsSince(since: string): {
  id: string; startedAt: string; endedAt: string | null; budgetMinutes: number;
  reviews: number; speakingMs: number;
}[] {
  const rows = getDb().prepare(`SELECT s.id, s.started_at, s.ended_at, s.budget_minutes,
      COUNT(r.id) AS reviews, COALESCE(SUM(r.duration_ms), 0) AS speaking_ms
    FROM sessions s LEFT JOIN reviews r ON r.session_id = s.id
    WHERE s.started_at >= ?
    GROUP BY s.id ORDER BY s.started_at`).all(since) as {
      id: string; started_at: string; ended_at: string | null; budget_minutes: number;
      reviews: number; speaking_ms: number;
    }[];
  return rows.map((r) => ({
    id: r.id, startedAt: r.started_at, endedAt: r.ended_at, budgetMinutes: r.budget_minutes,
    reviews: r.reviews, speakingMs: r.speaking_ms,
  }));
}

interface ReviewRow {
  id: string;
  item_id: string;
  session_id: string;
  reviewed_at: string;
  ladder_depth: LadderDepth;
  self_grade: Grade;
  ai_coverage: number | null;
  key_points_total: number | null;
  key_points_hit: number | null;
  transcript: string | null;
  audio_path: string | null;
  duration_ms: number | null;
}

function toReview(row: ReviewRow): Review {
  return {
    id: row.id,
    itemId: row.item_id,
    sessionId: row.session_id,
    reviewedAt: row.reviewed_at,
    ladderDepth: row.ladder_depth,
    selfGrade: row.self_grade,
    aiCoverage: row.ai_coverage,
    keyPointsTotal: row.key_points_total,
    keyPointsHit: row.key_points_hit,
    transcript: row.transcript,
    audioPath: row.audio_path,
    durationMs: row.duration_ms,
  };
}

export interface RecordReviewInput {
  itemId: string;
  sessionId: string;
  ladderDepth: LadderDepth;
  selfGrade: Grade;
  aiCoverage?: number | null;
  keyPointsTotal?: number | null;
  keyPointsHit?: number | null;
  transcript?: string | null;
  audioPath?: string | null;
  durationMs?: number | null;
}

/** Append-only: there is deliberately no update or delete for a review. */
export function recordReview(input: RecordReviewInput): Review {
  const review: Review = {
    id: newId(),
    itemId: input.itemId,
    sessionId: input.sessionId,
    reviewedAt: now(),
    ladderDepth: input.ladderDepth,
    selfGrade: input.selfGrade,
    aiCoverage: input.aiCoverage ?? null,
    keyPointsTotal: input.keyPointsTotal ?? null,
    keyPointsHit: input.keyPointsHit ?? null,
    transcript: input.transcript ?? null,
    audioPath: input.audioPath ?? null,
    durationMs: input.durationMs ?? null,
  };

  getDb()
    .prepare(
      `INSERT INTO reviews (id, item_id, session_id, reviewed_at, ladder_depth, self_grade,
                            ai_coverage, key_points_total, key_points_hit, transcript,
                            audio_path, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      review.id,
      review.itemId,
      review.sessionId,
      review.reviewedAt,
      review.ladderDepth,
      review.selfGrade,
      review.aiCoverage,
      review.keyPointsTotal,
      review.keyPointsHit,
      review.transcript,
      review.audioPath,
      review.durationMs,
    );

  return review;
}

export function reviewsForSession(sessionId: string): Review[] {
  const rows = getDb()
    .prepare(
      `SELECT id, item_id, session_id, reviewed_at, ladder_depth, self_grade, ai_coverage,
              key_points_total, key_points_hit, transcript, audio_path, duration_ms
       FROM reviews WHERE session_id = ? ORDER BY reviewed_at`,
    )
    .all(sessionId);
  return plainAll<ReviewRow>(rows).map(toReview);
}

/* ------------------------------------------------------------------ *
 * Speech metrics
 * ------------------------------------------------------------------ */

interface SpeechMetricsRow {
  review_id: string;
  word_count: number;
  duration_ms: number;
  wpm: number;
  filler_count: number;
  filler_rate: number;
  hedge_count: number;
  hedge_rate: number;
  midclause_pauses: number;
  longest_pause_ms: number;
  shape_score: number | null;
}

function toSpeechMetrics(row: SpeechMetricsRow): SpeechMetrics {
  return {
    reviewId: row.review_id,
    wordCount: row.word_count,
    durationMs: row.duration_ms,
    wpm: row.wpm,
    fillerCount: row.filler_count,
    fillerRate: row.filler_rate,
    hedgeCount: row.hedge_count,
    hedgeRate: row.hedge_rate,
    midclausePauses: row.midclause_pauses,
    longestPauseMs: row.longest_pause_ms,
    shapeScore: row.shape_score,
  };
}

/**
 * One row per spoken review. `reviewId` is the primary key, so this can only
 * ever be inserted once per review — matching the append-only discipline of
 * `reviews` itself: a review's numbers, once recorded, are not revised.
 */
export function recordSpeechMetrics(
  reviewId: string,
  metrics: ComputedMetrics,
  shapeScore: number | null,
): SpeechMetrics {
  getDb()
    .prepare(
      `INSERT INTO speech_metrics (review_id, word_count, duration_ms, wpm, filler_count,
              filler_rate, hedge_count, hedge_rate, midclause_pauses, longest_pause_ms, shape_score)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      reviewId,
      metrics.wordCount,
      metrics.durationMs,
      metrics.wpm,
      metrics.fillerCount,
      metrics.fillerRate,
      metrics.hedgeCount,
      metrics.hedgeRate,
      metrics.midclausePauses,
      metrics.longestPauseMs,
      shapeScore,
    );

  return { reviewId, ...metrics, shapeScore };
}

/**
 * Applies one shape judgment across every speech_metrics row in a session.
 * Shape — did the answer have a claim, support, and a consequence — is
 * judged once per session read, over everything the reader said, rather than
 * per isolated answer; this is how that one judgment reaches the weekly
 * trend, which averages by row.
 */
export function setShapeScoreForSession(sessionId: string, shapeScore: number): void {
  getDb()
    .prepare(
      `UPDATE speech_metrics SET shape_score = ?
       WHERE review_id IN (SELECT id FROM reviews WHERE session_id = ?)`,
    )
    .run(shapeScore, sessionId);
}

export function speechMetricsForSession(sessionId: string): SpeechMetrics[] {
  const rows = getDb()
    .prepare(
      `SELECT m.review_id, m.word_count, m.duration_ms, m.wpm, m.filler_count, m.filler_rate,
              m.hedge_count, m.hedge_rate, m.midclause_pauses, m.longest_pause_ms, m.shape_score
       FROM speech_metrics m JOIN reviews r ON r.id = m.review_id
       WHERE r.session_id = ?`,
    )
    .all(sessionId);
  return plainAll<SpeechMetricsRow>(rows).map(toSpeechMetrics);
}

/**
 * Weekly aggregates only — the app never shows a single-session speech score,
 * because one 90-second answer is not a stable enough sample to react to.
 * Direction over weeks is the honest unit; a bad Tuesday is not.
 */
export function weeklySpeechTrend(weeks = 10): WeeklyTrend[] {
  const rows = getDb()
    .prepare(
      `SELECT
         date(r.reviewed_at, 'weekday 0', '-6 days') AS week_start,
         COUNT(*) AS review_count,
         AVG(m.wpm) AS wpm,
         SUM(m.filler_count) * 100.0 / NULLIF(SUM(m.word_count), 0) AS filler_rate,
         SUM(m.hedge_count) * 100.0 / NULLIF(SUM(m.word_count), 0) AS hedge_rate,
         AVG(m.midclause_pauses) AS midclause_pauses,
         AVG(m.shape_score) AS shape_score
       FROM speech_metrics m JOIN reviews r ON r.id = m.review_id
       WHERE r.reviewed_at >= date('now', ?)
       GROUP BY week_start
       ORDER BY week_start`,
    )
    .all(`-${weeks * 7} days`);

  return plainAll<{
    week_start: string;
    review_count: number;
    wpm: number;
    filler_rate: number;
    hedge_rate: number;
    midclause_pauses: number;
    shape_score: number | null;
  }>(rows).map((row) => ({
    weekStart: row.week_start,
    reviewCount: row.review_count,
    wpm: Math.round(row.wpm * 10) / 10,
    fillerRate: Math.round(row.filler_rate * 10) / 10,
    hedgeRate: Math.round(row.hedge_rate * 10) / 10,
    midclausePauses: Math.round(row.midclause_pauses * 10) / 10,
    shapeScore: row.shape_score === null ? null : Math.round(row.shape_score * 100) / 100,
  }));
}

/**
 * The rolling median seconds an item actually takes, used to pack a session
 * into its minute budget. Falls back to a minute when there isn't enough
 * history to be worth trusting.
 */
export function medianSecondsPerItem(fallback = 60): number {
  const rows = getDb()
    .prepare(
      `SELECT duration_ms FROM reviews
       WHERE duration_ms IS NOT NULL AND ladder_depth = 1
       ORDER BY reviewed_at DESC LIMIT 30`,
    )
    .all();

  const values = plainAll<{ duration_ms: number }>(rows)
    .map((r) => r.duration_ms / 1000)
    .sort((a, b) => a - b);

  if (values.length < 5) return fallback;
  const mid = Math.floor(values.length / 2);
  return values.length % 2 === 0 ? (values[mid - 1] + values[mid]) / 2 : values[mid];
}
