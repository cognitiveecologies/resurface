import { describe, expect, it } from 'vitest';

import { hash32, modeOrder, pickIndex, writingKind, type AnchorKind } from './anchors.ts';

const ALL = new Set<AnchorKind>(['random', 'braindump', 'essay']);

describe('hash32', () => {
  it('is stable', () => {
    expect(hash32('2026-11-04')).toBe(hash32('2026-11-04'));
    expect(hash32('a')).not.toBe(hash32('b'));
  });
});

describe('writingKind', () => {
  it('calls short pieces and self-declared dumps brain dumps, developed pieces essays', () => {
    expect(writingKind({ title: 'Loose notes', texts: ["Just a quick brain dump about bridges."] })).toBe('braindump');
    expect(writingKind({ title: 'Notes', texts: ['short thought'] })).toBe('braindump');
    expect(writingKind({ title: 'How do bridges keep their names?', texts: ['x'.repeat(2400)] })).toBe('essay');
    expect(writingKind({ title: 'my brain dump', texts: ['x'.repeat(5000)] })).toBe('braindump');
  });
});

describe('modeOrder', () => {
  it('gives each kind roughly a third of days', () => {
    const counts: Record<string, number> = { random: 0, braindump: 0, essay: 0 };
    for (let d = 0; d < 360; d++) {
      const date = new Date(Date.UTC(2026, 0, 1) + d * 86_400_000).toISOString().slice(0, 10);
      counts[modeOrder(date, ALL)[0]]++;
    }
    for (const kind of Object.keys(counts)) {
      expect(counts[kind]).toBeGreaterThan(80);
      expect(counts[kind]).toBeLessThan(160);
    }
  });

  it('skips a kind with nothing behind it, so its share goes to the others', () => {
    const order = modeOrder('2026-11-04', new Set<AnchorKind>(['random', 'essay']));
    expect(order).not.toContain('braindump');
    expect(order).toHaveLength(2);
  });
});

describe('pickIndex', () => {
  const items = ['a', 'b', 'c', 'd'];
  it('avoids recent items while any others remain, and falls back when none do', () => {
    for (let i = 0; i < 20; i++) {
      expect(pickIndex(items, `k${i}`, (x) => x, new Set(['a', 'b', 'c']))).toBe(3);
    }
    expect(pickIndex(items, 'k', (x) => x, new Set(items))).toBeGreaterThanOrEqual(0);
  });
});
