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
}

export interface SopGenerateResult {
  sopText: string | null;
  refusal: boolean;
  usage: { inputTokens: number; outputTokens: number };
  calibrationReport: SopCalibrationReport;
}

function buildSystemPrompt(tier: IeltsTierId): string {
  const t = IELTS_TIERS[tier];
  const ornate = ["BAND_5_5_6_0", "BAND_6_5"].includes(tier)
    ? `\n- NEVER use these ornate words (above this band): ${ORNATE_WORDS.join(", ")}`
    : "";
  return `You write a Statement of Purpose for a university applicant whose demonstrated English writing level is ${t.label} (${t.cefr}).

LANGUAGE CALIBRATION — the SOP must read like this student's own writing, never above it:
- ${t.sentenceGuidance}
- Vocabulary: ${t.vocabularyRules.join("; ")}
- ${t.grammarRule}${ornate}

FACT DISCIPLINE — zero invention:
- Official document facts (dates, institutions, grades, scores, employers) come ONLY from the verified profile — never invent, round or merge them.
- Student questionnaire answers supply motivation, personal decisions, career goals and gap explanations — use their substance, elevate the phrasing to the calibrated register.
- If a fact is missing, write around it rather than fabricating it.

OUTPUT: only the SOP text — several paragraphs, no headings, no bullet lists, no title, no placeholder brackets.`;
}

export async function generateSop(input: SopGenerateInput): Promise<SopGenerateResult> {
  const usage = { inputTokens: 0, outputTokens: 0 };
  const tier = input.englishCalibration?.tier ?? "BAND_6_5";
  const calibrationReport = evaluateSopCalibration("", tier);

  const answersBlock = input.includeStudentAnswers && Array.isArray(input.answers) && input.answers.length
    ? input.answers.map((a, i) => `Q${i + 1}. ${a.prompt}\nA${i + 1}. ${a.answer}`).join("\n\n")
    : null;

  const userPayload = {
    targetWordCount: input.wordLimit,
    targetUniversity: input.targetUniversity,
    targetProgram: input.targetProgram,
    degreeLevel: input.degreeLevel,
    counselorInstructions: input.customInstructions?.trim() || null,
    verifiedProfile: input.profile,
    profileBrief: input.brief,
    studentAnswers: answersBlock,
  };

  const res: any = await (input.client as any).responses.create({
    model: profilerSopModel(),
    input: [
      { role: "system", content: [{ type: "input_text", text: buildSystemPrompt(tier) }] },
      { role: "user", content: [{ type: "input_text", text: JSON.stringify(userPayload) }] },
    ],
    text: { format: { type: "text" } },
    max_output_tokens: 8000,
  }, { signal: AbortSignal.timeout(SOP_TIMEOUT_MS), timeout: SOP_TIMEOUT_MS, maxRetries: 0 });

  usage.inputTokens = res?.usage?.input_tokens ?? 0;
  usage.outputTokens = res?.usage?.output_tokens ?? 0;

  const refusal = (res?.output ?? []).some((o: any) => o?.type === "refusal")
    || (res?.output ?? []).some((o: any) => (o?.content ?? []).some((c: any) => c?.type === "refusal"));
  if (refusal) return { sopText: null, refusal: true, usage, calibrationReport };

  const sopText = (res?.output_text ?? "").trim();
  if (!sopText) return { sopText: null, refusal: false, usage, calibrationReport };

  return { sopText, refusal: false, usage, calibrationReport: evaluateSopCalibration(sopText, tier) };
}
