// ============================================================
// Smart Profiler — Autopilot student loop
// ============================================================
// After a student submits Round 1 on the public intake link, one
// AI quality gate checks for high-impact vagueness and may ask up
// to 3 follow-up questions (Round 2). Strictly one follow-up round
// per link; the gate fails open so a student is never blocked.
//
// All state lives in profile_json.autopilot — no DB migration.
// ============================================================
import type OpenAI from "openai";
import { profilerModel } from "./document-analysis";
import type { AutopilotData, FollowUpQuestion, GapStatus, GapStatusValue } from "./autopilot-state";
export * from "./autopilot-state";

export const FOLLOWUP_MAX_QUESTIONS = 3;
export const FOLLOWUP_TIMEOUT_MS = 25_000;
export const followUpModel = () => process.env.OPENAI_MODEL_PROFILER_FOLLOWUP || profilerModel();

// ---------- AI gate ----------

const FOLLOWUP_SCHEMA = {
  name: "profiler_intake_followup",
  schema: {
    type: "object", additionalProperties: false,
    required: ["needsFollowUp", "followUpQuestions", "gapStatuses"],
    properties: {
      needsFollowUp: { type: "boolean" },
      followUpQuestions: {
        type: "array",
        items: {
          type: "object", additionalProperties: false,
          required: ["prompt", "hint", "category", "targetsGapTitle"],
          properties: {
            prompt: { type: "string" },
            hint: { anyOf: [{ type: "string" }, { type: "null" }] },
            category: { type: "string" },
            targetsGapTitle: { anyOf: [{ type: "string" }, { type: "null" }] },
          },
        },
      },
      gapStatuses: {
        type: "array",
        items: {
          type: "object", additionalProperties: false,
          required: ["title", "status", "note"],
          properties: {
            title: { type: "string" },
            status: { type: "string", enum: ["resolved_by_answer", "needs_followup", "needs_document", "counselor_check"] },
            note: { anyOf: [{ type: "string" }, { type: "null" }] },
          },
        },
      },
    },
  },
} as const;

const FOLLOWUP_SYSTEM = `You are the quality gate for a student's Statement of Purpose questionnaire.

You receive the verified profile summary, the profile's gaps and risks, and the student's Round 1 questions and answers.

Decide whether the answers are strong enough to write an admissions-ready SOP. Flag ONLY high-impact problems:
- a generic one-line motivation with no concrete moment, project or experience (e.g. "I like AI");
- Program Fit with no specific courses, faculty, labs or reasons tied to this program/university;
- a major project or role with no personal contribution or measurable result;
- a timeline gap or risk from the profile that the answers leave unexplained.
Never nitpick solid answers. If the answers are good enough, return needsFollowUp=false and an empty followUpQuestions array.

followUpQuestions: 0 to 3 short, specific, friendly questions written directly to the student — one per high-impact problem, each naming exactly what detail is missing. Set targetsGapTitle to the matching gapsAndRisks title when the question addresses one, else null.

gapStatuses: one entry per gapsAndRisks item, using its exact title:
- resolved_by_answer — the student's answers already explain it;
- needs_followup — you are asking a follow-up question about it;
- needs_document — it can only be resolved with a document (e.g. a missing transcript or score report);
- counselor_check — it needs a counselor's judgement.`;

export interface FollowUpDecision {
  needsFollowUp: boolean;
  followUpQuestions: FollowUpQuestion[];
  gapStatuses: GapStatus[];
  usage: { inputTokens: number; outputTokens: number };
}

/**
 * One structured AI call. Throws on timeout, refusal or empty/invalid
 * output — callers must fail open.
 */
