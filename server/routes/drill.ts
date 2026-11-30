import { Router } from 'express';
import { z } from 'zod';

import { writeSessionRead } from '../ai/coach.ts';
import { markAnswer } from '../ai/drill.ts';
import { applySchedule } from '../schedule.ts';
import { DEFAULT_BUDGET_MINUTES, selectDrill } from '../select/drill.ts';
import * as store from '../store.ts';
import type {
  AnswerResponse,
  DrillCard,
  DrillSession,
  GradeResponse,
  ItemWithPassage,
  LadderDepth,
  RevealResponse,
} from '../../shared/types.ts';

export const drillRouter = Router();

const DAY_MS = 86_400_000;

/** Strips everything the client must not see before the reveal. */
function toCard(entry: ItemWithPassage): DrillCard {
  return {
    itemId: entry.item.id,
    cue: entry.item.cue,
    sourceTitle: entry.source.title,
    ageDays: Math.max(
      0,
      Math.floor((Date.now() - new Date(entry.passage.createdAt).getTime()) / DAY_MS),
    ),
  };
}

const startSchema = z.object({
  budgetMinutes: z.number().int().min(1).max(60).optional(),
});

/**
 * Sittings since ?since=<ISO>. Additive, for other apps: a study planner that sent the
 * reader off for ten minutes of recall can read back that they went, and how much.
 */
drillRouter.get('/sessions', (req, res) => {
  const parsed = z.object({ since: z.string().min(10) }).safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Give since=<ISO timestamp>' });
    return;
  }
  res.json(store.sessionsSince(parsed.data.since));
});

drillRouter.post('/session', (req, res) => {
  const parsed = startSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid session', issues: parsed.error.issues });
    return;
  }

  const budgetMinutes = parsed.data.budgetMinutes ?? DEFAULT_BUDGET_MINUTES;
  const { items } = selectDrill(budgetMinutes);
  const session = store.startSession(budgetMinutes);

  const payload: DrillSession = { session, cards: items.map(toCard) };
  res.status(201).json(payload);
});

const answerSchema = z.object({
  itemId: z.string().min(1),
  sessionId: z.string().min(1),
  ladderDepth: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  answer: z.string().max(20_000),
  durationMs: z.number().int().min(0).optional(),
});

/**
 * One rung of the ladder. Marks the answer and decides whether to hint, ask
 * for the application, or stop — but never writes a review row: the review is
 * recorded at grade time, when there is a self-grade to record with it.
 */
drillRouter.post('/answer', async (req, res, next) => {
  const parsed = answerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid answer', issues: parsed.error.issues });
    return;
  }

  const { itemId, ladderDepth, answer } = parsed.data;
  const entry = store.getItem(itemId);
  if (!entry) { res.status(404).json({ error: 'Item not found' }); return; }

  try {
    const keyPoints = store.getKeyPoints(itemId);
    const mark = await markAnswer({
      cue: entry.item.cue,
      keyPoints,
      passageText: entry.passage.text,
      answer,
      depth: ladderDepth as LadderDepth,
    });

    // Asking to be told ends the ladder immediately — the escape hatch is not
    // negotiable, and a tutor that argues with it is one you stop opening.
    const bailedOut = mark?.askedToBeTold === true;

    const hit = mark ? mark.covered.length : null;
    const total = keyPoints.length > 0 ? keyPoints.length : null;

    // Enough of the passage recalled that another rung would be busywork.
    const coveredEnough = mark !== null && total !== null && hit !== null && hit / total >= 0.7;

    let nextDepth: LadderDepth | null;
    if (bailedOut) nextDepth = null;
    else if (ladderDepth === 1) nextDepth = mark?.hint ? 2 : 3;
    else if (ladderDepth === 2) nextDepth = 3;
    else nextDepth = null;

    // With no marking available there is nothing to hint *at*, so the ladder
    // skips the hint beat. It still runs the application beat: that prompt is
    // a fixed question, not a generated one, so it works with no API key.
    if (mark === null && ladderDepth === 1) nextDepth = 3;

    // Recalled most of it already — a hint here would be busywork.
    if (coveredEnough && ladderDepth === 1) nextDepth = 3;

    const payload: AnswerResponse = {
      hint: bailedOut ? null : (ladderDepth === 1 ? (mark?.hint ?? null) : null),
      wasRight: mark?.wasRight ?? null,
      nextDepth,
      aiCoverage: mark && total ? (hit as number) / total : null,
      keyPointsTotal: total,
      keyPointsHit: hit,
    };
    res.json(payload);
  } catch (err) {
    next(err);
  }
});

drillRouter.get('/reveal/:itemId', (req, res) => {
  const entry = store.getItem(req.params.itemId);
  if (!entry) { res.status(404).json({ error: 'Item not found' }); return; }

  const payload: RevealResponse = {
    passage: entry.passage,
    source: entry.source,
    keyPoints: store.getKeyPoints(req.params.itemId),
  };
  res.json(payload);
});

