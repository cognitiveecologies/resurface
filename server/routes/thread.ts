import { Router } from 'express';
import { z } from 'zod';

import { closeSession, nextQuestion, type Turn } from '../ai/thread.ts';
import { assembleTodayDigest } from '../select/digest.ts';
import * as store from '../store.ts';
import type { DigestDetail, ThreadBeat, ThreadClose, ThreadQuestion, ThreadStart } from '../../shared/types.ts';

/**
 * "Talk it through". Stateless between calls: the client holds the turns so far
 * and sends them back, which keeps a sitting out of the database until it ends
 * (a `sessions` row, so it still counts as a sitting that happened).
 */
export const threadRouter = Router();

/** Minutes. Only the sessions row needs one; this session is paced by three questions, not a clock. */
const NOTIONAL_MINUTES = 10;

const turnSchema = z.object({
  beat: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  question: z.string().min(1).max(2_000),
  answer: z.string().max(20_000),
  metrics: z
    .object({
      wordCount: z.number().int().min(0),
      durationMs: z.number().int().min(0),
      wpm: z.number().min(0),
      fillerCount: z.number().int().min(0),
      hedgeCount: z.number().int().min(0),
      midclausePauses: z.number().int().min(0),
      longestPauseMs: z.number().min(0),
    })
    .optional(),
});

function toQuestion(digest: DigestDetail, beat: ThreadBeat, q: { question: string; quotes: number[] }): ThreadQuestion {
  return { beat, question: q.question, quotes: q.quotes.map((i) => digest.entries[i]) };
}

threadRouter.post('/start', async (_req, res, next) => {
  try {
    const digest = await assembleTodayDigest();
    if (!digest) { res.status(409).json({ error: "There's no theme for today to talk through." }); return; }

    const session = store.startSession(NOTIONAL_MINUTES);
    const first = await nextQuestion(digest, [], 1);
    const payload: ThreadStart = {
      sessionId: session.id,
      themeTitle: digest.digest.themeTitle,
      first: toQuestion(digest, 1, first),
    };
    res.status(201).json(payload);
  } catch (err) {
    next(err);
  }
});

const nextSchema = z.object({
  sessionId: z.string().min(1),
  turns: z.array(turnSchema).min(1).max(2),
});

/** The question that follows the answers so far — beat 2 after one answer, beat 3 after two. */
threadRouter.post('/next', async (req, res, next) => {
  const parsed = nextSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid turns', issues: parsed.error.issues }); return; }
  if (!store.getSession(parsed.data.sessionId)) { res.status(404).json({ error: 'Session not found' }); return; }

  try {
    const digest = await assembleTodayDigest();
    if (!digest) { res.status(409).json({ error: 'Today has no theme.' }); return; }
    const beat = (parsed.data.turns.length + 1) as ThreadBeat;
    const q = await nextQuestion(digest, parsed.data.turns as Turn[], beat);
    res.json(toQuestion(digest, beat, q));
  } catch (err) {
    next(err);
  }
});

const finishSchema = z.object({
  sessionId: z.string().min(1),
  turns: z.array(turnSchema).length(3),
});

threadRouter.post('/finish', async (req, res, next) => {
  const parsed = finishSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid turns', issues: parsed.error.issues }); return; }
  if (!store.getSession(parsed.data.sessionId)) { res.status(404).json({ error: 'Session not found' }); return; }

  try {
    const digest = await assembleTodayDigest();
    if (!digest) { res.status(409).json({ error: 'Today has no theme.' }); return; }

    const { turns, sessionId } = parsed.data;
    const verdict = await closeSession(digest, turns as Turn[]);

    // Pace and fillers are counted in code from the spoken answers, never by the model.
    const spoken = turns.flatMap((t) => (t.metrics ? [t.metrics] : []));
    let speech: ThreadClose['speech'] = null;
    if (spoken.length > 0) {
      const words = spoken.reduce((s, m) => s + m.wordCount, 0) || 1;
      const ms = spoken.reduce((s, m) => s + m.durationMs, 0) || 1;
      const round1 = (n: number) => Math.round(n * 10) / 10;
      speech = {
        wpm: round1(words / (ms / 60_000)),
        fillerRate: round1((spoken.reduce((s, m) => s + m.fillerCount, 0) / words) * 100),
        hedgeRate: round1((spoken.reduce((s, m) => s + m.hedgeCount, 0) / words) * 100),
        midclausePauses: spoken.reduce((s, m) => s + m.midclausePauses, 0),
      };
    }

    store.endSession(sessionId, verdict?.response ?? null);
    const payload: ThreadClose = {
      shape: verdict?.shape ?? null,
      response: verdict?.response ?? null,
      carry: verdict?.carry ?? null,
      speech,
    };
    res.json(payload);
  } catch (err) {
    next(err);
  }
});
