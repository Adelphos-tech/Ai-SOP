// ============================================================
// Smart Profiler — IELTS Writing-Weighted Calibration (Phase 1)
// ============================================================
// The SOP's writing register must never exceed the candidate's
// demonstrated Writing ability. IELTS Writing sub-band is the
// primary signal; TOEFL iBT / PTE / Duolingo writing scores map to
// an estimated band; a counselor override wins over everything.

export type IeltsTierId = "BAND_5_5_6_0" | "BAND_6_5" | "BAND_7_0_7_5" | "BAND_8_0_PLUS";

export interface IeltsTier {
  id: IeltsTierId;
  /** Display label, e.g. "IELTS 5.5–6.0" */
  label: string;
  cefr: string;
  /** Plain-English explanation shown in the UI. */
  explanation: string;
  vocabularyRules: string[];
  sentenceGuidance: string;
  /** Invariant across all tiers — never fake errors. */
  grammarRule: string;
}

const GRAMMAR_RULE =
  "Write clean, correct grammar throughout — never inject artificial typos or mistakes to mimic a lower band.";

export const IELTS_TIERS: Record<IeltsTierId, IeltsTier> = {
  BAND_5_5_6_0: {
    id: "BAND_5_5_6_0",
    label: "Band 5.5–6.0",
    cefr: "B2 (modest–competent user)",
    explanation:
      "Candidate writes at a modest–competent level. The SOP should read like a careful, sincere student — simple, honest sentences with correct grammar, not polished consultancy prose.",
    vocabularyRules: [
      "Prefer common, everyday academic vocabulary over sophisticated synonyms",
      "Avoid idioms, flourishes and rare words the candidate is unlikely to write",
      "Short concrete nouns and verbs; no thesaurus-style substitutions",
    ],
    sentenceGuidance:
      "Mostly simple and compound sentences (8–15 words). Occasional short complex sentences are fine. No long multi-clause constructions.",
    grammarRule: GRAMMAR_RULE,
  },
  BAND_6_5: {
    id: "BAND_6_5",
    label: "Band 6.5",
    cefr: "B2+ (competent user)",
    explanation:
      "Candidate is a competent writer with some range. The SOP can mix straightforward and more complex sentences, with moderate academic vocabulary.",
    vocabularyRules: [
      "Standard academic vocabulary is fine; use a more precise word only where it clearly helps",
      "Limited use of field-specific terms the candidate demonstrably knows",
      "Avoid ornate or literary phrasing",
    ],
    sentenceGuidance:
      "Mix of simple, compound and complex sentences (10–20 words typical, occasional longer). Paragraphs stay tidy and easy to follow.",
    grammarRule: GRAMMAR_RULE,
  },
  BAND_7_0_7_5: {
    id: "BAND_7_0_7_5",
    label: "Band 7.0–7.5",
    cefr: "C1 (good user)",
    explanation:
      "Candidate is a strong writer. The SOP can carry a confident academic voice with varied structures and precise vocabulary.",
    vocabularyRules: [
      "Full academic register with precise word choice",
      "Field-appropriate terminology used naturally",
      "Measured rhetorical devices are acceptable but not required",
    ],
    sentenceGuidance:
      "Comfortable with varied sentence lengths (12–25 words), complex structures and clear signposting between ideas.",
    grammarRule: GRAMMAR_RULE,
  },
  BAND_8_0_PLUS: {
    id: "BAND_8_0_PLUS",
    label: "Band 8.0+",
    cefr: "C1–C2 (very good–expert user)",
    explanation:
      "Candidate writes at an expert level. The SOP may use a sophisticated, fully fluent register with nuanced phrasing.",
    vocabularyRules: [
      "Sophisticated vocabulary and nuanced phrasing are appropriate",
      "Rhetorical range is welcome — vary emphasis, cadence and tone",
    ],
    sentenceGuidance:
      "Free range — short punchy lines and longer layered sentences both fit, as long as flow stays natural.",
    grammarRule: GRAMMAR_RULE,
  },
};

// ---------- band math ----------

export type ManualOverride =
  | "Auto" | "5.5" | "6.0" | "6.5" | "7.0" | "7.5" | "8.0" | "8.5+";
export const MANUAL_OVERRIDE_VALUES: ManualOverride[] = [
  "Auto", "5.5", "6.0", "6.5", "7.0", "7.5", "8.0", "8.5+",
];

export function bandToTier(band: number): IeltsTierId {
  if (band >= 8.0) return "BAND_8_0_PLUS";
  if (band >= 7.0) return "BAND_7_0_7_5";
  if (band >= 6.5) return "BAND_6_5";
  return "BAND_5_5_6_0";
}

