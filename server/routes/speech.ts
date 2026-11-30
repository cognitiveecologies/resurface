import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';

import { AUDIO_DIR } from '../db.ts';
import { computeMetrics } from '../speech/metrics.ts';
import { hasTranscription, transcribe } from '../speech/transcribe.ts';
import * as store from '../store.ts';
import type { TranscribeResponse, WeeklyTrend } from '../../shared/types.ts';

export const speechRouter = Router();

// Held in memory only long enough to transcribe and write to disk — a
// ten-minute session's audio is a few megabytes at most.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

const metaSchema = z.object({
  durationMs: z.coerce.number().int().min(1).max(10 * 60_000),
});

/**
 * Records a spoken answer. Returns the transcript as text — fed into
 * `/api/drill/answer` exactly like a typed one — plus the metrics computed
 * from it, which the client holds onto until grade time.
 *
 * The metrics are *not* persisted here. A `speech_metrics` row only makes
 * sense attached to a `reviews` row, and a review isn't recorded until
 * grading — so this endpoint is pure computation, and `/api/drill/grade`
 * is what commits the numbers to the ledger.
 */
speechRouter.post('/transcribe', upload.single('audio'), async (req, res, next) => {
  if (!hasTranscription()) {
    res.status(400).json({
      error: 'No transcription configured. Set DEEPGRAM_API_KEY in .env, or type the answer instead.',
    });
    return;
  }

  if (!req.file) { res.status(400).json({ error: 'No audio file' }); return; }

  const parsed = metaSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid metadata', issues: parsed.error.issues });
    return;
  }

  try {
    const result = await transcribe(req.file.buffer);
    if (!result) {
      res.status(502).json({ error: 'Transcription failed.' });
      return;
    }

    // Kept for the rare case a recording is worth listening back to — never
    // required for anything the app computes.
    await mkdir(AUDIO_DIR, { recursive: true });
    const audioPath = `${randomUUID()}.webm`;
    await writeFile(join(AUDIO_DIR, audioPath), req.file.buffer);

    const metrics = computeMetrics(result.words, parsed.data.durationMs);
    const payload: TranscribeResponse & { audioPath: string } = {
      transcript: result.text,
      metrics: { reviewId: '', shapeScore: null, ...metrics },
      audioPath,
    };
    res.json(payload);
  } catch (err) {
    next(err);
  }
});

speechRouter.get('/trend', (req, res) => {
  const weeks = req.query.weeks ? Number(req.query.weeks) : 10;
  const payload: WeeklyTrend[] = store.weeklySpeechTrend(Number.isFinite(weeks) ? weeks : 10);
  res.json(payload);
});
