import { createHash } from 'node:crypto';

import { CLEAN_MODEL, hasAi } from '../ai/client.ts';
import { classifyNote, type DropKind, type NoteVerdict } from '../ai/clean.ts';
import * as store from '../store.ts';
import { countWords } from './chunk.ts';

/**
 * Note body → the part of it worth recalling.
 *
 * Much of the vault is pasted from ChatGPT, so a note arrives as ideas wrapped
 * in conversation and markdown noise. This sits between "read the note" and
 * "chunk it", and every ingest path goes through it.
 *
 * Three layers, cheapest and safest first:
 *
 *   1. `cleanFormatting` — always, in code. Emoji, emphasis markers, rules and
 *      Obsidian residue. Cannot lose a word of content.
 *   2. An AI pass that *selects* blocks to drop (`ai/clean.ts`). It never
 *      rewrites; its verdicts are cached.
 *   3. `stripChatterFallback` — a conservative pattern pass used when the AI
 *      pass isn't available, so the app is usable with no key.
 *
 * The vault files themselves are never modified; this only shapes what
 * Resurface stores.
 */

/**
 * Bump when the rules or the prompt change meaningfully. It's folded into each
 * note's content hash, so the next ingest re-cleans everything.
 */
export const CLEAN_VERSION = 3;

export interface Removal {
  kind: DropKind;
  text: string;
}

export interface CleanedNote {
  markdown: string;
  /** The note as a whole is plans or lists, not ideas — it gets no passages. */
  logistics: boolean;
  removed: Removal[];
  /**
   * False when the AI pass was wanted but unavailable, so the note was cleaned
   * by the fallback and is worth re-cleaning once the model can be reached.
   */
  final: boolean;
  wordsBefore: number;
  wordsAfter: number;
}

/* ------------------------------------------------------------------ *
 * Layer 1: formatting (deterministic, content-preserving)
 * ------------------------------------------------------------------ */

interface Region {
  lines: string[];
  fenced: boolean;
}

