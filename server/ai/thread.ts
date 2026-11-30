import { z } from 'zod';

import { EFFORT, MODEL } from './client.ts';
import { runJson } from './runtime.ts';
import type { DigestDetail, ThreadBeat } from '../../shared/types.ts';

/**
 * "Talk it through": the spoken session that follows today's digest.
 *
 * The digest hands the reader a thread (a theme and the quotes that sit on it). This
 * session makes them *say something* about that thread, three times, each time
 * from a different place:
 *
 *   1. take a position on the thread
 *   2. take a position from another angle in it
 *   3. a question that opens space between the first two positions
 *
 * then a closing response. Every question is written from today's quotes and their
 * own previous answers, so it is one conversation about one thing — nothing in
 * it comes from the spaced-repetition queue.
 *
 * The questions are Socratic in the persona's sense (questions, no answers, no
 * padding) but they ask for a *position*, not recall: there is no right answer
 * to find, so nothing here is marked against a key.
 */

export interface Turn {
  beat: ThreadBeat;
  question: string;
  answer: string;
}

const questionSchema = z.object({
  question: z
    .string()
    .describe('One question, one or two sentences, that the reader can answer aloud in about a minute.'),
  quotes: z
    .array(z.number().int())
    .min(1)
    .max(3)
    .describe('0-based indices of the quotes this question leans on, so they can be shown beside it.'),
});

export interface Question {
  question: string;
  /** Indices into the digest's entries. */
  quotes: number[];
}

const BASE = `You are running a short spoken thinking session for the reader, built from today's theme:
a handful of quotes from their reading that circle one thread. They will answer each question
out loud, so a question has to be answerable in about a minute without notes, and has to make
sense on its own when heard.

Rules for every question:
- Ask for a POSITION — what they think, and why — never for recall of what a quote said. They have
  the quotes on screen; the work is in taking a stance on the thread they share.
- Name the idea or the quote's claim plainly so they know exactly what they are responding to.
  Never write a vague prompt ("reflect on memory"); a person hearing it should know what to say.
- One question only. Not two joined by "and". No preamble, no praise, no "great".
- Do not state the answer or your own view. Do not summarise the theme back at them.
- Plain spoken English, short sentences.`;

const BEAT_RULES: Record<ThreadBeat, string> = {
  1: `This is the FIRST question. Pick the live tension in the thread — the place where the quotes
pull against each other or where a reasonable person would disagree — and ask them where they
stand on it. Lean on one or two quotes.`,
  2: `This is the SECOND question. They have already taken a position on the thread. Now come at the
thread from a different side: lean on a quote (or quotes) the first question did not use, and ask
them for a position that is not just their first answer restated. It should be answerable without
repeating themselves, and it should not be a follow-up of "why" on their first answer.`,
  3: `This is the THIRD and last question. Read their two answers against each other and against the
quotes. Find the seam: where their two positions sit uneasily together, where one quietly assumes
what the other denies, or a case from the quotes that neither answer can absorb. Ask the question
that opens space between them, so that both answers are in play and neither is comfortable. It
must be a real question about the material, not a gotcha and not a quotation of their own words
back at them.`,
};

function renderDigest(digest: DigestDetail): string {
  const quotes = digest.entries
    .map((e, i) => `[${i}] ${e.source.title}${e.passage.headingPath ? ` — ${e.passage.headingPath}` : ''}\n${e.passage.text}`)
    .join('\n\n');
  return (
    `THEME: ${digest.digest.themeTitle}\n` +
    (digest.digest.themeNote ? `WHAT CONNECTS THEM: ${digest.digest.themeNote}\n` : '') +
    `\nQUOTES:\n${quotes}`
  );
}

function renderTurns(turns: Turn[]): string {
  if (turns.length === 0) return '';
  return (
    '\n\nWHAT SHE HAS SAID SO FAR:\n' +
    turns.map((t) => `Q${t.beat}: ${t.question}\nShe said: ${t.answer.trim() || '(nothing)'}`).join('\n\n')
  );
}

