import { z } from 'zod';

import { CLEAN_MODEL, EFFORT } from './client.ts';
import { runJson } from './runtime.ts';

/**
 * Decides which blocks of a note are conversation with an assistant rather
 * than ideas, and whether the whole note is logistics.
 *
 * The model **selects; it never rewrites.** It sees the note as numbered
 * blocks and returns indices to drop. Nothing it says can end up in the reader's
 * text, so it cannot invent a claim or paraphrase them into something they
 * didn't write — the worst it can do is drop too much, which the preview
 * report exists to catch.
 */

export const DROP_KINDS = [
  'offer',
  'preamble',
  'sign_off',
  'praise',
  'feedback_on_user',
  'exercise_for_reader',
  'meta_conversation',
  'instruction_to_ai',
] as const;

export type DropKind = (typeof DROP_KINDS)[number];

export interface NoteVerdict {
  verdict: 'keep' | 'logistics';
  drop: { index: number; kind: DropKind }[];
}

const verdictSchema = z.object({
  verdict: z
    .enum(['keep', 'logistics'])
    .describe(
      '"logistics" only if the note as a whole is plans, to-do or reading lists, itineraries, ' +
        'or checklists with no ideas worth recalling. Otherwise "keep".',
    ),
  drop: z.array(
    z.object({
      index: z.number().int().describe('The block number, exactly as given.'),
      kind: z.enum(DROP_KINDS),
    }),
  ),
});

const PROMPT = `You are cleaning a note from the reader's Obsidian vault before it goes into a recall system.

Many notes are partly pasted from a ChatGPT conversation. What the reader wants to keep is the
substance: the ideas, claims, explanations, definitions, examples, and their own writing. What they
want gone is the conversation wrapped around it.

You are shown the note as numbered blocks. Return the numbers of blocks to DROP, each with a kind:

- offer: the assistant offering more ("Would you like me to…", "Want me to…", "I can also…", "Let me know if…") — including a bulleted menu of such offers directly after one.
- preamble: a lead-in that only introduces what follows ("Great question!", "Here's a breakdown:", "Let's dive in").
- sign_off: a closing flourish that says nothing ("And that brings us full circle!", "Hope this helps!").
- praise: the assistant complimenting the reader or their idea.
- feedback_on_user: the assistant evaluating, critiquing, grading, or advising on the reader's own writing or thinking — "this is your best paragraph so far", "this line could be bolder", "polish suggestions", a revised version of their sentence, "here's how to tighten this". The reader wants to resurface ideas that make them think, not things an AI said to them about their work, so drop these even when the block also quotes their draft or contains a useful-sounding point; what matters is that it is the assistant talking *to them about their work*.
  This includes personalised commentary that ties a topic back to the reader's own project: "Your thesis is fundamentally about…", "Your chapter on X overlaps with…", "Your essay X parallels…", "You could model your idea as…", "Your finding fits the earlier research". It does NOT include generic second-person writing about a subject that would read the same to anyone ("A river is like a long memory", "You are always standing somewhere"), quotations, or other people's letters — those are about the subject or someone else, not about the reader, so keep them.
- exercise_for_reader: a drill, quiz, or "try this" task aimed at the reader, e.g. "Final Drill: list three things that are not X".
- meta_conversation: back-and-forth about the chat itself ("As I said earlier", "Do you want it shorter?", "Updated version below").
- instruction_to_ai: do not use. Prompts the reader typed to the assistant often state their own ideas, so they are kept.

Rules:
- When unsure, KEEP. Dropping a real idea is far worse than leaving a stray sentence.
- the reader's own prose, quoted source material, definitions, lists of substantive points, and headings that organise content are never dropped.
- Keep the information the assistant brought in: explanations of concepts, definitions, facts, frameworks, examples, and comparisons that stand on their own and would read the same to anyone. The line is between content about the *subject* (keep) and commentary about *the reader or their work* (drop).
- A block that mixes an idea with a trailing offer is kept whole; you cannot edit blocks. But a block that is mostly feedback on their work is dropped whole.
- Do not drop a heading just because the section under it is dropped; headings are handled elsewhere.

Also judge the note as a whole. Say "logistics" only if it is essentially plans, to-do lists,
reading lists, itineraries, or checklists. A note with a few such items among real ideas is "keep".`;

/** Words per request. Long notes are windowed so none is truncated. */
const WINDOW_WORDS = 5000;

function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

/** Groups consecutive block indices into windows of roughly `WINDOW_WORDS`. */
export function windowBlocks(blocks: string[], maxWords = WINDOW_WORDS): number[][] {
  const windows: number[][] = [];
  let current: number[] = [];
  let words = 0;
  blocks.forEach((block, index) => {
    const blockWords = countWords(block);
    if (current.length > 0 && words + blockWords > maxWords) {
      windows.push(current);
      current = [];
      words = 0;
    }
    current.push(index);
    words += blockWords;
  });
  if (current.length > 0) windows.push(current);
  return windows;
}

/**
 * Keeps only drops that point at a block the model was actually shown, once
 * each. A hallucinated or out-of-range index must never delete the wrong block.
 */
export function sanitizeDrops(
  drops: { index: number; kind: DropKind }[],
  allowed: Set<number>,
): { index: number; kind: DropKind }[] {
  const seen = new Set<number>();
  const out: { index: number; kind: DropKind }[] = [];
  for (const drop of drops) {
    if (!allowed.has(drop.index) || seen.has(drop.index)) continue;
    seen.add(drop.index);
    out.push(drop);
  }
  return out.sort((a, b) => a.index - b.index);
}

/** Merges per-window verdicts. A note is logistics only if every window says so. */
export function mergeVerdicts(parts: NoteVerdict[]): NoteVerdict {
  return {
    verdict: parts.length > 0 && parts.every((part) => part.verdict === 'logistics') ? 'logistics' : 'keep',
    drop: parts.flatMap((part) => part.drop).sort((a, b) => a.index - b.index),
  };
}

/**
 * Null when there is no key or any window's call failed, so the caller falls
 * back to the deterministic pass for the whole note rather than half-cleaning it.
 */
export async function classifyNote(title: string, blocks: string[]): Promise<NoteVerdict | null> {
  if (blocks.length === 0) return { verdict: 'keep', drop: [] };

  const parts: NoteVerdict[] = [];

  for (const indices of windowBlocks(blocks)) {
    const numbered = indices.map((i) => `[${i}]\n${blocks[i]}`).join('\n\n');
    const parsed = await runJson({
      label: 'clean',
      model: CLEAN_MODEL,
      effort: EFFORT.interactive,
      system: PROMPT,
      schema: verdictSchema,
      prompt: `Note title: ${title}\n\n${numbered}`,
    });

    if (!parsed) return null;
    parts.push({ verdict: parsed.verdict, drop: sanitizeDrops(parsed.drop, new Set(indices)) });
  }

  return mergeVerdicts(parts);
}
