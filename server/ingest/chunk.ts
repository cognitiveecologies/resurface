/**
 * Markdown → passages.
 *
 * Chunk size is the quietly load-bearing decision in this whole app. Too small
 * and a passage has no context, so both the embedding and the recall cue are
 * mush. Too large and one passage holds four ideas, which makes "tell me what
 * you remember" an unfair question and makes coverage scoring meaningless.
 * Sections under a heading are the natural unit; oversized ones split at
 * paragraph boundaries, undersized ones merge forward rather than being
 * emitted as a fragment.
 */

export interface Chunk {
  text: string;
  /** "Note title > Section > Subsection", or just the title at the top level. */
  headingPath: string;
}

export interface ChunkOptions {
  /** Split a section once it passes this many words. */
  targetWords?: number;
  /** Never emit a passage shorter than this; merge it forward instead. */
  minWords?: number;
}

const DEFAULT_TARGET_WORDS = 220;
const DEFAULT_MIN_WORDS = 25;

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

/* ------------------------------------------------------------------ *
 * Frontmatter
 * ------------------------------------------------------------------ */

export interface Frontmatter {
  [key: string]: string | string[];
}

/**
 * A deliberately minimal YAML reader — enough for `key: value`, inline
 * `[a, b]` lists, and `-` block lists, which is all Obsidian frontmatter
 * actually contains. Pulling in a full YAML parser to read a `tags:` line
 * isn't worth the dependency, and anything it can't parse is skipped rather
 * than throwing, because a malformed header must not fail a whole ingest.
 */
export function parseFrontmatter(raw: string): { frontmatter: Frontmatter; body: string } {
  if (!raw.startsWith('---')) return { frontmatter: {}, body: raw };

  const lines = raw.split(/\r?\n/);
  if (lines[0].trim() !== '---') return { frontmatter: {}, body: raw };

  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
  if (end === -1) return { frontmatter: {}, body: raw };

  const frontmatter: Frontmatter = {};
  let currentKey: string | null = null;

  for (const line of lines.slice(1, end)) {
    const listItem = /^\s*-\s+(.*)$/.exec(line);
    if (listItem && currentKey) {
      const existing = frontmatter[currentKey];
      const value = unquote(listItem[1]);
      frontmatter[currentKey] = Array.isArray(existing) ? [...existing, value] : [value];
      continue;
    }

    const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!pair) continue;

    const [, key, rest] = pair;
    currentKey = key;
    const value = rest.trim();

    if (value === '') {
      // A block list follows on the next lines.
      frontmatter[key] = [];
    } else if (value.startsWith('[') && value.endsWith(']')) {
      frontmatter[key] = value
        .slice(1, -1)
        .split(',')
        .map((part) => unquote(part.trim()))
        .filter(Boolean);
    } else {
      frontmatter[key] = unquote(value);
    }
  }

  return { frontmatter, body: lines.slice(end + 1).join('\n') };
}

function unquote(value: string): string {
  return value.replace(/^["']|["']$/g, '').trim();
}

/** Reads whichever of the usual keys carries a real date, if any. */
export function frontmatterDate(frontmatter: Frontmatter): string | null {
  for (const key of ['created', 'date', 'Created', 'Date', 'created_at']) {
    const value = frontmatter[key];
    if (typeof value !== 'string') continue;
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return null;
}

export function frontmatterTags(frontmatter: Frontmatter): string[] {
  const raw = frontmatter.tags ?? frontmatter.tag;
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : raw.split(/[,\s]+/);
  return list.map((tag) => tag.replace(/^#/, '').trim()).filter(Boolean);
}

/* ------------------------------------------------------------------ *
 * Chunking
 * ------------------------------------------------------------------ */

interface Section {
  headingPath: string;
  blocks: string[];
}

/**
 * Splits a note into sections by heading, then splits oversized sections at
 * paragraph boundaries. Fenced code blocks are never split and never treated
 * as headings — a `#` comment inside a shell block is not a section.
 */
export function chunkMarkdown(markdown: string, title: string, options: ChunkOptions = {}): Chunk[] {
  const targetWords = options.targetWords ?? DEFAULT_TARGET_WORDS;
  const minWords = options.minWords ?? DEFAULT_MIN_WORDS;

  const sections = splitIntoSections(markdown, title);
  const chunks: Chunk[] = [];

  for (const section of sections) {
    for (const text of packBlocks(section.blocks, targetWords)) {
      chunks.push({ text, headingPath: section.headingPath });
    }
  }

  return mergeRunts(chunks, minWords);
}

function splitIntoSections(markdown: string, title: string): Section[] {
  const lines = markdown.split(/\r?\n/);
  const sections: Section[] = [];
  // Index 0 is the note title, so a `##` heading lands at depth 2 naturally.
  const headingStack: string[] = [title];

  let current: Section = { headingPath: title, blocks: [] };
  let buffer: string[] = [];
  let inFence = false;

  const flushBlock = () => {
    const text = buffer.join('\n').trim();
    if (text) current.blocks.push(text);
    buffer = [];
  };

  const flushSection = () => {
    flushBlock();
    if (current.blocks.length > 0) sections.push(current);
  };

  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      buffer.push(line);
      continue;
    }

    if (inFence) {
      buffer.push(line);
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushSection();
      const depth = heading[1].length;
      const text = heading[2].trim();
      headingStack.length = Math.min(headingStack.length, depth);
      headingStack[depth] = text;
      current = { headingPath: headingStack.filter(Boolean).join(' > '), blocks: [] };
      continue;
    }

    if (line.trim() === '') {
      flushBlock();
      continue;
    }

    buffer.push(line);
  }

  flushSection();
  return sections;
}

/** Greedily fills passages up to `targetWords`, breaking only between blocks. */
function packBlocks(blocks: string[], targetWords: number): string[] {
  const out: string[] = [];
  let current: string[] = [];
  let words = 0;

  for (const block of blocks) {
    const blockWords = countWords(block);

    // A single block bigger than the target is emitted alone rather than
    // being cut mid-paragraph — a passage that starts mid-sentence is worse
    // than one that runs long.
    if (blockWords >= targetWords) {
      if (current.length) { out.push(current.join('\n\n')); current = []; words = 0; }
      out.push(block);
      continue;
    }

    if (words + blockWords > targetWords && current.length) {
      out.push(current.join('\n\n'));
      current = [];
      words = 0;
    }

    current.push(block);
    words += blockWords;
  }

  if (current.length) out.push(current.join('\n\n'));
  return out;
}

/**
 * Folds a too-short passage back into the preceding one from the same section.
 * A one-line stub isn't something you can be asked to recall, but it's usually
 * a real trailing thought belonging to the passage before it.
 */
function mergeRunts(chunks: Chunk[], minWords: number): Chunk[] {
  const out: Chunk[] = [];

  for (const chunk of chunks) {
    if (countWords(chunk.text) >= minWords) {
      out.push(chunk);
      continue;
    }
    const previous = out.length === 0 ? null : out[out.length - 1];
    if (previous && previous.headingPath === chunk.headingPath) {
      previous.text = `${previous.text}\n\n${chunk.text}`;
    } else {
      out.push(chunk);
    }
  }

  // Anything still too short and alone in its section isn't worth a passage.
  return out.filter((chunk) => countWords(chunk.text) >= minWords);
}
