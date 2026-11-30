import { describe, expect, it } from 'vitest';

import { toBlocks } from './text.ts';

describe('toBlocks', () => {
  it('collapses the soft wraps inside a paragraph', () => {
    const blocks = toBlocks('A bridge is not a neutral\nstretch of road.');
    expect(blocks).toEqual([
      { text: 'A bridge is not a neutral stretch of road.', preserve: false },
    ]);
  });

  it('keeps a blank line as a paragraph break', () => {
    const blocks = toBlocks('First para.\n\nSecond para.');
    expect(blocks.map((b) => b.text)).toEqual(['First para.', 'Second para.']);
  });

  it('preserves the line structure of a list', () => {
    const blocks = toBlocks('- one\n- two\n- three');
    expect(blocks).toHaveLength(1);
    expect(blocks[0].preserve).toBe(true);
    expect(blocks[0].text).toBe('- one\n- two\n- three');
  });

  it('preserves a numbered list', () => {
    expect(toBlocks('1. one\n2. two')[0].preserve).toBe(true);
  });

  it('preserves a fenced code block exactly, blank lines and all', () => {
    const code = '```bash\nnpm install\n\nnpm run dev\n```';
    const blocks = toBlocks(code);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].preserve).toBe(true);
    expect(blocks[0].text).toBe(code);
  });

  it('separates a code block from the prose around it', () => {
    const blocks = toBlocks('Run this:\n```\nnpm test\n```\nThen check.');
    expect(blocks.map((b) => b.preserve)).toEqual([false, true, false]);
    expect(blocks[0].text).toBe('Run this:');
    expect(blocks[2].text).toBe('Then check.');
  });

  it('preserves a block quote', () => {
    expect(toBlocks('> a quoted line\n> and another')[0].preserve).toBe(true);
  });

  it('returns nothing for empty or whitespace-only text', () => {
    expect(toBlocks('')).toEqual([]);
    expect(toBlocks('\n\n  \n')).toEqual([]);
  });
});