export async function evaluateStudentAnswersForFollowUp(input: {
  client: OpenAI;
  profile: any;
  brief: any;
  questions: { id: string; prompt: string; category?: string | null }[];
  answers: { questionId: string; prompt?: string; answer: string }[];
  targetProgram: string | null;
  targetUniversity: string | null;
  signal?: AbortSignal;
}): Promise<FollowUpDecision> {
  const gaps: any[] = Array.isArray(input.brief?.gapsAndRisks) ? input.brief.gapsAndRisks : [];
  const byId = new Map(input.answers.map(a => [a.questionId, a.answer]));
  const payload = {
    targetProgram: input.targetProgram,
    targetUniversity: input.targetUniversity,
    profileSummary: {
      executiveSummary: input.brief?.executiveSummary ?? null,
      education: input.profile?.education ?? [],
      workExperience: input.profile?.workExperience ?? [],
      projects: input.profile?.projects ?? [],
    },
    gapsAndRisks: gaps.map(g => ({ title: g?.title, detail: g?.detail })),
    round1: input.questions.map(q => ({ category: q.category ?? null, question: q.prompt, answer: byId.get(q.id) ?? "" })),
  };

  const signal = input.signal ?? AbortSignal.timeout(FOLLOWUP_TIMEOUT_MS);
  const res: any = await (input.client as any).responses.create({
    model: followUpModel(),
    input: [
      { role: "system", content: [{ type: "input_text", text: FOLLOWUP_SYSTEM }] },
      { role: "user", content: [{ type: "input_text", text: JSON.stringify(payload) }] },
    ],
    text: { format: { type: "json_schema", name: FOLLOWUP_SCHEMA.name, strict: true, schema: FOLLOWUP_SCHEMA.schema } },
    max_output_tokens: 900,
  }, { signal, timeout: FOLLOWUP_TIMEOUT_MS, maxRetries: 0 });

  const usage = { inputTokens: res?.usage?.input_tokens ?? 0, outputTokens: res?.usage?.output_tokens ?? 0 };
  const refusal = (res?.output ?? []).some((o: any) => o?.type === "refusal"
    || (o?.content ?? []).some((c: any) => c?.type === "refusal"));
  if (refusal) throw new Error("follow-up gate refused");
  const data = JSON.parse(res?.output_text || "null");
  if (!data || typeof data.needsFollowUp !== "boolean") throw new Error("follow-up gate returned no decision");

  const followUpQuestions: FollowUpQuestion[] = data.needsFollowUp
    ? (Array.isArray(data.followUpQuestions) ? data.followUpQuestions : [])
      .filter((q: any) => typeof q?.prompt === "string" && q.prompt.trim())
      .slice(0, FOLLOWUP_MAX_QUESTIONS)
      .map((q: any, i: number) => ({
        id: `fu-${i + 1}`,
        prompt: q.prompt.trim().slice(0, 400),
        hint: typeof q.hint === "string" && q.hint.trim() ? q.hint.trim().slice(0, 300) : null,
        category: typeof q.category === "string" && q.category.trim() ? q.category.trim().slice(0, 60) : "Clarification",
        targetsGapTitle: typeof q.targetsGapTitle === "string" && q.targetsGapTitle.trim() ? q.targetsGapTitle.trim() : null,
        required: true as const,
      }))
    : [];

  // Keep statuses only for real gaps, in the brief's order and with exact titles.
  const returned = new Map<string, any>(
    (Array.isArray(data.gapStatuses) ? data.gapStatuses : [])
      .filter((g: any) => typeof g?.title === "string")
      .map((g: any) => [g.title.trim().toLowerCase(), g]),
  );
  const asked = new Set(followUpQuestions.map(q => q.targetsGapTitle?.toLowerCase()).filter(Boolean));
  const gapStatuses: GapStatus[] = gaps.filter(g => typeof g?.title === "string").map(g => {
    const key = g.title.trim().toLowerCase();
    const r = returned.get(key);
    let status: GapStatusValue = r?.status ?? "counselor_check";
    if (asked.has(key)) status = "needs_followup";
    else if (status === "needs_followup") status = "counselor_check"; // no question actually targets it
    return { title: g.title, status, note: typeof r?.note === "string" ? r.note.slice(0, 300) : null };
  });

  return { needsFollowUp: followUpQuestions.length > 0, followUpQuestions, gapStatuses, usage };
}

/** Round 2 outcome: answered follow-ups resolve their gap, skipped ones become write-around. */
export function applyRound2ToGapStatuses(
  statuses: GapStatus[] | undefined,
  followUps: FollowUpQuestion[],
  answeredIds: Set<string>,
): GapStatus[] {
  const outcome = new Map<string, GapStatusValue>();
  for (const q of followUps) {
    if (!q.targetsGapTitle) continue;
    const key = q.targetsGapTitle.toLowerCase();
    const s: GapStatusValue = answeredIds.has(q.id) ? "resolved_by_answer" : "unavailable_write_around";
    // any answered question for a gap resolves it
    if (outcome.get(key) !== "resolved_by_answer") outcome.set(key, s);
  }
  return (statuses ?? []).map(g => {
    const o = outcome.get(g.title.toLowerCase());
    return o ? { ...g, status: o } : g;
  });
}
