import { Router } from 'express';
import { z } from 'zod';

import { generateCue } from '../ai/cue.ts';
import * as store from '../store.ts';

export const triageRouter = Router();

const decideSchema = z.object({
  passageId: z.string().min(1),
  decision: z.enum(['promote', 'skip']),
});

triageRouter.get('/', (_req, res) => {
  res.json(store.surfaceTriageCandidates(5, store.hasCuratedPassages()));
});

triageRouter.post('/', async (req, res, next) => {
  const parsed = decideSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid triage decision', issues: parsed.error.issues });
    return;
  }

  const { passageId, decision } = parsed.data;

  if (decision === 'skip') {
    store.decideTriage(passageId, 'skip');
    res.status(204).end();
    return;
  }

  const passage = store.getPassage(passageId);
  if (!passage) { res.status(404).json({ error: 'Passage not found' }); return; }

  try {
    // The one AI call in the promotion path. Its fallback is the heading path,
    // so promoting still works with no key — you just lose the marking.
    const { cue, keyPoints } = await generateCue(passage);
    res.status(201).json(store.promote({ passageId, cue, keyPoints }));
  } catch (err) {
    next(err);
  }
});
