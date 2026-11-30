import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, openDb } from '../db.ts';
import {
  MAX_DROP_WORDS,
  applyDrops,
  cleanFormatting,
  cleanNote,
  splitBlocks,
  stripChatterFallback,
} from './clean.ts';

describe('cleanFormatting', () => {
  it('strips emoji from text and headings, and turns keycap numbers into numerals', () => {
    const out = cleanFormatting('## 🧠 Final Drill\n\n1️ **Utopian Socialism**\n\nGood ✅ idea 🔥');
    expect(out).toBe('## Final Drill\n\n1. Utopian Socialism\n\nGood idea');
    expect(cleanFormatting('1️⃣ First point')).toBe('1. First point');
  });

  it('keeps the arrows and symbols prose really uses', () => {
    expect(cleanFormatting('symbols → prediction ↔ simulation, © 2024™')).toBe(
      'symbols → prediction ↔ simulation, © 2024™',
    );
  });

  it('unwraps bold and italics, including a bold run hard-wrapped across lines', () => {
    expect(cleanFormatting('**bold** and *italic* and _also_ and __strong__')).toBe(
      'bold and italic and also and strong',
    );
    expect(cleanFormatting('**It’s reasonable to imagine\nthe nervous system as convergent.**')).toBe(
      'It’s reasonable to imagine\nthe nervous system as convergent.',
    );
  });

  it('leaves bullets, snake_case, multiplication and inline code alone', () => {
    const text = '* a bullet\n- another\n\nuse snake_case_names and 2*3*4\n\n`**not bold**` stays';
    expect(cleanFormatting(text)).toBe(text);
  });

  it('removes horizontal rules but not table separators', () => {
    expect(cleanFormatting('one\n\n---\n\ntwo\n***\n___\n')).toBe('one\n\ntwo');
    expect(cleanFormatting('| a | b |\n|---|---|\n| 1 | 2 |')).toContain('|---|---|');
  });

  it('never touches fenced code, and drops plugin query fences', () => {
    const code = '```sh\n# a comment 🔥 **kept**\n---\n```';
    expect(cleanFormatting(`before\n\n${code}\n\nafter`)).toBe(`before\n\n${code}\n\nafter`);
    expect(cleanFormatting('keep\n\n```dataview\nLIST FROM #x\n```\n\nme')).toBe('keep\n\nme');
  });

  it('removes Obsidian residue and resolves links', () => {
    const out = cleanFormatting(
      [
        '<% tp.date.now() %>Intro %%a private comment%% text ^abc123',
        '![[diagram.png]]',
        'See [[the weight of small bridges]] and [[Note#Heading|this idea]].',
        '> [!note] Remember',
        '> quoted line',
        'Tags::',
        '- [ ]',
        '#tag1 #tag2',
      ].join('\n'),
    );
    expect(out).toBe(
      'Intro text\n\nSee the weight of small bridges and this idea.\n> Remember\n> quoted line',
    );
  });

  it('removes chat-export artifacts', () => {
    expect(cleanFormatting('**ChatGPT said:**\n\nThe real point.\n\nThought for 12 seconds\n\nCopy code')).toBe(
      'The real point.',
    );
  });

  it('keeps blockquoted commentary and ordinary prose untouched', () => {
    const text =
      '> Yes, exactly. A bridge is not only something that people cross.\n\nI use the term slow crossing to describe the moment.';
    expect(cleanFormatting(text)).toBe(text);
  });
});

describe('splitBlocks / applyDrops', () => {
  it('gives each heading its own block and keeps fences whole', () => {
    expect(splitBlocks('# T\npara one\nline two\n\n```\na\n\nb\n```\n\n## S\ntext')).toEqual([
      '# T',
      'para one\nline two',
      '```\na\n\nb\n```',
      '## S',
      'text',
    ]);
  });

  it('drops chosen blocks but never a heading', () => {
    const blocks = ['# T', 'idea', 'Would you like more?'];
    const { markdown, removed } = applyDrops(blocks, [
      { index: 0, kind: 'preamble' },
      { index: 2, kind: 'offer' },
    ]);
    expect(markdown).toBe('# T\n\nidea');
    expect(removed).toEqual([{ kind: 'offer', text: 'Would you like more?' }]);
  });
});

