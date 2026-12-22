// ============================================================
// Humanizer Fine-Tune — counselor-facing presets normalized and
// mapped server-side. The UI ships plain preset names; only this
// module decides what they mean for Ryne `settings` (balanced only)
// and the post-humanize proofreader (all modes).
// ============================================================

export const FINE_TUNE_STRENGTHS = ["conservative", "standard", "strong"] as const;
export const FINE_TUNE_LENGTH_LOCKS = ["strict", "standard", "flexible"] as const;
export type FineTuneStrength = (typeof FINE_TUNE_STRENGTHS)[number];
export type FineTuneLengthLock = (typeof FINE_TUNE_LENGTH_LOCKS)[number];

/** Validated fine-tune state after server-side clamping. */
export interface HumanizerFineTune {
  strength: FineTuneStrength;
  lengthLock: FineTuneLengthLock;
  /** Free-form target country ("US", "Canada", …) — drives Ryne
   *  `regionalStyle` on balanced and proofreader spelling everywhere. */
  country?: string;
  useWritingDna: boolean;
}

/** Rewrite Strength → Ryne creativityLevel (balanced only). Lower
 *  than Ryne's 70 default so facts and tense survive the rewrite. */
export const STRENGTH_CREATIVITY: Record<FineTuneStrength, number> = {
  conservative: 35,
  standard: 45,
  strong: 65,
};

/** Word Limit → Ryne length bounds (balanced only). */
export const LENGTH_LOCK_RYNE: Record<FineTuneLengthLock, { lengthRatio: number; maxLengthVariation: number }> = {
  strict:   { lengthRatio: 0.96, maxLengthVariation: 5 },
  standard: { lengthRatio: 0.98, maxLengthVariation: 5 },
  flexible: { lengthRatio: 1.0,  maxLengthVariation: 15 },
};

/** Expansion share the proofreader trims back toward the original
 *  length: strict trims >8%, standard >12%, flexible skips aggressive
 *  trimming entirely (null). Applied on every mode — titan/apex have
 *  no Ryne settings, so the proofreader IS their length control. */
export const LENGTH_LOCK_TRIM_SHARE: Record<FineTuneLengthLock, number | null> = {
  strict: 0.08,
  standard: 0.12,
  flexible: null,
};

/** Clamp a raw request-body `fineTune` object to the allow-lists.
 *  Unknown values fall back to the defaults — never thrown. */
export function normalizeFineTune(raw: any, defaults?: { country?: string | null }): HumanizerFineTune {
  const ft = raw && typeof raw === "object" ? raw : {};
  const country = typeof ft.country === "string" && ft.country.trim()
    ? ft.country.trim().slice(0, 64)
    : (defaults?.country?.trim() || undefined);
  return {
    strength: (FINE_TUNE_STRENGTHS as readonly string[]).includes(ft.strength) ? ft.strength : "standard",
    lengthLock: (FINE_TUNE_LENGTH_LOCKS as readonly string[]).includes(ft.lengthLock) ? ft.lengthLock : "standard",
    country,
    useWritingDna: ft.useWritingDna === true,
  };
}

/** writingDna carries an authentic sample of the student's own writing
 *  for style matching — capped and whitespace-sanitized before it ever
 *  reaches the wire. `null`/empty input omits the field entirely. */
export const WRITING_DNA_MAX_CHARS = 3_000;
export function writingDnaSnippet(text: string | null | undefined): string | undefined {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, WRITING_DNA_MAX_CHARS) : undefined;
}
