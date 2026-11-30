import { createEmptyCard, fsrs, generatorParameters, type Card, type Grade as FsrsGrade } from 'ts-fsrs';

import type { Grade, Item, ItemState } from '../shared/types.ts';

/**
 * FSRS lives behind this file. Nothing else imports `ts-fsrs`, so the whole
 * scheduler is one swappable piece and the rest of the app only ever sees
 * `Item` fields.
 */

/**
 * Fuzz is on so that a batch of items promoted on the same afternoon doesn't
 * come back as a single lump forever after — without it, one heavy triage
 * session permanently shapes every future day.
 */
const scheduler = fsrs(generatorParameters({ enable_fuzz: true }));

/** Item ↔ ts-fsrs Card. The only place the two representations meet. */
function toCard(item: Item): Card {
  return {
    due: new Date(item.due),
    stability: item.stability,
    difficulty: item.difficulty,
    elapsed_days: item.elapsedDays,
    scheduled_days: item.scheduledDays,
    learning_steps: item.learningSteps,
    reps: item.reps,
    lapses: item.lapses,
    state: item.state,
    last_review: item.lastReview ? new Date(item.lastReview) : undefined,
  };
}

export type ScheduleFields = Pick<
  Item,
  | 'due'
  | 'stability'
  | 'difficulty'
  | 'elapsedDays'
  | 'scheduledDays'
  | 'learningSteps'
  | 'reps'
  | 'lapses'
  | 'state'
  | 'lastReview'
>;

function fromCard(card: Card): ScheduleFields {
  return {
    due: card.due.toISOString(),
    stability: card.stability,
    difficulty: card.difficulty,
    elapsedDays: card.elapsed_days,
    scheduledDays: card.scheduled_days,
    learningSteps: card.learning_steps,
    reps: card.reps,
    lapses: card.lapses,
    state: card.state as ItemState,
    lastReview: card.last_review ? card.last_review.toISOString() : null,
  };
}

/** A brand-new item, due immediately. */
export function newSchedule(at: Date = new Date()): ScheduleFields {
  return fromCard(createEmptyCard(at));
}

/**
 * Advances an item's schedule by one review.
 *
 * The grade passed here is deliberately the reader's own, not the model's coverage
 * score — self-assessment after seeing the source is well calibrated, and
 * handing the schedule to a model's opinion would make the interval depend on
 * how a prompt happened to be phrased that day. The model's score is stored
 * beside it and compared, never substituted.
 */
export function applySchedule(item: Item, grade: Grade, at: Date = new Date()): ScheduleFields {
  const { card } = scheduler.next(toCard(item), at, grade as FsrsGrade);
  return fromCard(card);
}

/** What each grade would schedule, for showing intervals before committing. */
export function previewIntervals(item: Item, at: Date = new Date()): Record<Grade, string> {
  const log = scheduler.repeat(toCard(item), at);
  return {
    1: log[1].card.due.toISOString(),
    2: log[2].card.due.toISOString(),
    3: log[3].card.due.toISOString(),
    4: log[4].card.due.toISOString(),
  };
}
