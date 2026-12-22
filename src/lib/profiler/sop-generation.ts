// ============================================================
// Smart Profiler — IELTS-calibrated SOP generation (Phase 2)
// Grounds the draft strictly in the saved profile, brief and
// student answers; the calibration tier caps the register.
// ============================================================
import type OpenAI from "openai";
import {
  IELTS_TIERS, ORNATE_WORDS, evaluateSopCalibration,
  type EnglishCalibration, type IeltsTierId, type SopCalibrationReport,
} from "./ielts-calibration";
import {
  UNIVERSAL_SOP_GUIDELINES, type GuidelineResolution,
} from "./university-guidelines";
import { dateTenseRule } from "../ai/date-tense";

export const profilerSopModel = () => process.env.OPENAI_MODEL_PROFILER_SOP || "gpt-6.1-sol";

const SOP_TIMEOUT_MS = 120_000;

export interface SopGenerateInput {
  client: OpenAI;
  profile: any;
  brief: any;
  answers: { questionId: string; prompt: string; answer: string }[] | null;
  englishCalibration: EnglishCalibration;
  targetUniversity: string | null;
  targetProgram: string | null;
  degreeLevel: string | null;
  wordLimit: number;
  customInstructions?: string | null;
  includeStudentAnswers: boolean;
  guidelineResolution?: GuidelineResolution | null;
  /** Details the student confirmed they can't provide — the SOP writes around them. */
  unavailableDetails?: string[] | null;
}

export interface SopGenerateResult {
  /** Word target actually sent to the model (after the official-limit tie-breaker). */
  appliedWordLimit: number;
  sopText: string | null;
  refusal: boolean;
  usage: { inputTokens: number; outputTokens: number };
  calibrationReport: SopCalibrationReport;
}

export type DegreeKey = "phd" | "mba" | "graduate" | "undergraduate";

// Short tokens use a word boundary + "no letter follows" guard so "systems",
// "diploma" or "MBA" can't false-match ms / ma / ba.
const NOT_LETTER = "(?![a-z])";
const DEGREE_PATTERNS: [DegreeKey, RegExp][] = [
  ["phd", new RegExp(`\\bph\\.?\\s?d${NOT_LETTER}|\\bdoctor|\\bd\\.?phil${NOT_LETTER}`)],
  ["mba", new RegExp(`\\bmba${NOT_LETTER}|\\bemba${NOT_LETTER}|\\bexecutive\\s+mba`)],
  ["undergraduate", /\bundergrad|\bbachelor/],
  ["graduate", new RegExp([
    "\\bgrad(?:uate)?" + NOT_LETTER, "\\bmasters?" , "\\bmaster's", "\\bpost-?\\s?grad",
    "\\bm\\.?s\\.?" + NOT_LETTER, "\\bm\\.?sc\\.?" + NOT_LETTER, "\\bm\\.?a\\.?" + NOT_LETTER,
    "\\bm\\.?eng\\.?" + NOT_LETTER, "\\bm\\.?tech\\.?" + NOT_LETTER, "\\bll\\.?m\\.?" + NOT_LETTER,
    "\\bpg" + NOT_LETTER,
  ].join("|"))],
  ["undergraduate", new RegExp([
    "\\bb\\.?s\\.?" + NOT_LETTER, "\\bb\\.?sc\\.?" + NOT_LETTER, "\\bb\\.?a\\.?" + NOT_LETTER,
    "\\bb\\.?eng\\.?" + NOT_LETTER, "\\bb\\.?tech\\.?" + NOT_LETTER, "\\bug" + NOT_LETTER,
    "\\bfirst[-\\s]?year", "\\bfreshman",
  ].join("|"))],
];

/** Map a free-text degree level to a degreeNotes key — null when blank/unknown (never guess undergraduate). */
export function degreeKeyFor(degreeLevel: string | null | undefined): DegreeKey | null {
  const d = (degreeLevel ?? "").toLowerCase().trim();
  if (!d) return null;
  for (const [key, re] of DEGREE_PATTERNS) if (re.test(d)) return key;
  return null;
}

const isOfficial = (r: GuidelineResolution | null | undefined) =>
  !!r && (r.mode === "official_cached" || r.mode === "official_searched_now") && !!r.guidelines;

