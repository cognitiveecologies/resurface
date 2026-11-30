import { describe, expect, it } from 'vitest';

import { mergeVerdicts, sanitizeDrops, windowBlocks } from './clean.ts';

describe('sanitizeDrops', () => {
  it('discards out-of-range and repeated indices so the wrong block is never dropped', () => {
    const drops = [
      { index: 7, kind: 'offer' as const },
      { index: 2, kind: 'sign_off' as const },
      { index: 2, kind: 'offer' as const },
      { index: 99, kind: 'praise' as const },
      { index: -1, kind: 'praise' as const },
    ];
    expect(sanitizeDrops(drops, new Set([0, 1, 2, 3]))).toEqual([{ index: 2, kind: 'sign_off' }]);
  });
});

describe('windowBlocks', () => {
  it('keeps small notes in one window and splits long ones without losing a block', () => {
    const words = (n: number) => Array(n).fill('w').join(' ');
    expect(windowBlocks([words(10), words(10)], 100)).toEqual([[0, 1]]);
    expect(windowBlocks([words(60), words(60), words(60)], 100)).toEqual([[0], [1], [2]]);
    expect(windowBlocks([], 100)).toEqual([]);
  });
});

describe('mergeVerdicts', () => {
  it('is logistics only if every window says so', () => {
    const logistics = { verdict: 'logistics' as const, drop: [] };
    const keep = { verdict: 'keep' as const, drop: [{ index: 5, kind: 'offer' as const }] };
    expect(mergeVerdicts([logistics, logistics]).verdict).toBe('logistics');
    expect(mergeVerdicts([logistics, keep]).verdict).toBe('keep');
    expect(mergeVerdicts([keep]).drop).toEqual([{ index: 5, kind: 'offer' }]);
  });
});
