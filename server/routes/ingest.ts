import { Router } from 'express';

import { hasObsidianVault, readwiseToken } from '../config.ts';
import { ingestVault, type IngestResult } from '../ingest/obsidian.ts';
import { ingestReadwise, type ReadwiseIngestResult } from '../ingest/readwise.ts';

export const ingestRouter = Router();

/**
 * A first ingest of a real vault takes minutes, so this is fire-and-poll
 * rather than a request that blocks. The in-flight promise is also the lock:
 * a second POST while one is running joins the existing run instead of
 * starting a competing one, which would double the embedding work and
 * interleave two sets of writes to the same rows.
 */
type IngestState =
  | { status: 'idle'; last: IngestResult | null; error: string | null }
  | { status: 'running'; progress: { file: string; index: number; total: number } | null };

let inFlight: Promise<IngestResult> | null = null;
let progress: { file: string; index: number; total: number } | null = null;
let last: IngestResult | null = null;
let lastError: string | null = null;

function start(): Promise<IngestResult> {
  if (inFlight) return inFlight;
  progress = null;
  lastError = null;

  inFlight = ingestVault((event) => {
    progress = { file: event.file, index: event.index, total: event.total };
  })
    .then((result) => {
      last = result;
      return result;
    })
    .catch((err: Error) => {
      lastError = err.message;
      throw err;
    })
    .finally(() => {
      inFlight = null;
      progress = null;
    });

  return inFlight;
}

ingestRouter.post('/', (_req, res) => {
  if (!hasObsidianVault()) {
    res.status(400).json({
      error: 'No vault configured. Set OBSIDIAN_VAULT_PATH in .env, then restart the server.',
    });
    return;
  }

  // Deliberately not awaited — the client polls /api/ingest for progress.
  start().catch(() => {});
  res.status(202).json({ started: true });
});

ingestRouter.get('/', (_req, res) => {
  const state: IngestState = inFlight
    ? { status: 'running', progress }
    : { status: 'idle', last, error: lastError };
  res.json(state);
});

/* ------------------------------------------------------------------ *
 * Readwise — same fire-and-poll shape, its own lock and state.
 * ------------------------------------------------------------------ */

type ReadwiseState =
  | { status: 'idle'; last: ReadwiseIngestResult | null; error: string | null }
  | { status: 'running'; progress: { book: string; index: number; total: number } | null };

let readwiseInFlight: Promise<ReadwiseIngestResult> | null = null;
let readwiseProgress: { book: string; index: number; total: number } | null = null;
let readwiseLast: ReadwiseIngestResult | null = null;
let readwiseError: string | null = null;

function startReadwise(): Promise<ReadwiseIngestResult> {
  if (readwiseInFlight) return readwiseInFlight;
  readwiseProgress = null;
  readwiseError = null;

  readwiseInFlight = ingestReadwise((event) => {
    readwiseProgress = event;
  })
    .then((result) => {
      readwiseLast = result;
      return result;
    })
    .catch((err: Error) => {
      readwiseError = err.message;
      throw err;
    })
    .finally(() => {
      readwiseInFlight = null;
      readwiseProgress = null;
    });

  return readwiseInFlight;
}

ingestRouter.post('/readwise', (_req, res) => {
  if (!readwiseToken()) {
    res.status(400).json({ error: 'No READWISE_TOKEN configured. Add it to .env, then restart the server.' });
    return;
  }

  startReadwise().catch(() => {});
  res.status(202).json({ started: true });
});

ingestRouter.get('/readwise', (_req, res) => {
  const state: ReadwiseState = readwiseInFlight
    ? { status: 'running', progress: readwiseProgress }
    : { status: 'idle', last: readwiseLast, error: readwiseError };
  res.json(state);
});
