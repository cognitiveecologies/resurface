import { Router } from 'express';
import { z } from 'zod';

import { embedQuery } from '../ingest/embed.ts';
import * as store from '../store.ts';

export const libraryRouter = Router();

const searchSchema = z.object({
  q: z.string().min(1).max(500),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

libraryRouter.get('/search', async (req, res, next) => {
  const parsed = searchSchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid search', issues: parsed.error.issues });
    return;
  }

  try {
    const vector = await embedQuery(parsed.data.q);
    // A floor rather than a fixed page: below this, hits are noise, and
    // padding a short result list with near-random passages is worse than
    // returning three.
    res.json(store.searchPassages(vector, { limit: parsed.data.limit ?? 12, minScore: 0.45 }));
  } catch (err) {
    next(err);
  }
});

libraryRouter.get('/sources', (_req, res) => {
  res.json(store.listSources());
});

libraryRouter.get('/passages/:id', (req, res) => {
  const passage = store.getPassage(req.params.id);
  if (!passage) { res.status(404).json({ error: 'Passage not found' }); return; }
  res.json(passage);
});

libraryRouter.get('/stats', (_req, res) => {
  res.json({ sources: store.listSources().length, passages: store.countPassages() });
});
