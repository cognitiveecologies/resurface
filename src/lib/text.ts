/**
 * Passages are stored exactly as written — the reveal at the end of a drill
 * has to show the real thing, not a reflowed approximation. But most notes are
 * hard-wrapped, and in markdown a single newline is not a line break, so
 * rendering the stored text verbatim produces ragged half-lines.
 *
 * This collapses soft wraps for display only. Blocks that carry meaningful
 * line structure — code fences, lists, quotes, tables — are left untouched,
 * because there a newline really is a newline.
 */

const STRUCTURED_LINE = /^\s*(?:[-*+]\s|\d+[.)]\s|>|\||#{1,6}\s)/;

export interface Block {
  text: string;
  /** True when line breaks inside this block are meaningful and must be kept. */
  preserve: boolean;
}

export function toBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let fence: string | null = null;
  let current: string[] = [];
  let fenced = false;

  const flush = () => {
    if (current.length === 0) return;
    const joined = current.join('\n');
    const structured = fenced || current.some((line) => STRUCTURED_LINE.test(line));
    blocks.push({
      text: structured ? joined : current.map((line) => line.trim()).join(' '),
      preserve: structured,
    });
    current = [];
    fenced = false;
  };

  for (const line of text.split(/\r?\n/)) {
    const fenceMatch = /^\s*(```|~~~)/.exec(line);

    if (fenceMatch && !fence) {
      flush();
      fence = fenceMatch[1];
      fenced = true;
      current.push(line);
      continue;
    }

    if (fence) {
      current.push(line);
      if (line.trim().startsWith(fence)) {
        fence = null;
        flush();
      }
      continue;
    }

    if (line.trim() === '') { flush(); continue; }
    current.push(line);
  }

  flush();
  return blocks;
}
