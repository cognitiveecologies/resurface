import { z } from 'zod';

import { EFFORT, MODEL } from './client.ts';
import { runJson } from './runtime.ts';
import type { PassageWithSource } from '../../shared/types.ts';

/**
 * Turns a promoted passage into the two things a drill needs, once:
 *
 *   - a **cue** that identifies which passage without giving away what it said
 *   - the **key points** a good answer would cover
 *
 * Both are computed at promotion and stored, never regenerated per review —
 * see the note on migration 003 in `db.ts` for why stability matters here.
 */

const cueSchema = z.object({
  cue: z
    .string()
    .describe(
      'A short prompt naming the territory of the passage without revealing any of its claims. ' +
        'Under 15 words. Should read like a question or a topic, never like a summary.',
    ),
  keyPoints: z
    .array(z.string())
    .min(1)
    .max(6)
    .describe(
      'The distinct ideas a good from-memory answer would cover. One clause each, in the ' +
        "passage's own terms. Only what the passage actually claims.",
    ),
});

export interface CueResult {
  cue: string;
  keyPoints: string[];
}

const PROMPT = `You are preparing a passage for spaced-repetition recall practice.

Produce two things:

1. A cue. This is shown alone, with the passage hidden, and has to be enough for the reader to
   know which idea is being asked about — while giving away none of what it said. "Bjork on
   what makes practice stick" is a good cue. "Bjork's claim that harder practice improves
   retention" is a bad one, because it contains the answer.

2. The key points a good answer would cover — the distinct ideas actually in the passage.
   Not every clause: the things you would want to hear said back. If the passage makes one
   point, list one.

Judge only what the passage says. Do not add context you know from elsewhere.`;

/**
 * Without a key, the heading path is the cue and there are no key points —
 * so the drill still runs, just as cue → reveal → self-grade with no marking.
 */
export function fallbackCue(passage: PassageWithSource): CueResult {
  const heading = passage.passage.headingPath?.trim();
  return {
    cue: heading && heading.length > 0 ? heading : passage.source.title,
    keyPoints: [],
  };
}

export async function generateCue(passage: PassageWithSource): Promise<CueResult> {
  const result = await runJson({
    label: 'cue',
    model: MODEL,
    effort: EFFORT.interactive,
    system: PROMPT,
    schema: cueSchema,
    prompt:
      `Source: ${passage.source.title}\n` +
      `Section: ${passage.passage.headingPath ?? '(none)'}\n\n` +
      `Passage:\n${passage.passage.text}`,
  });

  return result ?? fallbackCue(passage);
}
