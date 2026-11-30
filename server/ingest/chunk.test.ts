import { describe, expect, it } from 'vitest';

import {
  chunkMarkdown,
  countWords,
  frontmatterDate,
  frontmatterTags,
  parseFrontmatter,
} from './chunk.ts';

/** Builds a paragraph of exactly `n` words, for size-boundary tests. */
function words(n: number, token = 'word'): string {
  return Array.from({ length: n }, (_, i) => `${token}${i}`).join(' ');
}

describe('parseFrontmatter', () => {
  it('reads scalars, inline lists and block lists', () => {
    const { frontmatter, body } = parseFrontmatter(
      ['---', 'title: On Forgetting', 'tags: [memory, reading]', 'people:', '  - Ebbinghaus', '  - Bjork', '---', '', 'The body.'].join('\n'),
    );

    expect(frontmatter.title).toBe('On Forgetting');
    expect(frontmatter.tags).toEqual(['memory', 'reading']);
    expect(frontmatter.people).toEqual(['Ebbinghaus', 'Bjork']);
    expect(body.trim()).toBe('The body.');
  });

  it('leaves a note with no frontmatter completely alone', () => {
    const raw = '# Title\n\nSome text.';
    const { frontmatter, body } = parseFrontmatter(raw);
    expect(frontmatter).toEqual({});
    expect(body).toBe(raw);
  });

  it('treats an unterminated block as body rather than swallowing the note', () => {
    const raw = '---\ntitle: Oops\n\nThe body never closed the block.';
    const { frontmatter, body } = parseFrontmatter(raw);
    expect(frontmatter).toEqual({});
    expect(body).toBe(raw);
  });

  it('does not mistake a horizontal rule for a frontmatter block', () => {
    const raw = 'Intro paragraph.\n\n---\n\nAfter the rule.';
    expect(parseFrontmatter(raw).body).toBe(raw);
  });

  it('normalises tags whether they are a list or a bare string', () => {
    expect(frontmatterTags({ tags: ['#memory', 'reading'] })).toEqual(['memory', 'reading']);
    expect(frontmatterTags({ tags: '#memory #reading' })).toEqual(['memory', 'reading']);
    expect(frontmatterTags({})).toEqual([]);
  });

  it('finds a real date and ignores an unparseable one', () => {
    expect(frontmatterDate({ created: '2024-03-11' })).toBe(new Date('2024-03-11').toISOString());
    expect(frontmatterDate({ created: 'sometime last spring' })).toBeNull();
    expect(frontmatterDate({})).toBeNull();
  });
});

describe('chunkMarkdown', () => {
  it('splits on headings and records the full heading path', () => {
    const markdown = [
      '## Encoding',
      words(40),
      '### Depth of processing',
      words(40),
      '## Retrieval',
      words(40),
    ].join('\n\n');

    const chunks = chunkMarkdown(markdown, 'Memory');

    expect(chunks.map((c) => c.headingPath)).toEqual([
      'Memory > Encoding',
      'Memory > Encoding > Depth of processing',
      'Memory > Retrieval',
    ]);
  });

  it('splits an oversized section at paragraph boundaries, never mid-sentence', () => {
    const markdown = ['## Long', words(150, 'a'), words(150, 'b'), words(150, 'c')].join('\n\n');
    const chunks = chunkMarkdown(markdown, 'Note', { targetWords: 200 });

    expect(chunks.length).toBeGreaterThan(1);
    // Every chunk begins at the start of one of the original paragraphs.
    for (const chunk of chunks) {
      expect(chunk.text.startsWith('a0') || chunk.text.startsWith('b0') || chunk.text.startsWith('c0')).toBe(true);
    }
  });

  it('emits an over-target single paragraph whole rather than cutting it', () => {
    const markdown = `## Long\n\n${words(500)}`;
    const chunks = chunkMarkdown(markdown, 'Note', { targetWords: 200 });

    expect(chunks).toHaveLength(1);
    expect(countWords(chunks[0].text)).toBe(500);
  });

  it('never splits inside a fenced code block, or reads # inside one as a heading', () => {
    const markdown = [
      '## Setup',
      'Run the thing:',
      '```bash',
      '# install the deps',
      'npm install',
      '# then start it',
      'npm run dev',
      '```',
      words(40),
    ].join('\n\n');

    const chunks = chunkMarkdown(markdown, 'Note');

    expect(chunks.every((c) => c.headingPath === 'Note > Setup')).toBe(true);
    const fenced = chunks.find((c) => c.text.includes('npm install'));
    expect(fenced?.text).toContain('npm run dev');
  });

  it('folds a runt back into the passage above it', () => {
    const markdown = ['## Section', words(60), 'Just a stub.'].join('\n\n');
    const chunks = chunkMarkdown(markdown, 'Note', { targetWords: 500, minWords: 25 });

    expect(chunks).toHaveLength(1);
    expect(chunks[0].text).toContain('Just a stub.');
  });

  it('drops a note too short to be worth recalling at all', () => {
    expect(chunkMarkdown('Just three words.', 'Stub')).toEqual([]);
  });

  it('keeps prose that appears before the first heading', () => {
    const markdown = [words(40), '## Later', words(40)].join('\n\n');
    const chunks = chunkMarkdown(markdown, 'Note');

    expect(chunks[0].headingPath).toBe('Note');
    expect(chunks[1].headingPath).toBe('Note > Later');
  });

  it('handles a heading level jump without losing the parent', () => {
    const markdown = ['# Top', words(40), '#### Deep', words(40)].join('\n\n');
    const chunks = chunkMarkdown(markdown, 'Note');

    expect(chunks.map((c) => c.headingPath)).toEqual(['Note > Top', 'Note > Top > Deep']);
  });
});
