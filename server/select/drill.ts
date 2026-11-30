import * as store from '../store.ts';
import type { ItemWithPassage } from '../../shared/types.ts';

/**
 * Which items make it into today's session.
 *
 * This is the overload valve. FSRS decides *which* items are most worth the
 * window; this decides how many fit. Whatever doesn't fit is not a backlog, is
 * not counted, and is not shown anywhere — it is simply not today's problem,
 * and tomorrow's selection will weigh it again with one more day of decay.
 */

export const DEFAULT_BUDGET_MINUTES = 10;

/**
 * A ceiling regardless of how fast the reader is going. Even at twenty seconds an
 * item, thirty items is not a ten-minute session anyone finishes attentively,
 * and the whole design fails if a session becomes something to dread.
 */
const MAX_ITEMS = 18;

export interface DrillSelection {
  items: ItemWithPassage[];
  /** What the pacing estimate was built from, for the session record. */
  secondsPerItem: number;
}

export function selectDrill(
  budgetMinutes: number = DEFAULT_BUDGET_MINUTES,
  asOf: string = new Date().toISOString(),
): DrillSelection {
  const secondsPerItem = store.medianSecondsPerItem();
  const budgetSeconds = budgetMinutes * 60;

  // Ask for more than could possibly fit, then cut — the ordering is by
  // overdue-ness, so the head of the list is always the right head.
  const due = store.dueItems(asOf, MAX_ITEMS * 2);

  const fit = Math.min(MAX_ITEMS, Math.max(1, Math.floor(budgetSeconds / secondsPerItem)));

  return { items: due.slice(0, fit), secondsPerItem };
}
