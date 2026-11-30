import express from 'express';
import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';

import { openDb } from './db.ts';
import {
  deepgramKey,
  hasObsidianVault,
  mindGardenDbPath,
  readwiseToken,
} from './config.ts';
import { ingestMindGarden } from './ingest/mindgarden.ts';
import { digestRouter } from './routes/digest.ts';
import { drillRouter } from './routes/drill.ts';
import { threadRouter } from './routes/thread.ts';
import { hasAi } from './ai/runtime.ts';
import { ingestRouter } from './routes/ingest.ts';
import { libraryRouter } from './routes/library.ts';
import { speechRouter } from './routes/speech.ts';
import { triageRouter } from './routes/triage.ts';
import type { Health } from '../shared/types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
// Deliberately NOT `PORT`: dev harnesses and hosts set that for the *front
// end*, and the API silently binding to the same port is a maddening thing
// to debug.
const PORT = Number(process.env.API_PORT ?? 5378);

openDb();

const app = express();
// Audio blobs arrive as multipart, but pasted text and long passages still
// want real headroom.
app.use(express.json({ limit: '25mb' }));

/* ---------------------------------------------------------------- *
 * API
 * ---------------------------------------------------------------- */

app.use('/api', libraryRouter);
app.use('/api/ingest', ingestRouter);
app.use('/api/triage', triageRouter);
app.use('/api/drill', drillRouter);
app.use('/api/thread', threadRouter);
app.use('/api/speech', speechRouter);
app.use('/api/digest', digestRouter);

app.get('/api/health', async (_req, res) => {
  const health: Health = {
    ok: true,
    anthropic: hasAi(),
    deepgram: Boolean(deepgramKey()),
    readwise: Boolean(readwiseToken()),
    obsidianVault: hasObsidianVault(),
    mindGarden: mindGardenDbPath() !== null,
  };
  res.json(health);
});

/* ---------------------------------------------------------------- *
 * Client
 * ---------------------------------------------------------------- */

const DIST = resolve(ROOT, 'dist');
if (existsSync(DIST)) {
  app.use(express.static(DIST));
  // SPA fallback — anything not an API route renders the app.
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) { next(); return; }
    res.sendFile(resolve(DIST, 'index.html'));
  });
}

/* ---------------------------------------------------------------- *
 * Errors
 * ---------------------------------------------------------------- */

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[error]', err);
  res.status(500).json({ error: err.message });
});

/** The address to open on a phone while it's on the same Wi-Fi. */
function lanAddress(): string | null {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) return address.address;
    }
  }
  return null;
}

const server = app.listen(PORT, '0.0.0.0', () => {
  const lan = lanAddress();
  console.log(`\n  Resurface is up.\n`);
  console.log(`    on this computer http://localhost:${PORT}`);
  if (lan) console.log(`    on your phone http://${lan}:${PORT}   (same Wi-Fi)`);
  if (!existsSync(DIST)) console.log(`\n    dev mode — the UI is served by Vite on :5373`);
  if (mindGardenDbPath()) startMindGardenSync();
  console.log('');
});

/**
 * Without this, a second copy of the app dies quietly into a log and the UI
 * silently talks to the older server instead — which looks exactly like
 * your changes not taking effect.
 */
server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(
      `\n  Port ${PORT} is already in use — Resurface is probably already running.\n` +
        `  Close the other copy, or start this one with a different port:\n\n` +
        `      API_PORT=5379 npm run dev\n`,
    );
    process.exit(1);
  }
  throw err;
});

/**
 * Keeps Resurface's feed in step with Mind Garden: once at startup, then every
 * six hours. A full rescan by content hash, so an unchanged garden costs a read
 * and nothing else. Failures are logged, never fatal — the digest still works
 * from whatever was ingested last.
 */
function startMindGardenSync(): void {
  const run = () =>
    ingestMindGarden()
      .then((r) => console.log(`  Mind Garden: ${r.sourcesChanged} new or changed, ${r.skipped} unchanged.`))
      .catch((err: Error) => console.warn(`  Mind Garden sync failed: ${err.message}`));
  void run();
  setInterval(run, 6 * 3_600_000).unref();
}
