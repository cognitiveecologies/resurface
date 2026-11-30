import { z } from 'zod';

import { EFFORT, MODEL } from './client.ts';
import { runJson } from './runtime.ts';
import type { PassageWithSource } from '../../shared/types.ts';

/**
 * Finds the actual thread through a handful of candidate passages, rather
 * than just returning the top-scored ones. Cosine similarity alone tends to
 * cluster near-duplicates; asking for a theme is what turns "these are all
 * about memory" into something worth reading in thirty seconds.
 */

const themeSchema = z.object({
  title: z
    .string()
    .describe('A short, specific theme title — under 8 words. Not "Memory" but "Why re-reading feels productive and isn\'t".'),
  note: z
    .string()
    .describe(
      'What connects these, and why it is worth seeing again now. No filler. Two sentences at most when the reader\'s writing is given as context, the last a question they could reflect on.',
    ),
  members: z
    .array(
      z.object({
        index: z.number().int().describe('0-based index into the candidate list.'),
        reason: z.string().describe('One clause: why this one belongs to the theme.'),
      }),
    )
    .min(3)
    .max(5)
    .describe('The 3-5 candidates that genuinely form the theme — not padding to hit a count.'),
});

export interface ThemeResult {
  title: string;
  note: string | null;
  members: { passage: PassageWithSource; reason: string | null }[];
}

const PROMPT = `You are picking today's theme for a spaced-repetition digest: a handful of things
the reader wrote or read a while ago that turn out to rhyme with what they've been thinking about
this week.

You'll get candidate passages, already ranked by similarity to the reader's recent thinking. Your
job is not to summarize them — it's to find the specific thread and say what it is. A good
theme has a genuine point of view: "these three disagree about where a habit begins"
beats "these are all about learning".

Pick 3 to 5 candidates that truly form one theme. Leave out anything that's merely topically
adjacent — a shorter, tighter theme beats a padded one. If nothing here forms a real theme,
still pick your best 3, but keep the note honest about how loose the connection is.`;

/**
 * The reader's own writing, given to the model as *context only*. It is what they are
 * working out, so the theme should be near it; it is never a member, never
 * quoted back, never shown as material.
 */
export interface ThemeContext {
  /** What anchored today: a chance highlight, a brain dump, or an essay. */
  mode: 'random' | 'braindump' | 'essay';
  /** The passage of their writing that anchored today (absent on a random day). */
  thread?: { title: string; excerpt: string };
  /** Their developed essays — settled positions, which take primacy. */
  essays: string[];
  /** Their looser brain dumps — exploratory. */
  braindumps: string[];
  /** Recent theme titles, which a new theme must not restate. */
  recentThemes: string[];
}

const CONTEXT_PROMPT = `

You are also told about the reader's own writing. It is context, never material: do not list
any of it as a member, and do not quote or paraphrase it back at them.
- Their ESSAYS are their developed positions. They take primacy: they are what they have
  already worked out.
- Their BRAIN DUMPS are looser and exploratory — what they are circling.
- The aim is to show them something NEW. Choose the thread that sits beside their work —
  extending it, complicating it, or reaching somewhere they haven't gone — not one that just
  restates a position they already hold, and not a thread already in the recent themes.
  The candidates may come from any period of their reading.
- If today's anchor is a chance highlight (no writing steers it), find the best real thread
  among the candidates; a link to their work is a bonus, never forced.
- Keep the note to two sentences at most: what the thread is, then one question they could
  reflect on, in plain words.`;

/** Exposed so the prompt can be tested without a model. */
export function buildThemePrompt(candidates: PassageWithSource[], context?: ThemeContext): string {
  const list = candidates
    .map(
      (c, i) =>
        `[${i}] ${c.source.title}${c.passage.headingPath ? ` — ${c.passage.headingPath}` : ''}\n${c.passage.text}`,
    )
    .join('\n\n---\n\n');
  if (!context) return list;

  const lines = [
    `TODAY'S ANCHOR: ${context.mode === 'random' ? 'a chance highlight (none of their writing)' : context.mode === 'essay' ? 'a passage of one of their essays' : 'a passage of one of their brain dumps'}`,
  ];
  if (context.thread) lines.push(`THE READER'S PASSAGE (context only, not a candidate) — ${context.thread.title}:\n${context.thread.excerpt}`);
  lines.push(`HER ESSAYS (settled positions, take primacy): ${context.essays.join('; ') || '(none)'}`);
  lines.push(`HER BRAIN DUMPS (exploratory): ${context.braindumps.join('; ') || '(none)'}`);
  lines.push(`RECENT THEMES (do not restate): ${context.recentThemes.join('; ') || '(none)'}`);
  return `${lines.join('\n\n')}\n\n=== CANDIDATES ===\n\n${list}`;
}

export async function synthesizeTheme(
  candidates: PassageWithSource[],
  context?: ThemeContext,
): Promise<ThemeResult | null> {
  const parsed = await runJson({
    label: 'theme',
    model: MODEL,
    // The one place in the app where spending more thinking is worth it —
    // finding a genuine thread across a corpus, rather than a drill
    // question someone is waiting on.
    effort: EFFORT.synthesis,
    system: context ? PROMPT + CONTEXT_PROMPT : PROMPT,
    schema: themeSchema,
    prompt: buildThemePrompt(candidates, context),
  });
  if (!parsed) return null;

  const members = parsed.members
    .filter((m) => m.index >= 0 && m.index < candidates.length)
    .map((m) => ({ passage: candidates[m.index], reason: m.reason }));

  if (members.length < 3) return null;

  return { title: parsed.title, note: parsed.note, members };
}

/**
 * With no key, the theme is whatever cosine similarity already ranked —
 * true, but not a story. No title beyond a neutral label, no note, no
 * per-item reason. Still genuinely useful; just less narrated.
 */
export const FALLBACK_TITLE = 'Resurfaced';

export function fallbackTheme(candidates: PassageWithSource[]): ThemeResult {
  return {
    title: FALLBACK_TITLE,
    note: null,
    members: candidates.slice(0, 5).map((passage) => ({ passage, reason: null })),
  };
}