// Counselor explicitly asked for a specific length / to go past the limit.
const COUNSELOR_LENGTH_OVERRIDE_RE = /\b\d{3,4}\s*words?\b|\b(?:exceed|ignore|override|beyond|longer than|more than)\b[^.]{0,40}\b(?:limit|words?|length)\b/i;

/**
 * Word-limit tie-breaker: official university limits are hard bounds. The
 * counselor's selected target is clamped into [wordLimitMin, wordLimitMax]
 * unless their instructions explicitly ask for a different length.
 */
export function resolveWordTarget(
  requested: number,
  resolution: GuidelineResolution | null | undefined,
  counselorInstructions?: string | null,
): number {
  if (!isOfficial(resolution)) return requested;
  if (counselorInstructions && COUNSELOR_LENGTH_OVERRIDE_RE.test(counselorInstructions)) return requested;
  const g: any = resolution!.guidelines;
  const max = typeof g.wordLimitMax === "number" && g.wordLimitMax > 0 ? g.wordLimitMax : null;
  const min = typeof g.wordLimitMin === "number" && g.wordLimitMin > 0 ? g.wordLimitMin : null;
  let target = requested;
  if (max && target > max) target = max;
  if (min && target < min) target = min;
  return Math.round(target);
}

function buildGuidelinesBlock(r: GuidelineResolution | null | undefined, degreeLevel: string | null): string {
  const g: any = r?.guidelines;
  const official = isOfficial(r) && r;
  if (official) {
    const key = degreeKeyFor(degreeLevel);
    const degNote = key ? g.degreeNotes?.[key] ?? null : null;
    const lines = [
      `UNIVERSITY REQUIREMENTS — official guidelines published by ${r.canonicalName ?? "the target university"}${r.officialDomain ? ` (${r.officialDomain})` : ""}:`,
    ];
    if (g.wordLimitMin || g.wordLimitMax) lines.push(`- Word limit: ${g.wordLimitMin ?? "?"}–${g.wordLimitMax ?? "?"} words`);
    if (g.pageLimit) lines.push(`- Page limit: ${g.pageLimit} page(s)`);
    if (g.requiredTopics?.length) lines.push(`- Required prompts/topics: ${g.requiredTopics.join("; ")}`);
    if (g.formattingRules?.length) lines.push(`- Formatting rules: ${g.formattingRules.join("; ")}`);
    if (g.explicitDonts?.length) lines.push(`- Explicit don'ts: ${g.explicitDonts.join("; ")}`);
    if (degNote) lines.push(`- ${key} degree notes: ${degNote}`);
    if (g.summary) lines.push(`- Summary: ${g.summary}`);
    if (g.wordLimitMax || g.wordLimitMin || g.pageLimit) {
      lines.push(`PRIORITY: these official word/page limits are hard bounds and take precedence over targetWordCount${g.wordLimitMax ? ` — never exceed ${g.wordLimitMax} words` : ""} unless counselorInstructions explicitly request a different length.`);
    }
    lines.push(`Treat these as hard requirements — the SOP must cover the required topics and respect the limits. Never violate the explicit don'ts.`);
    return lines.join("\n");
  }
  const u = UNIVERSAL_SOP_GUIDELINES;
  return `SOP STRUCTURE — Universal SOP Format (no official university guidelines found):\n${u.structure.map((s, i) => `${i + 1}. ${s}`).join("\n")}\nCover these sections in order while respecting the counselor's word limit.`;
}

