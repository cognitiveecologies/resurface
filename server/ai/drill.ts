import { z } from 'zod';

import { EFFORT, MODEL } from './client.ts';
import { ESCAPE_HATCH, PERSONA, SCORING_RULES } from './persona.ts';
import { runJson } from './runtime.ts';
import type { LadderDepth } from '../../shared/types.ts';

/**
 * Marking an answer, and writing the one Socratic hint.
 *
 * Both happen in a single call: the hint depends on which key points were
 * missed, so splitting them would mean sending the passage twice and paying
 * the latency twice while the reader sits waiting.
 */

const markSchema = z.object({
  covered: z
    .array(z.number().int())
    .describe('Indices (0-based) of the key points the answer expressed, in any words.'),
  hint: z
    .string()
    .nullable()
    .describe(
      'A single question pointing at one missed idea without containing it. Null when the ' +
        'answer covered enough, or when the ladder is past the hint beat.',
    ),
  wasRight: z
    .string()
    .nullable()
    .describe(
      'The specific thing the answer got right, in one clause — or null if nothing was. ' +
        'Never generic encouragement.',
    ),
  askedToBeTold: z
    .boolean()
    .describe('True if the reader asked to be told the answer or declined to guess.'),
});

export interface MarkResult {
  covered: number[];
  hint: string | null;
  wasRight: string | null;
  askedToBeTold: boolean;
}

export interface MarkInput {
  cue: string;
  keyPoints: string[];
  passageText: string;
  answer: string;
  depth: LadderDepth;
}

/**
 * With no key, coverage is unknown — deliberately *unknown* rather than
 * guessed. A keyword-overlap score would look like a measurement while being
 * noise, and the calibration feature depends on this number meaning something.
 */
export function fallbackMark(): MarkResult {
  return { covered: [], hint: null, wasRight: null, askedToBeTold: false };
}

export async function markAnswer(input: MarkInput): Promise<MarkResult | null> {
  if (input.keyPoints.length === 0) return null;

  const beat =
    input.depth === 1
      ? 'This was the free-recall beat. If the answer missed something substantial, write one hint.'
      : input.depth === 2
        ? 'This was the answer after a hint. Do not write another hint — set hint to null.'
        : 'This was the application beat, where the reader connects the idea to current work. ' +
          'Mark coverage generously and set hint to null.';

  const parsed = await runJson({
    label: 'mark',
    model: MODEL,
    effort: EFFORT.interactive,
    system: `${PERSONA}\n\n${SCORING_RULES}\n\n${ESCAPE_HATCH}`,
    schema: markSchema,
    prompt:
      `${beat}\n\n` +
      `Cue the reader saw: ${input.cue}\n\n` +
      `Key points:\n${input.keyPoints.map((p, i) => `${i}. ${p}`).join('\n')}\n\n` +
      `The passage:\n${input.passageText}\n\n` +
      `The reader's answer:\n${input.answer}`,
  });

  // No reply at all (not logged in, rate-limited, unparseable) leaves this
  // null, and marking falls back to "coverage unknown" rather than a guess.
  if (!parsed) return null;

  return {
    // The model can hallucinate an index; anything out of range is dropped
    // rather than trusted, so coverage can never exceed the real point count.
    covered: [...new Set(parsed.covered.filter((i) => i >= 0 && i < input.keyPoints.length))],
    hint: input.depth === 1 ? parsed.hint : null,
    wasRight: parsed.wasRight,
    askedToBeTold: parsed.askedToBeTold,
  };
}
