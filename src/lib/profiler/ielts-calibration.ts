// ============================================================
// Smart Profiler — Universal English-Writing Calibration
// ============================================================
// The SOP's writing register must never exceed the candidate's
// demonstrated Writing ability. Every major English test maps
// onto four internal tiers — IELTS, TOEFL iBT on BOTH the 2026
// 1.0–6.0 scale and the legacy 0–120 scale, PTE Academic,
// Duolingo English Test, the Cambridge English Scale, and direct
// CEFR levels. Writing (or Duolingo Production) is the primary
// signal; Overall is the fallback; a counselor override wins.

export type IeltsTierId = "BAND_5_5_6_0" | "BAND_6_5" | "BAND_7_0_7_5" | "BAND_8_0_PLUS";

export interface IeltsTier {
  id: IeltsTierId;
  /** Display label, e.g. "IELTS 5.5–6.0" */
  label: string;
  /** Test-agnostic name shown to counselors, e.g. "Strong Academic". */
  displayName: string;
  /** Short CEFR range, e.g. "C1". */
  cefrShort: string;
  /** One-line multi-test equivalent summary for tooltips/dropdowns. */
  equivalentsSummary: string;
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
    displayName: "Modest–Competent",
    cefrShort: "B1–B2",
    equivalentsSummary: "IELTS ≤6.0 · TOEFL ≤4.0 (≤80) · PTE ≤54 · DET ≤115",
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
    displayName: "Competent",
    cefrShort: "B2+",
    equivalentsSummary: "IELTS 6.5 · TOEFL 4.5 (81–93) · PTE 55–62 · DET 120–125",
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
    displayName: "Strong Academic",
    cefrShort: "C1",
    equivalentsSummary: "IELTS 7.0–7.5 · TOEFL 5.0–5.5 (94–109) · PTE 63–78 · DET 130–145",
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
    displayName: "Advanced–Expert",
    cefrShort: "C1–C2",
    equivalentsSummary: "IELTS 8.0+ · TOEFL 6.0 (110+) · PTE 79+ · DET 150+",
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

/** Direct tier mapping per test — no IELTS conversion needed. */
function toefl6ToTier(score: number): IeltsTierId {
  if (score >= 6.0) return "BAND_8_0_PLUS";
  if (score >= 5.0) return "BAND_7_0_7_5";
  if (score >= 4.5) return "BAND_6_5";
  return "BAND_5_5_6_0";
}
function toeflWriting30ToTier(score: number): IeltsTierId {
  if (score >= 30) return "BAND_8_0_PLUS";
  if (score >= 26) return "BAND_7_0_7_5";
  if (score >= 23) return "BAND_6_5";
  return "BAND_5_5_6_0";
}
function toeflOverall120ToTier(score: number): IeltsTierId {
  if (score >= 110) return "BAND_8_0_PLUS";
  if (score >= 94) return "BAND_7_0_7_5";
  if (score >= 81) return "BAND_6_5";
  return "BAND_5_5_6_0";
}
function pteWritingToTier(score: number): IeltsTierId {
  if (score >= 83) return "BAND_8_0_PLUS";
  if (score >= 69) return "BAND_7_0_7_5";
  if (score >= 59) return "BAND_6_5";
  return "BAND_5_5_6_0";
}
function pteOverallToTier(score: number): IeltsTierId {
  if (score >= 79) return "BAND_8_0_PLUS";
  if (score >= 63) return "BAND_7_0_7_5";
  if (score >= 55) return "BAND_6_5";
  return "BAND_5_5_6_0";
}
function detToTier(score: number): IeltsTierId {
  if (score >= 150) return "BAND_8_0_PLUS";
  if (score >= 130) return "BAND_7_0_7_5";
  if (score >= 120) return "BAND_6_5";
  return "BAND_5_5_6_0";
}
function cambridgeToTier(score: number): IeltsTierId {
  if (score >= 200) return "BAND_8_0_PLUS";
  if (score >= 185) return "BAND_7_0_7_5";
  if (score >= 176) return "BAND_6_5";
  return "BAND_5_5_6_0";
}
function cefrToTier(level: string): IeltsTierId | null {
  const l = level.trim().toUpperCase();
  if (l === "C2") return "BAND_8_0_PLUS";
  if (l === "C1") return "BAND_7_0_7_5";
  if (l === "B2") return "BAND_6_5";
  if (["A1", "A2", "B1"].includes(l)) return "BAND_5_5_6_0";
  return null;
}

/** Representative IELTS band per tier — for calibratedBand continuity. */
const TIER_REPRESENTATIVE_BAND: Record<IeltsTierId, number> = {
  BAND_5_5_6_0: 5.75, BAND_6_5: 6.5, BAND_7_0_7_5: 7.25, BAND_8_0_PLUS: 8.25,
};

export interface EnglishSubScores {
  test: "IELTS" | "TOEFL" | "PTE" | "DUOLINGO" | "CAMBRIDGE" | "OET" | "CELPIP" | "CEFR" | string;
  listening?: number | null;
  reading?: number | null;
  writing?: number | null;
  speaking?: number | null;
  overall?: number | null;
  /** Duolingo "Production" sub-score (writing-adjacent). */
  production?: number | null;
  /** Direct CEFR level when the report states one (A1–C2). */
  cefr?: string | null;
  /** The scale printed on the report, e.g. "1-6", "0-120", "10-90". */
  scale?: string | null;
}

export interface EnglishCalibration {
  tier: IeltsTierId;
  /** Human-readable basis, e.g. "IELTS Writing 6.0" or "TOEFL iBT 5/6 (Writing 5/6)". */
  basis: string;
  /** The exact test & score that produced the tier, e.g. "TOEFL iBT 5/6 (Writing 5/6)". */
  sourceSummary: string;
  /** The band the register is calibrated to (writing-weighted). */
  calibratedBand: number;
  /** Set when overall > writing — visible gap warning for the counselor. */
  gapNote: string | null;
  subScores: EnglishSubScores | null;
  manualOverride: ManualOverride;
  estimated: boolean;
}

/** Trimmed score display: 5 not 5.0; 5.5 stays 5.5. */
const fmtScore = (v: number) => (Number.isInteger(v) ? String(v) : String(Math.round(v * 10) / 10));
const fmtIelts = (v: number) => v.toFixed(1);

function numericScores(sub: EnglishSubScores | null): number[] {
  if (!sub) return [];
  return [sub.listening, sub.reading, sub.writing, sub.speaking, sub.overall, sub.production]
    .filter((v): v is number => typeof v === "number");
}

/**
 * TOEFL iBT has two scales in the wild: the 2026 ETS 1.0–6.0 scale and the
 * legacy 0–120 scale (sub-scores 0–30). 2026 wins when the report declares a
 * "1-6"/"/6" scale, or when every numeric score present is <= 6. Legacy when
 * the report declares 0–120 or any score exceeds 6.
 */
export function toeflScaleIs2026(sub: EnglishSubScores | null | undefined): boolean {
  const scale = String(sub?.scale ?? "");
  if (/1\s*[-–]\s*6|\/\s*6\b/i.test(scale)) return true;
  if (/120|30/.test(scale)) return false;
  const nums = numericScores(sub ?? null);
  return nums.length > 0 && nums.every(n => n <= 6);
}

/** UI helper: test label + compact "L 6 · R 5 · W 5" parts for the pill. */
export function englishTestDisplay(sub: EnglishSubScores | null | undefined): { label: string; parts: string } | null {
  if (!sub) return null;
  const t = String(sub.test ?? "").toUpperCase();
  let label: string = sub.test || "English Test";
  if (t.includes("TOEFL")) label = toeflScaleIs2026(sub) ? "TOEFL iBT (1–6)" : "TOEFL iBT (0–120)";
  else if (t.includes("IELTS")) label = "IELTS";
  else if (t.includes("PTE") || t.includes("PEARSON")) label = "PTE Academic";
  else if (t.includes("DUOLINGO") || t === "DET") label = "Duolingo English Test";
  else if (/CAMBRIDGE|CAE|CPE|FCE|FIRST|ADVANCED|PROFICIENCY/.test(t)) label = "Cambridge";
  else if (t.includes("OET")) label = "OET";
  else if (t.includes("CELPIP")) label = "CELPIP";
  else if (t === "CEFR" || sub.cefr) label = "CEFR";
  const parts = [
    sub.listening != null && `L ${fmtScore(sub.listening)}`,
    sub.reading != null && `R ${fmtScore(sub.reading)}`,
    sub.writing != null && `W ${fmtScore(sub.writing)}`,
    sub.speaking != null && `S ${fmtScore(sub.speaking)}`,
    sub.production != null && `P ${fmtScore(sub.production)}`,
    sub.overall != null && `O ${fmtScore(sub.overall)}`,
    sub.cefr != null && `Level ${String(sub.cefr).toUpperCase()}`,
  ].filter(Boolean).join(" · ");
  return { label, parts };
}

/**
 * Compute the calibration. Priority:
 *   1. Manual override (any value other than "Auto")
 *   2. Direct CEFR level on the report
 *   3. TOEFL iBT — 2026 1–6 scale vs legacy 0–120 (Writing, else Overall)
 *   4. IELTS Writing sub-band, else IELTS Overall
 *   5. PTE Academic (Writing, else Overall) · Duolingo (Production, else Overall)
 *   6. Cambridge English Scale (Writing, else Overall)
 *   7. No score → conservative Competent (B2+) default, flagged estimated
 */
export function computeEnglishCalibration(opts: {
  subScores?: EnglishSubScores | null;
  manualOverride?: ManualOverride | null;
}): EnglishCalibration {
  const sub = opts.subScores ?? null;
  const override = opts.manualOverride ?? "Auto";

  if (override !== "Auto" && OVERRIDE_BAND[override] != null) {
    const band = OVERRIDE_BAND[override];
    const tier = bandToTier(band);
    const t = IELTS_TIERS[tier];
    return {
      tier, basis: `Manual override — ${t.displayName} (${t.cefrShort})`,
      sourceSummary: `Manual override (${t.displayName} ${t.cefrShort})`,
      calibratedBand: band, gapNote: null, subScores: sub,
      manualOverride: override, estimated: false,
    };
  }

  const t = String(sub?.test ?? "").toUpperCase();
  const nums = numericScores(sub);
  const base = { subScores: sub, manualOverride: "Auto" as ManualOverride, gapNote: null as string | null, estimated: false };
  const done = (tier: IeltsTierId, basis: string, sourceSummary: string, extra?: Partial<EnglishCalibration>): EnglishCalibration => ({
    tier, basis, sourceSummary, calibratedBand: TIER_REPRESENTATIVE_BAND[tier], ...base, ...extra,
  });

  // 1) Direct CEFR level
  const cefrRaw = sub?.cefr ?? (t === "CEFR" || /^(A1|A2|B1|B2|C1|C2)$/.test(t) ? String(sub?.test) : null);
  if (cefrRaw) {
    const tier = cefrToTier(cefrRaw);
    if (tier) {
      const lvl = cefrRaw.trim().toUpperCase();
      return done(tier, `CEFR ${lvl}`, `CEFR ${lvl}`);
    }
  }

  // 2) TOEFL iBT — dual scale
  if (t.includes("TOEFL")) {
    if (toeflScaleIs2026(sub)) {
      const w = sub?.writing ?? null, o = sub?.overall ?? null;
      if (w != null || o != null) {
        const v = w ?? o!;
        const summary = `TOEFL iBT ${fmtScore(o ?? w!)}/6${w != null ? ` (Writing ${fmtScore(w)}/6)` : ""}`;
        return done(toefl6ToTier(v), summary, summary);
      }
    } else {
      const w = sub?.writing ?? null, o = sub?.overall ?? null;
      if (w != null) {
        const summary = `TOEFL iBT ${o != null ? `${fmtScore(o)}/120 ` : ""}(Writing ${fmtScore(w)}/30)`.replace(/^\(Writing/, "TOEFL iBT Writing");
        return done(toeflWriting30ToTier(w), summary, summary);
      }
      if (o != null) {
        const summary = `TOEFL iBT ${fmtScore(o)}/120`;
        return done(toeflOverall120ToTier(o), summary, summary);
      }
    }
  }

  // 3) IELTS — or an untagged report whose scores all sit on the 0–9 band scale
  const taggedOther = /TOEFL|PTE|PEARSON|DUOLINGO|CAMBRIDGE|OET|CELPIP|^DET$|CEFR/.test(t);
  const looksIelts = t.includes("IELTS")
    || (!!sub && !taggedOther && nums.length > 0 && nums.every(n => n <= 9));
  if (looksIelts) {
    const writing = sub?.writing ?? null;
    const overall = sub?.overall ?? null;
    if (writing != null) {
      const gap = overall != null && overall - writing >= 1.0
        ? `Overall ${overall} but Writing ${writing} — calibrated to the lower Writing band so the SOP does not outwrite the candidate.`
        : null;
      const summary = `IELTS ${overall != null ? `${fmtIelts(overall)} ` : ""}(Writing ${fmtIelts(writing)})`;
      return done(bandToTier(writing), `IELTS Writing ${fmtIelts(writing)}`, summary, { gapNote: gap });
    }
    if (overall != null) {
      const summary = `IELTS ${fmtIelts(overall)}`;
      return done(bandToTier(overall), `IELTS Overall ${fmtIelts(overall)} (Writing sub-score not found)`, summary);
    }
  }

  // 4) PTE Academic
  if (t.includes("PTE") || t.includes("PEARSON")) {
    const w = sub?.writing ?? null, o = sub?.overall ?? null;
    if (w != null) {
      const summary = `PTE ${o != null ? `${fmtScore(o)} ` : ""}(Writing ${fmtScore(w)})`.replace(/^\(Writing/, "PTE Writing");
      return done(pteWritingToTier(w), summary, summary);
    }
    if (o != null) {
      const summary = `PTE ${fmtScore(o)}`;
      return done(pteOverallToTier(o), summary, summary);
    }
  }

  // 5) Duolingo English Test — Production (writing-adjacent) first, else Overall
  if (t.includes("DUOLINGO") || t === "DET") {
    const p = sub?.production ?? null, o = sub?.overall ?? null;
    const v = p ?? o;
    if (v != null) {
      const summary = `DET ${o != null ? fmtScore(o) : fmtScore(v)}${p != null ? ` (Production ${fmtScore(p)})` : ""}`;
      return done(detToTier(v), summary, summary);
    }
  }

  // 6) Cambridge English Scale (140–230)
  if (/CAMBRIDGE|CAE|CPE|FCE|FIRST|ADVANCED|PROFICIENCY/.test(t)) {
    const w = sub?.writing ?? null, o = sub?.overall ?? null;
    const v = w ?? o;
    if (v != null) {
      const summary = `Cambridge ${o != null ? fmtScore(o) : fmtScore(v)}${w != null && o != null ? ` (Writing ${fmtScore(w)})` : ""}`;
      return done(cambridgeToTier(v), summary, summary);
    }
  }

  return {
    tier: "BAND_6_5", basis: "No English test score found — defaulting to Competent (B2+)",
    sourceSummary: "Default (no test uploaded)",
    calibratedBand: 6.5, gapNote: null, subScores: sub,
    manualOverride: "Auto", estimated: true,
  };
}

/**
 * Re-derive the calibration for a stored profile. When the counselor's
 * override is "Auto", scores are re-mapped through the current rules so
 * older profiles pick up fixed mappings without re-uploading documents.
 * Manual overrides are returned untouched.
 */
export function recalibrateIfAuto(stored: EnglishCalibration | null | undefined): EnglishCalibration | null {
  if (!stored) return null;
  if (stored.manualOverride && stored.manualOverride !== "Auto") return stored;
  return computeEnglishCalibration({ subScores: stored.subScores ?? null, manualOverride: "Auto" });
}

/** Canonical dropdown value for a stored manual override (per tier). */
export const CANONICAL_OVERRIDE_VALUE: Record<string, string> = {
  "5.5": "5.5", "6.0": "5.5", "6.5": "6.5",
  "7.0": "7.0", "7.5": "7.0", "8.0": "8.0", "8.5+": "8.0",
};

/** Universal level options for the override dropdown (Auto handled by UI). */
export const OVERRIDE_OPTIONS: { value: ManualOverride; label: string }[] = [
  { value: "5.5", label: "Modest–Competent (B1–B2 · IELTS ≤6.0 / TOEFL ≤4.0)" },
  { value: "6.5", label: "Competent (B2+ · IELTS 6.5 / TOEFL 4.5)" },
  { value: "7.0", label: "Strong Academic (C1 · IELTS 7.0–7.5 / TOEFL 5.0–5.5)" },
  { value: "8.0", label: "Advanced–Expert (C1–C2 · IELTS 8.0+ / TOEFL 6.0)" },
];

// ---------- Phase 2: SOP calibration check ----------

/** UI label for the pill — "(est.)" is reserved for real test conversions. */
export function calibrationDisplayBasis(cal: EnglishCalibration | null | undefined): string {
  if (!cal) return "—";
  const hasScore = !!cal.subScores && ["listening", "reading", "writing", "speaking", "overall", "production"]
    .some((k) => (cal.subScores as any)[k] != null) || !!cal.subScores?.cefr;
  if (!hasScore && cal.manualOverride === "Auto") return "No test detected · Default B2+";
  return cal.sourceSummary ?? cal.basis;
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
      notes.push(`Ornate word${bannedWordHits.length === 1 ? "" : "s"} above ${IELTS_TIERS[tier].displayName} (${IELTS_TIERS[tier].cefrShort}): ${bannedWordHits.join(", ")} — swap for plainer vocabulary.`);
    }
  }

  let aligned = bannedWordHits.length === 0;
  if (range) {
    if (sentenceCount && avgSentenceLength < range[0]) {
      aligned = false;
      notes.push(`Average sentence length ${avgSentenceLength} words is below the ${IELTS_TIERS[tier].displayName} (${IELTS_TIERS[tier].cefrShort}) rhythm (${range[0]}–${range[1]}) — it may read too clipped.`);
    } else if (avgSentenceLength > range[1]) {
      aligned = false;
      notes.push(`Average sentence length ${avgSentenceLength} words exceeds the ${IELTS_TIERS[tier].displayName} (${IELTS_TIERS[tier].cefrShort}) rhythm (${range[0]}–${range[1]}) — simplify or split longer sentences.`);
    }
  }
  if (!notes.length) notes.push(`Reads within the ${IELTS_TIERS[tier].displayName} (${IELTS_TIERS[tier].cefrShort}) target.`);

  return {
    wordCount, sentenceCount, avgSentenceLength, bannedWordHits,
    targetAvgSentenceRange: range, aligned, notes,
  };
}