describe('applyDrops size cap', () => {
  it('keeps a block over the cap even when the verdict says drop it', () => {
    const long = Array(MAX_DROP_WORDS + 1).fill('craft').join(' ');
    const { markdown, removed } = applyDrops(['idea', long, 'Would you like more?'], [
      { index: 1, kind: 'exercise_for_reader' },
      { index: 2, kind: 'offer' },
    ]);
    expect(markdown).toBe(`idea\n\n${long}`);
    expect(removed.map((r) => r.kind)).toEqual(['offer']);
  });
});

describe('applyDrops never drops the reader\'s own prompts', () => {
  it('ignores an instruction_to_ai verdict, since it may state their own theory', () => {
    const { markdown, removed } = applyDrops(
      ['I am building a theory about the weight of small bridges.', 'Would you like more?'],
      [
        { index: 0, kind: 'instruction_to_ai' },
        { index: 1, kind: 'offer' },
      ],
    );
    expect(markdown).toBe('I am building a theory about the weight of small bridges.');
    expect(removed.map((r) => r.kind)).toEqual(['offer']);
  });
});

describe('stripChatterFallback', () => {
  it('drops an offer block together with the menu of bullets after it', () => {
    const blocks = [
      'A real idea about gravity.',
      'Would you like me to turn these into a leaflet? I can also add:',
      '- audio playlist recs',
      '- suggested rituals',
      'Another real idea.',
    ];
    const { blocks: kept, removed } = stripChatterFallback(blocks);
    expect(kept).toEqual(['A real idea about gravity.', 'Another real idea.']);
    expect(removed.map((r) => r.kind)).toEqual(['offer', 'offer', 'offer']);
  });

  it('strips an interjection but keeps the sentence after it', () => {
    const { blocks } = stripChatterFallback(['Absolutely! Plants sense light through cryptochromes.', 'Great question!']);
    expect(blocks).toEqual(['Plants sense light through cryptochromes.']);
  });

  it('drops a lone "Here\'s the …:" lead-in', () => {
    expect(stripChatterFallback(["Here's the breakdown:", 'Body text.']).blocks).toEqual(['Body text.']);
  });

  it("leaves the reader's own conditionals alone", () => {
    const own = ['If you want to understand emergence, you have to look at scale.'];
    expect(stripChatterFallback(own).blocks).toEqual(own);
  });
});

describe('cleanNote', () => {
  beforeEach(() => { openDb(':memory:'); });
  afterEach(() => { closeDb(); });

  const body = '# T\n\nReal idea here.\n\n---\n\nWould you like me to go on?';

  it('uses the fallback without a key', async () => {
    const result = await cleanNote(body, 'T', { useAi: false });
    expect(result.markdown).toBe('# T\n\nReal idea here.');
    expect(result.final).toBe(true);
    expect(result.logistics).toBe(false);
  });

  it('applies the classifier\'s verdict, and caches it', async () => {
    let calls = 0;
    const classify = async () => {
      calls++;
      return { verdict: 'keep' as const, drop: [{ index: 1, kind: 'exercise_for_reader' as const }] };
    };
    const first = await cleanNote(body, 'T', { useAi: true, classify });
    // Blocks: [# T, Real idea here., Would you like me to go on?] — index 1 is dropped.
    expect(first.markdown).toBe('# T\n\nWould you like me to go on?');
    expect(first.removed[0].kind).toBe('exercise_for_reader');

    await cleanNote(body, 'T', { useAi: true, classify });
    expect(calls).toBe(1);
  });

  it('falls back, and reports the result as provisional, when the model fails', async () => {
    const result = await cleanNote(body, 'T', { useAi: true, classify: async () => null });
    expect(result.markdown).toBe('# T\n\nReal idea here.');
    expect(result.final).toBe(false);
  });

  it('flags a logistics note', async () => {
    const result = await cleanNote('- [ ] Giverny\n- [ ] Louvre', 'paris', {
      useAi: true,
      classify: async () => ({ verdict: 'logistics', drop: [] }),
    });
    expect(result.logistics).toBe(true);
  });

  it('keep-all does formatting only', async () => {
    const result = await cleanNote('**Keep** this.\n\nWould you like me to go on?', 'T', { keepAll: true });
    expect(result.markdown).toBe('Keep this.\n\nWould you like me to go on?');
  });
});