const OVERRIDE_BAND: Record<Exclude<ManualOverride, "Auto">, number> = {
  "5.5": 5.5, "6.0": 6.0, "6.5": 6.5, "7.0": 7.0, "7.5": 7.5, "8.0": 8.0, "8.5+": 8.5,
};

/** Fallback mappings → approximate IELTS band for the writing register. */
export function toeflWritingToBand(score: number): number {
  if (score >= 30) return 8.0;
  if (score >= 28) return 7.5;
  if (score >= 24) return 7.0;
  if (score >= 21) return 6.5;
  if (score >= 17) return 6.0;
  return 5.5;
}
export function pteWritingToBand(score: number): number {
  if (score >= 85) return 8.0;
  if (score >= 76) return 7.5;
  if (score >= 65) return 7.0;
  if (score >= 58) return 6.5;
  if (score >= 50) return 6.0;
  return 5.5;
}
export function duolingoToBand(score: number): number {
  if (score >= 145) return 8.0;
  if (score >= 130) return 7.5;
  if (score >= 115) return 7.0;
  if (score >= 100) return 6.5;
  if (score >= 85) return 6.0;
  return 5.5;
}

export interface EnglishSubScores {
  test: "IELTS" | "TOEFL" | "PTE" | "DUOLINGO" | string;
  listening?: number | null;
  reading?: number | null;
  writing?: number | null;
  speaking?: number | null;
  overall?: number | null;
}

export interface EnglishCalibration {
  tier: IeltsTierId;
  /** Human-readable basis, e.g. "IELTS Writing 6.0" or "Estimated from TOEFL". */
  basis: string;
  /** The band the register is calibrated to (writing-weighted). */
  calibratedBand: number;
  /** Set when overall > writing — visible gap warning for the counselor. */
  gapNote: string | null;
  subScores: EnglishSubScores | null;
  manualOverride: ManualOverride;
  estimated: boolean;
}

/**
 * Compute the calibration. Priority:
 *   1. Manual override (any value other than "Auto")
 *   2. IELTS Writing sub-band (never write above demonstrated Writing)
 *   3. IELTS Overall when Writing is absent
 *   4. TOEFL / PTE / Duolingo writing → estimated band
 *   5. No score → conservative BAND_6_5 default, flagged estimated
 */
export function computeEnglishCalibration(opts: {
  subScores?: EnglishSubScores | null;
  manualOverride?: ManualOverride | null;
}): EnglishCalibration {
  const sub = opts.subScores ?? null;
  const override = opts.manualOverride ?? "Auto";

  if (override !== "Auto" && OVERRIDE_BAND[override] != null) {
    const band = OVERRIDE_BAND[override];
    return {
      tier: bandToTier(band), basis: `Manual override — Band ${override}`,
      calibratedBand: band, gapNote: null, subScores: sub,
      manualOverride: override, estimated: false,
    };
  }

  const nonIelts = ["TOEFL", "PTE", "DUOLINGO"].includes(String(sub?.test ?? ""));
  // Untagged scores only count as IELTS when they sit on the 0–9 band scale.
  const looksIelts = sub?.test === "IELTS"
    || (!!sub && !nonIelts && [sub.writing, sub.overall].every(v => v == null || v <= 9));
  if (looksIelts) {
    const writing = sub?.writing ?? null;
    const overall = sub?.overall ?? null;
    if (writing != null) {
      const gap = overall != null && overall - writing >= 1.0
        ? `Overall ${overall} but Writing ${writing} — calibrated to the lower Writing band so the SOP does not outwrite the candidate.`
        : null;
      return {
        tier: bandToTier(writing), basis: `IELTS Writing ${writing.toFixed(1)}`,
        calibratedBand: writing, gapNote: gap, subScores: sub,
        manualOverride: "Auto", estimated: false,
      };
    }
    if (overall != null) {
      return {
        tier: bandToTier(overall), basis: `IELTS Overall ${overall.toFixed(1)} (Writing sub-score not found)`,
        calibratedBand: overall, gapNote: null, subScores: sub,
        manualOverride: "Auto", estimated: false,
      };
    }
  }

  if (sub?.test === "TOEFL" && sub.writing != null) {
    const band = toeflWritingToBand(sub.writing);
    return {
      tier: bandToTier(band), basis: `Estimated from TOEFL iBT Writing ${sub.writing}`,
      calibratedBand: band, gapNote: null, subScores: sub,
      manualOverride: "Auto", estimated: true,
    };
  }
  if (sub?.test === "PTE" && sub.writing != null) {
    const band = pteWritingToBand(sub.writing);
    return {
      tier: bandToTier(band), basis: `Estimated from PTE Academic Writing ${sub.writing}`,
      calibratedBand: band, gapNote: null, subScores: sub,
      manualOverride: "Auto", estimated: true,
    };
  }
  if (sub?.test === "DUOLINGO" && sub.overall != null) {
    const band = duolingoToBand(sub.overall);
    return {
      tier: bandToTier(band), basis: `Estimated from Duolingo English Test ${sub.overall}`,
      calibratedBand: band, gapNote: null, subScores: sub,
      manualOverride: "Auto", estimated: true,
    };
  }

  return {
    tier: "BAND_6_5", basis: "No English test score found — defaulting to Band 6.5",
    calibratedBand: 6.5, gapNote: null, subScores: sub,
    manualOverride: "Auto", estimated: true,
  };
}