const speechMetricsSchema = z.object({
  wordCount: z.number().int().min(0),
  durationMs: z.number().int().min(0),
  wpm: z.number().min(0),
  fillerCount: z.number().int().min(0),
  fillerRate: z.number().min(0),
  hedgeCount: z.number().int().min(0),
  hedgeRate: z.number().min(0),
  midclausePauses: z.number().int().min(0),
  longestPauseMs: z.number().min(0),
});

const gradeSchema = z.object({
  itemId: z.string().min(1),
  sessionId: z.string().min(1),
  selfGrade: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  ladderDepth: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  aiCoverage: z.number().min(0).max(1).nullable().optional(),
  keyPointsTotal: z.number().int().min(0).nullable().optional(),
  keyPointsHit: z.number().int().min(0).nullable().optional(),
  durationMs: z.number().int().min(0).optional(),
  transcript: z.string().max(20_000).optional(),
  audioPath: z.string().optional(),
  /**
   * Metrics computed by /api/speech/transcribe, handed back unmodified. The
   * client never edits or invents these — it's a courier, not the source.
   */
  speechMetrics: speechMetricsSchema.optional(),
});

/**
 * Commits the review and advances the schedule.
 *
 * FSRS is driven by the reader's own grade, never the model's coverage score —
 * self-assessment after seeing the source is well calibrated, and handing the
 * interval to a model's opinion would make it depend on prompt phrasing. The
 * model's number is stored beside it, and the *gap* is what gets surfaced.
 */
drillRouter.post('/grade', async (req, res) => {
  const parsed = gradeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid grade', issues: parsed.error.issues });
    return;
  }

  const input = parsed.data;
  const entry = store.getItem(input.itemId);
  if (!entry) { res.status(404).json({ error: 'Item not found' }); return; }
  if (!store.getSession(input.sessionId)) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }

  const review = store.recordReview({
    itemId: input.itemId,
    sessionId: input.sessionId,
    ladderDepth: input.ladderDepth,
    selfGrade: input.selfGrade,
    aiCoverage: input.aiCoverage ?? null,
    keyPointsTotal: input.keyPointsTotal ?? null,
    keyPointsHit: input.keyPointsHit ?? null,
    transcript: input.transcript ?? null,
    audioPath: input.audioPath ?? null,
    durationMs: input.durationMs ?? null,
  });

  // Shape score is written later, at session-end, once there's a whole
  // session of transcript to judge structure from rather than one answer.
  if (input.speechMetrics) store.recordSpeechMetrics(review.id, input.speechMetrics, null);

  const schedule = applySchedule(entry.item, input.selfGrade);
  store.applyScheduleToItem(input.itemId, schedule);

  const total = input.keyPointsTotal ?? 0;
  const hit = input.keyPointsHit ?? 0;

  const payload: GradeResponse = {
    nextDue: schedule.due,
    calibration:
      total > 0
        ? {
            selfGrade: input.selfGrade,
            keyPointsHit: hit,
            keyPointsTotal: total,
            // "Good" or "Easy" while covering less than half is the illusion of
            // knowing — the one failure mode nothing else in the app catches.
            overconfident: input.selfGrade >= 3 && hit / total < 0.5,
          }
        : null,
  };
  res.json(payload);
});

/**
 * Closes a session and, only if the session actually had spoken answers,
 * writes the closing read. A typed-only session gets no speech commentary —
 * there is nothing honest to say about pace or fillers that were never
 * measured, so silence is correct here, not a degraded feature.
 */
drillRouter.post('/session/:id/end', async (req, res, next) => {
  const sessionId = req.params.id;
  if (!store.getSession(sessionId)) { res.status(404).json({ error: 'Session not found' }); return; }

  try {
    const reviews = store.reviewsForSession(sessionId);
    const spoken = store.speechMetricsForSession(sessionId);

    let summary: string | null = null;

    if (spoken.length > 0) {
      const totalWords = spoken.reduce((sum, m) => sum + m.wordCount, 0) || 1;
      const totalMs = spoken.reduce((sum, m) => sum + m.durationMs, 0) || 1;

      const read = await writeSessionRead({
        transcripts: reviews.map((r) => r.transcript).filter((t): t is string => t !== null),
        aggregate: {
          wpm: Math.round((totalWords / (totalMs / 60_000)) * 10) / 10,
          fillerRate:
            Math.round((spoken.reduce((s, m) => s + m.fillerCount, 0) / totalWords) * 1000) / 10,
          hedgeRate:
            Math.round((spoken.reduce((s, m) => s + m.hedgeCount, 0) / totalWords) * 1000) / 10,
          midclausePauses: spoken.reduce((s, m) => s + m.midclausePauses, 0),
        },
      });

      summary = read.summary;
      if (read.shapeScore !== null) store.setShapeScoreForSession(sessionId, read.shapeScore);
    }

    const session = store.endSession(sessionId, summary);
    res.json({ session, reviews: store.reviewsForSession(sessionId) });
  } catch (err) {
    next(err);
  }
});
