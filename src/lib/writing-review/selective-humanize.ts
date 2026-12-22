// ============================================================
// Selective humanization helpers — pure functions shared by the
// paragraph workspace UI (StandaloneStudio + HumanizerPanel via
// ParagraphTools) and the test suite:
//   - spliceRange: replace an exact character span (highlight-to-
//     humanize writes the Ryne result back at precise offsets).
//   - paragraphHasFlag / flaggedParagraphIndexes: "Select Flagged".
//   - planSelectiveHumanize: checked AND unlocked paragraphs only.
// No model calls — all rewriting goes through the Ryne endpoint.
// ============================================================

import { countWords } from "./document-structure";

/** Below this many words a highlighted span is usually too small for
 *  Ryne to rewrite meaningfully — the UI nudges "select the full
 *  paragraph" instead. */
export const SELECTION_HINT_WORDS = 35;

/** Server-side floor for any rehumanize payload — a paragraph or a
 *  highlighted passage must carry a few words of context. */
export const PASSAGE_MIN_WORDS = 3;

/**
 * Replace text[start:end] with `replacement` at EXACT character
 * offsets — surrounding whitespace and punctuation are preserved
 * byte-for-byte because we never re-join on token boundaries.
 * Returns null on any out-of-range input so callers fail closed
 * rather than corrupting the paragraph.
 */
export function spliceRange(text: string, start: number, end: number, replacement: string): string | null {
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  if (start < 0 || end < start || end > text.length) return null;
  return text.slice(0, start) + replacement + text.slice(end);
}

/** Paragraphs split exactly like the workspace UI (blank-line runs). */
export function splitUiParagraphs(text: string): string[] {
  return text.split(/\n{2,}/);
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** Does `paragraph` contain the flagged `needle`? Mirrors the
 *  FlaggedText renderer's tolerant matching: verbatim first, then a
 *  whitespace-normalized compare, then a normalized-prefix probe. */
export function paragraphHasFlag(paragraph: string, needle: string): boolean {
  const n = norm(needle);
  if (!n) return false;
  if (paragraph.includes(needle)) return true;
  if (norm(paragraph).includes(n)) return true;
  return paragraph.includes(n.slice(0, 30));
}

/** Indexes (0-based) of paragraphs containing ≥1 flagged sentence —
 *  what "Select Flagged" checks. */
export function flaggedParagraphIndexes(
  paragraphs: string[],
  flagged: readonly { text: string }[],
): Set<number> {
  const out = new Set<number>();
  paragraphs.forEach((p, i) => {
    if (flagged.some(f => paragraphHasFlag(p, f.text))) out.add(i);
  });
  return out;
}

/**
 * The exact set a selective batch may send to Ryne: checked AND
 * unlocked paragraphs, de-duplicated, in-range, ascending. Unchecked
 * and locked paragraphs are never part of the plan — callers splice
 * results back by index so untouched paragraphs stay byte-for-byte
 * identical.
 */
export function planSelectiveHumanize(
  paragraphs: string[],
  checked: Iterable<number>,
  locked: Iterable<number>,
): number[] {
  const lockSet = locked instanceof Set ? locked : new Set(locked);
  return [...new Set(checked)]
    .filter(i => Number.isInteger(i) && i >= 0 && i < paragraphs.length && !lockSet.has(i))
    .sort((a, b) => a - b);
}

/** Words in a highlighted span — popover label + <35-word hint. */
export function selectionWordCount(span: string): number {
  return countWords(span);
}