// ---------- Phase 2: SOP calibration check ----------

/** UI label for the pill — "(est.)" is reserved for real test conversions. */
export function calibrationDisplayBasis(cal: EnglishCalibration | null | undefined): string {
  if (!cal) return "—";
  const hasScore = !!cal.subScores && ["listening", "reading", "writing", "speaking", "overall"]
    .some((k) => (cal.subScores as any)[k] != null);
  if (!hasScore && cal.manualOverride === "Auto") return "No test detected · Default 6.5";
  return cal.basis;
}

/**
 * Words a Band 5.5–6.5 writer would not plausibly produce — polished-consultancy
 * vocabulary that makes a calibrated SOP look ghost-written. Checked only for the
 * two lower tiers; Band 7.0+ writers may legitimately use them.
 */
export const ORNATE_WORDS = [
  "endeavor", "endeavour", "plethora", "myriad", "tapestry", "delve", "underscored",
  "underscores", "epitome", "burgeoning", "paradigm", "meticulous", "meticulously",
  "profound", "notwithstanding", "furthermore", "moreover", "confluence",
  "synergy", "holistic", "beacon", "odyssey", "unwavering", "indelible",
];

/** Target average sentence length (words) per tier — mirrors sentenceGuidance. */
const TIER_SENTENCE_RANGE: Record<IeltsTierId, [number, number] | null> = {
  BAND_5_5_6_0: [8, 15],
  BAND_6_5: [10, 20],
  BAND_7_0_7_5: [12, 25],
  BAND_8_0_PLUS: null,
};

const TIER_CHECKS_ORNATE: IeltsTierId[] = ["BAND_5_5_6_0", "BAND_6_5"];

export interface SopCalibrationReport {
  wordCount: number;
  sentenceCount: number;
  avgSentenceLength: number;
  bannedWordHits: string[];
  targetAvgSentenceRange: [number, number] | null;
  aligned: boolean;
  notes: string[];
}

/**
 * Lightweight lexical guard — checks a generated/edited SOP against the target
 * tier's sentence-length rhythm and (for lower bands) the ornate-word ban list.
 */
export function evaluateSopCalibration(sopText: string, tier: IeltsTierId): SopCalibrationReport {
  const text = (sopText ?? "").trim();
  const words = text ? text.split(/\s+/).filter(Boolean) : [];
  const wordCount = words.length;
  const sentenceCount = text ? text.split(/[.!?…]+/).map(s => s.trim()).filter(Boolean).length : 0;
  const avgSentenceLength = sentenceCount ? Math.round((wordCount / sentenceCount) * 10) / 10 : 0;

  const range = TIER_SENTENCE_RANGE[tier];
  const notes: string[] = [];

  const bannedWordHits: string[] = [];
  if (TIER_CHECKS_ORNATE.includes(tier)) {
    const lower = ` ${text.toLowerCase()} `;
    for (const w of ORNATE_WORDS) {
      if (lower.includes(` ${w}`) || lower.includes(` ${w}s `) || lower.includes(` ${w},`) || lower.includes(` ${w}.`)) {
        bannedWordHits.push(w);
      }
    }
    if (bannedWordHits.length) {
      notes.push(`Ornate word${bannedWordHits.length === 1 ? "" : "s"} above ${IELTS_TIERS[tier].label}: ${bannedWordHits.join(", ")} — swap for plainer vocabulary.`);
    }
  }

  let aligned = bannedWordHits.length === 0;
  if (range) {
    if (sentenceCount && avgSentenceLength < range[0]) {
      aligned = false;
      notes.push(`Average sentence length ${avgSentenceLength} words is below the ${IELTS_TIERS[tier].label} rhythm (${range[0]}–${range[1]}) — it may read too clipped.`);
    } else if (avgSentenceLength > range[1]) {
      aligned = false;
      notes.push(`Average sentence length ${avgSentenceLength} words exceeds the ${IELTS_TIERS[tier].label} rhythm (${range[0]}–${range[1]}) — simplify or split longer sentences.`);
    }
  }
  if (!notes.length) notes.push(`Reads within the ${IELTS_TIERS[tier].label} target.`);

  return {
    wordCount, sentenceCount, avgSentenceLength, bannedWordHits,
    targetAvgSentenceRange: range, aligned, notes,
  };
}
