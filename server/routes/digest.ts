import { Router } from 'express';
import { z } from 'zod';

import { assemblePastDigest, assemblePastDigests, assembleTodayDigest } from '../select/digest.ts';

export const digestRouter = Router();

digestRouter.get('/today', async (_req, res, next) => {
  try {
    const digest = await assembleTodayDigest();
    // null is a real, honest state — not enough recent material to seed a
    // theme, or not enough old material that rhymes with it. 204 rather than
    // a 404: there's no error here, just nothing to resurface yet.
    if (!digest) { res.status(204).end(); return; }
    res.json(digest);
  } catch (err) {
    next(err);
  }
});

const historySchema = z.object({
  days: z.coerce.number().int().min(1).max(60).optional(),
});

digestRouter.get('/history', async (req, res, next) => {
  const parsed = historySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid history query', issues: parsed.error.issues });
    return;
  }

  try {
    res.json(await assemblePastDigests(parsed.data.days));
  } catch (err) {
    next(err);
  }
});

digestRouter.get('/history/day/:daysAgo', async (req, res, next) => {
  const parsed = z.coerce.number().int().min(1).max(60).safeParse(req.params.daysAgo);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid day offset' });
    return;
  }

  try {
    const digest = await assemblePastDigest(parsed.data);
    if (!digest) { res.status(204).end(); return; }
    res.json(digest);
  } catch (err) {
    next(err);
  }
});