/** Exported for tests — verifies the live-date/tense lock actually lands in the prompt. */
export function buildSystemPrompt(cal: EnglishCalibration | null | undefined, resolution: GuidelineResolution | null | undefined, degreeLevel: string | null, hasUnavailable = false): string {
  const tier = cal?.tier ?? "BAND_6_5";
  const t = IELTS_TIERS[tier];
  const levelDesc = cal?.manualOverride && cal.manualOverride !== "Auto"
    ? `${t.displayName} (CEFR ${t.cefrShort}) — level set manually by the counselor`
    : cal?.sourceSummary && !cal.sourceSummary.startsWith("Default")
      ? `${t.displayName} (CEFR ${t.cefrShort} — based on ${cal.sourceSummary})`
      : `${t.displayName} (CEFR ${t.cefrShort}) — calibrated default; no English test on file`;
  const ornate = ["BAND_5_5_6_0", "BAND_6_5"].includes(tier)
    ? `\n- NEVER use these ornate words (above this band): ${ORNATE_WORDS.join(", ")}`
    : "";
  return `You write a Statement of Purpose for a university applicant whose demonstrated English writing level is ${levelDesc}.

LANGUAGE CALIBRATION — the SOP must read like this student's own writing, never above it:
- ${t.sentenceGuidance}
- Vocabulary: ${t.vocabularyRules.join("; ")}
- ${t.grammarRule}${ornate}

FACT DISCIPLINE — zero invention:
- Official document facts (dates, institutions, grades, scores, employers) come ONLY from the verified profile — never invent, round or merge them.
- Student questionnaire answers supply motivation, personal decisions, career goals and gap explanations — use their substance, elevate the phrasing to the calibrated register.
- If a fact is missing, write around it rather than fabricating it.${hasUnavailable ? "\n- unavailableDetails lists things the student confirmed they cannot provide right now — write smoothly around them; never invent, estimate or imply those facts." : ""}

${dateTenseRule()}

${buildGuidelinesBlock(resolution, degreeLevel)}

OUTPUT: only the SOP text — several paragraphs, no headings, no bullet lists, no title, no placeholder brackets.`;
}

export async function generateSop(input: SopGenerateInput): Promise<SopGenerateResult> {
  const usage = { inputTokens: 0, outputTokens: 0 };
  const tier = input.englishCalibration?.tier ?? "BAND_6_5";
  const calibrationReport = evaluateSopCalibration("", tier);

  const answersBlock = input.includeStudentAnswers && Array.isArray(input.answers) && input.answers.length
    ? input.answers.map((a, i) => `Q${i + 1}. ${a.prompt}\nA${i + 1}. ${a.answer}`).join("\n\n")
    : null;

  const appliedWordLimit = resolveWordTarget(input.wordLimit, input.guidelineResolution, input.customInstructions);

  const userPayload = {
    targetWordCount: appliedWordLimit,
    targetUniversity: input.targetUniversity,
    targetProgram: input.targetProgram,
    degreeLevel: input.degreeLevel,
    counselorInstructions: input.customInstructions?.trim() || null,
    verifiedProfile: input.profile,
    profileBrief: input.brief,
    studentAnswers: answersBlock,
    universityGuidelines: input.guidelineResolution && input.guidelineResolution.mode.startsWith("official")
      ? input.guidelineResolution.guidelines : null,
    ...(input.unavailableDetails?.length ? { unavailableDetails: input.unavailableDetails } : {}),
  };

  const res: any = await (input.client as any).responses.create({
    model: profilerSopModel(),
    input: [
      { role: "system", content: [{ type: "input_text", text: buildSystemPrompt(input.englishCalibration, input.guidelineResolution, input.degreeLevel, !!input.unavailableDetails?.length) }] },
      { role: "user", content: [{ type: "input_text", text: JSON.stringify(userPayload) }] },
    ],
    text: { format: { type: "text" } },
    max_output_tokens: 8000,
  }, { signal: AbortSignal.timeout(SOP_TIMEOUT_MS), timeout: SOP_TIMEOUT_MS, maxRetries: 0 });

  usage.inputTokens = res?.usage?.input_tokens ?? 0;
  usage.outputTokens = res?.usage?.output_tokens ?? 0;

  const refusal = (res?.output ?? []).some((o: any) => o?.type === "refusal")
    || (res?.output ?? []).some((o: any) => (o?.content ?? []).some((c: any) => c?.type === "refusal"));
  if (refusal) return { appliedWordLimit, sopText: null, refusal: true, usage, calibrationReport };

  const sopText = (res?.output_text ?? "").trim();
  if (!sopText) return { appliedWordLimit, sopText: null, refusal: false, usage, calibrationReport };

  return { appliedWordLimit, sopText, refusal: false, usage, calibrationReport: evaluateSopCalibration(sopText, tier) };
}