/**
 * With no model, the questions still run: generic but concrete, built from the
 * theme title and the quotes themselves. Worse than written ones, still usable.
 */
export function fallbackQuestion(digest: DigestDetail, beat: ThreadBeat): Question {
  const n = digest.entries.length;
  const title = digest.digest.themeTitle;
  if (beat === 1) {
    return {
      question: `These quotes all circle "${title}". Where do you land on it — and what makes you say so?`,
      quotes: digest.entries.map((_, i) => i).slice(0, 3),
    };
  }
  if (beat === 2) {
    return {
      question: 'Pick the quote here that you most disagree with. What would you say back to it?',
      quotes: digest.entries.map((_, i) => i).slice(Math.max(0, n - 3)),
    };
  }
  return {
    question: 'What would have to be true for both of your answers to hold at once — and where do they pull apart?',
    quotes: [],
  };
}

export async function nextQuestion(digest: DigestDetail, turns: Turn[], beat: ThreadBeat): Promise<Question> {
  const result = await runJson({
    label: `thread-q${beat}`,
    model: MODEL,
    // Finding the seam between two answers is the same kind of work as finding
    // the theme, and they are waiting only a few seconds either way.
    effort: beat === 3 ? EFFORT.synthesis : EFFORT.interactive,
    system: `${BASE}\n\n${BEAT_RULES[beat]}`,
    schema: questionSchema,
    prompt: `${renderDigest(digest)}${renderTurns(turns)}\n\nWrite question ${beat}.`,
  });

  if (!result) return fallbackQuestion(digest, beat);
  const quotes = [...new Set(result.quotes.filter((i) => i >= 0 && i < digest.entries.length))];
  return { question: result.question.trim(), quotes };
}

/* ------------------------------------------------------------------ *
 * The closing response
 * ------------------------------------------------------------------ */

const verdictSchema = z.object({
  shape: z
    .array(z.number().min(0).max(3))
    .length(3)
    .describe(
      "One score per answer, in order. 0 = no discernible structure. 1 = a position with no reasons. " +
        '2 = position and reasons, but no sense of what follows from it. 3 = position, reasons, and ' +
        'what it commits them to — a complete thought. Judge the structure of the spoken answer, not whether you agree.',
    ),
  response: z
    .string()
    .describe(
      'At most four short sentences. Say what position they actually took in the first two answers, ' +
        'what the third question exposed between them and what they did with it, and the single most ' +
        'useful thing to carry away. Grounded in what they said; no praise that is not tied to a specific thing.',
    ),
  carry: z
    .string()
    .describe('One open question they could turn over later, in plain words. Not a restatement of any question already asked.'),
});

export interface Verdict {
  shape: number[];
  response: string;
  carry: string;
}

const VERDICT_RULES = `You are closing the session. You are given the three questions and what they said to each,
transcribed from speech (so expect run-ons and restarts — judge ideas, not polish).

- No grade out of 100, no letter grade, no comparison to other people.
- Praise only by naming the specific move that worked. If an answer was thin or dodged the
  question, say so kindly and specifically; don't invent strengths.
- If their third answer resolved the tension between the first two, say how. If they skipped past
  it, say that instead.
- Warm but plain, like a good seminar leader's last two minutes, not a report card.`;

export async function closeSession(digest: DigestDetail, turns: Turn[]): Promise<Verdict | null> {
  const result = await runJson({
    label: 'thread-close',
    model: MODEL,
    effort: EFFORT.synthesis,
    system: `${VERDICT_RULES}`,
    schema: verdictSchema,
    prompt: `${renderDigest(digest)}${renderTurns(turns)}`,
  });
  return result ? { shape: result.shape, response: result.response.trim(), carry: result.carry.trim() } : null;
}