/** Splits into alternating prose and fenced-code regions. A fence is never edited. */
function splitRegions(markdown: string): Region[] {
  const regions: Region[] = [];
  let current: Region = { lines: [], fenced: false };
  let fence: string | null = null;

  const push = () => {
    if (current.lines.length > 0) regions.push(current);
  };

  for (const line of markdown.split(/\r?\n/)) {
    const opener = /^\s*(```|~~~)/.exec(line);

    if (!fence && opener) {
      push();
      current = { lines: [line], fenced: true };
      fence = opener[1];
      continue;
    }

    if (fence) {
      current.lines.push(line);
      if (line.trim().startsWith(fence) && current.lines.length > 1) {
        fence = null;
        push();
        current = { lines: [], fenced: false };
      }
      continue;
    }

    current.lines.push(line);
  }

  push();
  return regions;
}

/** Fenced blocks that are Obsidian plugin queries, not content. */
const PLUGIN_FENCE = /^\s*(?:```|~~~)\s*(?:dataview|dataviewjs|query|tasks|templater)\b/i;

/** Emoji and their joiners — but not ©®™ or the arrows prose actually uses. */
const EMOJI = /(?![©®™↔↕↖↗↘↙])\p{Extended_Pictographic}|[︎️⃣‍]/gu;

/** Lines that are pure chat-export artifacts, unambiguous enough to drop always. */
const CHAT_ARTIFACT_LINE =
  /^\s*(?:#{1,6}\s*)?(?:(?:chatgpt said|you said)\s*:?|(?:user|assistant|chatgpt|claude|gpt-[\w.-]+)\s*:|thought for [\w ]+|reasoned for [\w ]+|copy code)\s*$/i;

/** Splits on inline code spans, so emphasis and emoji handling can skip them. */
function mapOutsideInlineCode(text: string, fn: (segment: string) => string): string {
  return text
    .split(/(`[^`\n]*`)/)
    .map((part, i) => (i % 2 === 1 ? part : fn(part)))
    .join('');
}

function unwrapEmphasis(paragraph: string): string {
  return mapOutsideInlineCode(paragraph, (segment) =>
    segment
      .replace(/\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*/g, '$1')
      .replace(/(?<![\w_])__(?=\S)([\s\S]+?)(?<=\S)__(?![\w_])/g, '$1')
      // A single `*`: never a bullet (`* item` has a space) and never `2*3`.
      .replace(/(?<![*\w])\*(?=[^\s*])([\s\S]+?)(?<=[^\s*])\*(?![*\w])/g, '$1')
      // Never snake_case: the underscore must not touch a word character outside.
      .replace(/(?<![\w_])_(?=[^\s_])([\s\S]+?)(?<=[^\s_])_(?![\w_])/g, '$1')
      .replace(/\*\*/g, ''),
  );
}

function cleanProse(text: string): string {
  let out = text
    .replace(/<%[\s\S]*?%>/g, '') // Templater
    .replace(/%%[\s\S]*?%%/g, '') // Obsidian comments
    .replace(/!\[\[[^\]]*\]\]/g, '') // embeds
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // images
    .replace(/\[\[([^\]|#]*)[^\]|]*\|([^\]]+)\]\]/g, '$2') // [[target|alias]]
    .replace(/\[\[([^\]|#]+)(?:#[^\]]*)?\]\]/g, '$1') // [[target]]
    // Rules go before emphasis: `***` would otherwise be eaten as a bold marker.
    .split('\n')
    .filter((line) => !/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line))
    .join('\n');

  // Emphasis first, paragraph by paragraph, so a bold run that was hard-wrapped
  // across lines is still matched but never reaches across a blank line.
  out = out
    .split(/(\n[ \t]*\n)/)
    .map((part, i) => (i % 2 === 1 ? part : unwrapEmphasis(part)))
    .join('');

  const lines: string[] = [];
  for (const raw of out.split('\n')) {
    let line = mapOutsideInlineCode(raw, (segment) =>
      segment.replace(/^(\d{1,2})[️⃣]+/, '$1.').replace(EMOJI, ''),
    );

    line = line
      .replace(/^(\s*>\s*)\[![\w-]+\][+-]?\s*/, '$1') // callout marker
      .replace(/\s\^[A-Za-z0-9-]+\s*$/, '') // block id
      .replace(/(?<=\S)[ \t]{2,}(?=\S)/g, ' ')
      .replace(/[ \t]+$/, '');

    if (/^\s*>\s*$/.test(line)) { lines.push(''); continue; } // empty quote line
    if (/^#{1,6}\s*$/.test(line)) continue; // heading emptied by emoji removal
    if (/^\s*[-*+]\s*\[ \]\s*$/.test(line)) continue; // empty checkbox
    if (/^[\w ]+::\s*$/.test(line)) continue; // empty inline field
    if (/^(?:\s*#[\w/-]+)+\s*$/.test(line)) continue; // line of nothing but #tags
    if (CHAT_ARTIFACT_LINE.test(line)) continue;

    lines.push(line);
  }

  return lines.join('\n');
}

export function cleanFormatting(markdown: string): string {
  const parts: string[] = [];

  for (const region of splitRegions(markdown)) {
    const text = region.lines.join('\n');
    if (region.fenced) {
      if (!PLUGIN_FENCE.test(region.lines[0])) parts.push(text);
    } else {
      parts.push(cleanProse(text));
    }
  }

  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/* ------------------------------------------------------------------ *
 * Blocks
 * ------------------------------------------------------------------ */

const HEADING = /^#{1,6}\s+\S/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;

/**
 * Paragraphs, whole fenced blocks, and each heading on its own. The unit the
 * AI pass numbers and the unit either pass can drop.
 */
export function splitBlocks(markdown: string): string[] {
  const blocks: string[] = [];
  let buffer: string[] = [];
  let fence: string | null = null;

  const flush = () => {
    const text = buffer.join('\n').trim();
    if (text) blocks.push(text);
    buffer = [];
  };

  for (const line of markdown.split('\n')) {
    const opener = /^\s*(```|~~~)/.exec(line);

    if (fence) {
      buffer.push(line);
      if (line.trim().startsWith(fence)) { fence = null; flush(); }
      continue;
    }
    if (opener) {
      flush();
      fence = opener[1];
      buffer.push(line);
      continue;
    }
    if (HEADING.test(line)) {
      flush();
      buffer.push(line);
      flush();
      continue;
    }
    if (line.trim() === '') { flush(); continue; }
    buffer.push(line);
  }

  flush();
  return blocks;
}

export const isHeadingBlock = (block: string): boolean => HEADING.test(block) && !block.includes('\n');

/**
 * Real chatter is short — across a 184-note vault the longest legitimate drop
 * was 135 words. A block far beyond that is almost certainly the reader's own
 * writing the model misread (one 1,300-word craft-notes list was flagged as an
 * "exercise"), so it is kept whatever the verdict says.
 */
export const MAX_DROP_WORDS = 300;

/**
 * Verdict kinds that are never acted on. `instruction_to_ai` is a prompt
 * the reader typed to the assistant — but several of those state their own theories
 * ("the theory I'm building about small bridges…"), and losing a real
 * idea is far worse than keeping a stray prompt. Cached verdicts may still
 * carry the kind, so this is enforced here rather than only in the prompt.
 */
const NEVER_DROP_KINDS: ReadonlySet<DropKind> = new Set<DropKind>(['instruction_to_ai']);

/**
 * Drops the chosen blocks. Headings are never dropped — an empty section
 * simply isn't emitted — and neither is any block over `MAX_DROP_WORDS`.
 */
export function applyDrops(
  blocks: string[],
  drops: { index: number; kind: DropKind }[],
): { markdown: string; removed: Removal[] } {
  const kindByIndex = new Map(drops.map((drop) => [drop.index, drop.kind]));
  const kept: string[] = [];
  const removed: Removal[] = [];

  blocks.forEach((block, index) => {
    const kind = kindByIndex.get(index);
    if (kind && !NEVER_DROP_KINDS.has(kind) && !isHeadingBlock(block) && countWords(block) <= MAX_DROP_WORDS) {
      removed.push({ kind, text: block });
    }
    else kept.push(block);
  });

  return { markdown: kept.join('\n\n'), removed };
}

/* ------------------------------------------------------------------ *
 * Layer 3: conservative fallback, for when the model isn't available
 * ------------------------------------------------------------------ */

/**
 * An assistant offering more. Deliberately narrow: "If you want to understand
 * X" opens plenty of real sentences, so the conditional forms require "me"/"I".
 */
const OFFER_START =
  /^(?:also[,—–-]\s*)?(?:would you like|want me to|do you want me to|shall i|should i (?:also )?(?:turn|make|create|put|write|draft|generate|map)|let me know|if you(?:'|’)d like[, ]+(?:i|me)\b|if you want[, ]+(?:i|me)\b|i can (?:also|turn|make|create|put|generate|help|draft|map)\b|hope this helps)/i;

const INTERJECTION =
  /^(?:great question|good question|excellent question|absolutely|sure|of course|certainly|great|exactly)\s*[!.,—–-]+\s*/i;

const HERE_IS_LEADIN = /^here(?:'|’)s (?:a|an|the|your|my|one)\b[^\n]*:\s*$/i;

export function stripChatterFallback(blocks: string[]): { blocks: string[]; removed: Removal[] } {
  const out: string[] = [];
  const removed: Removal[] = [];
  let inMenu = false;

  for (const original of blocks) {
    let block = original;
    const trimmed = block.trim();

    if (inMenu) {
      if (LIST_ITEM.test(trimmed)) {
        removed.push({ kind: 'offer', text: original });
        continue;
      }
      inMenu = false;
    }

    if (!isHeadingBlock(block) && OFFER_START.test(trimmed)) {
      removed.push({ kind: 'offer', text: original });
      // "I can also add:" is followed by a menu of bullets that goes with it.
      inMenu = /:\s*$/.test(trimmed);
      continue;
    }

    if (!isHeadingBlock(block) && HERE_IS_LEADIN.test(trimmed) && !trimmed.includes('\n')) {
      removed.push({ kind: 'preamble', text: original });
      continue;
    }

    const stripped = block.replace(INTERJECTION, '');
    if (stripped !== block) {
      if (stripped.trim() === '') {
        removed.push({ kind: 'preamble', text: original });
        continue;
      }
      block = stripped.charAt(0).toUpperCase() + stripped.slice(1);
    }

    out.push(block);
  }

  return { blocks: out, removed };
}

/* ------------------------------------------------------------------ *
 * Orchestration
 * ------------------------------------------------------------------ */

export interface CleanOptions {
  /** Frontmatter `resurface: keep-all` — formatting only, no chatter removal. */
  keepAll?: boolean;
  /** Injected in tests; defaults to the Anthropic-backed classifier. */
  classify?: (title: string, blocks: string[]) => Promise<NoteVerdict | null>;
  /** Whether the AI pass is wanted. Defaults to whether a key is configured. */
  useAi?: boolean;
}

function verdictKey(title: string, blocks: string[]): string {
  return createHash('sha256')
    .update(`v${CLEAN_VERSION}\n${CLEAN_MODEL}\n${title}\n${blocks.join('\u0000')}`)
    .digest('hex');
}

async function verdictFor(
  title: string,
  blocks: string[],
  classify: NonNullable<CleanOptions['classify']>,
): Promise<NoteVerdict | null> {
  const key = verdictKey(title, blocks);
  const cached = store.getCleanVerdict(key);
  if (cached) return JSON.parse(cached) as NoteVerdict;

  const fresh = await classify(title, blocks);
  if (fresh) store.putCleanVerdict(key, CLEAN_VERSION, JSON.stringify(fresh));
  return fresh;
}

export async function cleanNote(body: string, title: string, options: CleanOptions = {}): Promise<CleanedNote> {
  const wordsBefore = countWords(body);
  const formatted = cleanFormatting(body);

  if (options.keepAll) {
    return { markdown: formatted, logistics: false, removed: [], final: true, wordsBefore, wordsAfter: countWords(formatted) };
  }

  const blocks = splitBlocks(formatted);
  const wantAi = options.useAi ?? hasAi();
  const verdict = wantAi ? await verdictFor(title, blocks, options.classify ?? classifyNote) : null;

  if (verdict) {
    const { markdown, removed } = applyDrops(blocks, verdict.drop);
    return {
      markdown,
      logistics: verdict.verdict === 'logistics',
      removed,
      final: true,
      wordsBefore,
      wordsAfter: countWords(markdown),
    };
  }

  const { blocks: kept, removed } = stripChatterFallback(blocks);
  const markdown = kept.join('\n\n');
  return {
    markdown,
    logistics: false,
    removed,
    // Only provisional if the model was wanted and couldn't be reached.
    final: !wantAi,
    wordsBefore,
    wordsAfter: countWords(markdown),
  };
}
