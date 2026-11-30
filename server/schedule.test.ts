import { describe, expect, it } from 'vitest';

import { applySchedule, newSchedule, previewIntervals } from './schedule.ts';
import type { Grade, Item } from '../shared/types.ts';

const AT = new Date('2026-01-01T09:00:00.000Z');

function itemFrom(overrides: Partial<Item> = {}): Item {
  return {
    id: 'item-1',
    passageId: 'passage-1',
    cue: 'a cue',
    createdAt: AT.toISOString(),
    archivedAt: null,
    ...newSchedule(AT),
    ...overrides,
  };
}

describe('newSchedule', () => {
  it('starts a card new and due immediately', () => {
    const schedule = newSchedule(AT);
    expect(schedule.state).toBe(0);
    expect(schedule.reps).toBe(0);
    expect(schedule.lapses).toBe(0);
    expect(new Date(schedule.due).getTime()).toBe(AT.getTime());
    expect(schedule.lastReview).toBeNull();
  });
});

describe('applySchedule', () => {
  it('counts the review and stamps last_review', () => {
    const next = applySchedule(itemFrom(), 3, AT);
    expect(next.reps).toBe(1);
    expect(next.lastReview).toBe(AT.toISOString());
  });

  it('pushes the due date into the future for a passing grade', () => {
    const next = applySchedule(itemFrom(), 3, AT);
    expect(new Date(next.due).getTime()).toBeGreaterThan(AT.getTime());
  });

  it('schedules Easy no sooner than Good', () => {
    const good = applySchedule(itemFrom(), 3, AT);
    const easy = applySchedule(itemFrom(), 4, AT);
    expect(new Date(easy.due).getTime()).toBeGreaterThanOrEqual(new Date(good.due).getTime());
  });

  it('records a lapse when a learned item is failed', () => {
    // Get the item into Review state first — a lapse from New isn't one.
    let item = itemFrom();
    for (const grade of [3, 3, 3] as Grade[]) {
      item = { ...item, ...applySchedule(item, grade, AT) };
    }
    expect(item.state).toBe(2);

    const failed = applySchedule(item, 1, new Date(item.due));
    expect(failed.lapses).toBe(1);
    expect(failed.state).toBe(3); // Relearning
  });

  it('brings a failed item back sooner than a passed one', () => {
    let item = itemFrom();
    for (const grade of [3, 3, 3] as Grade[]) {
      item = { ...item, ...applySchedule(item, grade, AT) };
    }
    const reviewedAt = new Date(item.due);

    const again = applySchedule(item, 1, reviewedAt);
    const good = applySchedule(item, 3, reviewedAt);
    expect(new Date(again.due).getTime()).toBeLessThan(new Date(good.due).getTime());
  });

  it('grows the interval as an item is repeatedly recalled', () => {
    let item = itemFrom();
    const intervals: number[] = [];

    for (let i = 0; i < 4; i++) {
      const at = new Date(item.due);
      const next = applySchedule(item, 3, at);
      intervals.push(new Date(next.due).getTime() - at.getTime());
      item = { ...item, ...next };
    }

    expect(intervals[intervals.length - 1]).toBeGreaterThan(intervals[0]);
  });

  it('round-trips every schedule field through the Item mapping', () => {
    const next = applySchedule(itemFrom(), 3, AT);
    for (const value of Object.values(next)) {
      expect(value).not.toBeUndefined();
    }
    expect(Number.isFinite(next.stability)).toBe(true);
    expect(Number.isFinite(next.difficulty)).toBe(true);
  });
});

describe('previewIntervals', () => {
  it('offers a due date for all four grades, ordered Again ≤ Hard ≤ Good ≤ Easy', () => {
    let item = itemFrom();
    for (const grade of [3, 3] as Grade[]) {
      item = { ...item, ...applySchedule(item, grade, AT) };
    }

    const preview = previewIntervals(item, new Date(item.due));
    const times = ([1, 2, 3, 4] as Grade[]).map((g) => new Date(preview[g]).getTime());

    expect(times[0]).toBeLessThanOrEqual(times[1]);
    expect(times[1]).toBeLessThanOrEqual(times[2]);
    expect(times[2]).toBeLessThanOrEqual(times[3]);
  });
});
