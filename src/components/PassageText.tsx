import { toBlocks } from '../lib/text.ts';

/**
 * Renders a stored passage the way it was meant to read. Used everywhere a
 * passage is shown — search hits, the digest, the reveal at the end of a
 * drill — so all three stay consistent.
 */
export function PassageText({ text }: { text: string }) {
  return (
    <div className="passage">
      {toBlocks(text).map((block, i) =>
        block.preserve ? (
          <pre className="passage__pre" key={i}>{block.text}</pre>
        ) : (
          <p className="passage__p" key={i}>{block.text}</p>
        ),
      )}
    </div>
  );
}
