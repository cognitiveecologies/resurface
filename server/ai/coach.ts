import { z } from 'zod';

import { EFFORT, MODEL } from './client.ts';
import { runJson } from './runtime.ts';
import type { ComputedMetrics } from '../speech/metrics.ts';

/**
 * The one place a model touches the speech numbers — and it only ever writes
 * *from* them, never produces them. `shapeScore` (claim → support →
 * consequence, or wandering) is the sole exception: unlike filler rate or
 * pace, "did this answer have a shape" genuinely isn't countable, so it's the
 * one number in `speech_metrics` that comes from the model rather than code.
 */

const readSchema = z.object({
  shapeScore: z
    .number()
    .min(0)
    .max(3)
    .describe(
      '0 = no discernible structure. 1 = a claim with no support. 2 = claim and support, no ' +
        'consequence. 3 = claim, support, and why it matters — a complete thought.',
    ),
  summary: z
    .string()
    .describe(
      'One short paragraph on this session, grounded only in the numbers given. No score out ' +
        'of 100, no letter grade. Name one specific thing, not a list of every metric.',
    ),
});

export interface SessionRead {
  shapeScore: number | null;
  summary: string | null;
}

const PROMPT = `You write a short closing note for one recall session, using only the numbers
you are given — never impressions of the transcript beyond what the numbers support.

Rules:

- No score out of 100, no letter grade, no comparison to "most people".
- Name one specific, concrete thing — not a checklist running through every metric.
- If the numbers are unremarkable, say so briefly rather than manufacturing a lesson.
- Warm but plain. This is closer to a coach's one sentence after a rep than a report card.`;

export interface ReadInput {
  transcripts: string[];
  aggregate: Pick<ComputedMetrics, 'wpm' | 'fillerRate' | 'hedgeRate' | 'midclausePauses'>;
}

export async function writeSessionRead(input: ReadInput): Promise<SessionRead> {
  const result = await runJson({
    label: 'coach',
    model: MODEL,
    effort: EFFORT.interactive,
    system: PROMPT,
    schema: readSchema,
    prompt:
      `Numbers for this session:\n` +
      `- Pace: ${input.aggregate.wpm} words/minute\n` +
      `- Filler rate: ${input.aggregate.fillerRate} per 100 words\n` +
      `- Hedge rate: ${input.aggregate.hedgeRate} per 100 words\n` +
      `- Mid-clause pauses (searching): ${input.aggregate.midclausePauses}\n\n` +
      `What was said, across the session's answers:\n${input.transcripts.join('\n---\n')}`,
  });

  return { shapeScore: result?.shapeScore ?? null, summary: result?.summary ?? null };
}
