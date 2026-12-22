// ============================================================
// Fact-token extraction — pulls the tokens Ryne must NOT corrupt
// (numbers, CGPAs, percentages, years, proper nouns, acronyms) out
// of an original paragraph so they can ride Ryne's preserveKeywords
// setting on a balanced re-humanize. Pure regex/string work — no
// model calls, no cost.
// ============================================================

export const FACT_TOKEN_MAX = 20;

/** Words that start sentences legitimately capitalized — never
 *  treated as proper nouns. */
const STOPWORDS = new Set([
  "The", "A", "An", "I", "In", "On", "At", "As", "It", "My", "We", "He", "She",
  "This", "That", "These", "Those", "During", "After", "Before", "While", "When",
  "However", "Moreover", "Furthermore", "Additionally", "Therefore", "Thus",
  "For", "To", "Of", "And", "But", "Or", "If", "By", "From", "With",
]);

/**
 * Extract the fact-bearing tokens of a paragraph:
 *  - numbers with units/notation (9.3, 85%, 3.8/10, $40,000, 12th)
 *  - 4-digit years (2019–2099)
 *  - ALL-CAPS acronyms (CGPA, IIT, NASA — 2+ letters)
 *  - consecutive capitalized words as proper-noun phrases
 *    ("University of Toronto", "Google India")
 * Returned deduped, longest-first, capped at `max`.
 */
export function extractFactTokens(text: string | null | undefined, max = FACT_TOKEN_MAX): string[] {
  const src = (text ?? "").replace(/\s+/g, " ").trim();
  if (!src) return [];
  const found = new Set<string>();

  // Numbers with optional unit/notation — CGPA 9.3, 85%, 3.8/10, $40,000.
  for (const m of src.matchAll(/[$€£]?\d[\d,]*(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?%?(?:st|nd|rd|th)?/g)) {
    const t = m[0].trim();
    if (t.replace(/[$€£,.%/ ]/g, "").length >= 2 || /\d\.\d/.test(t)) found.add(t);
  }
  // 4-digit years.
  for (const m of src.matchAll(/\b(19|20)\d{2}\b/g)) found.add(m[0]);
  // ALL-CAPS acronyms (2+ letters, not sentence "I").
  for (const m of src.matchAll(/\b[A-Z]{2,}\b/g)) {
    if (m[0] !== "I") found.add(m[0]);
  }
  // Proper-noun phrases — runs of capitalized words (allowing
  // of/the/de connectors), plus lone mid-sentence capitalized words.
  const wordRe = /[A-Z][a-zA-Z'&.-]+/g;
  let m: RegExpExecArray | null;
  while ((m = wordRe.exec(src))) {
    const start = m.index;
    const atSentenceStart = start === 0 || /[.!?]\s$/.test(src.slice(Math.max(0, start - 2), start));
    let end = wordRe.lastIndex;
    let rest = src.slice(end);
    while (true) {
      const rm = rest.match(/^(?:\s+(?:of|the|for|and|de|da|di|in)\s+|\s+)[A-Z][a-zA-Z'&.-]+/);
      if (!rm) break;
      end += rm[0].length;
      rest = src.slice(end);
    }
    const phrase = src.slice(start, end).replace(/\s+/g, " ").trim();
    const first = phrase.split(/\s+/)[0];
    // Sentence-start single words and common openers are not proper nouns.
    if (phrase === first && (atSentenceStart || STOPWORDS.has(phrase))) continue;
    if (STOPWORDS.has(first)) continue;
    found.add(phrase);
    wordRe.lastIndex = end;
  }

  return [...found]
    .sort((a, b) => b.length - a.length)
    .slice(0, Math.max(1, Math.min(50, max)));
}
