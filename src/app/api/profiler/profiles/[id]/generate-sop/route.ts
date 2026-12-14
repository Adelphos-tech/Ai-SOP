import { recalibrateIfAuto } from "@/lib/profiler/ielts-calibration";
import { readAutopilot } from "@/lib/profiler/autopilot-state";
// ============================================================
// POST /api/profiler/profiles/[id]/generate-sop — IELTS-calibrated
// SOP draft grounded in the saved profile + student answers.
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import { getOpenAIClient } from "@/lib/ai/openai-client";
import { emitEvent } from "@/lib/observability/events";
import { getProfilerProfile, updateProfilerIntake } from "@/lib/profiler/profiler-store";
import { generateSop } from "@/lib/profiler/sop-generation";
import { resolveUniversityGuidelines } from "@/lib/profiler/university-guidelines";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const DEFAULT_WORD_LIMIT = 900;
const MIN_WORD_LIMIT = 400;
const MAX_WORD_LIMIT = 1500;

export async function POST(request: NextRequest, { params }: Params) {
  try {
    const consultant = await requireUser(request);
    const { id } = await params;

    const client = getOpenAIClient();
    if (!client) {
      return jsonNoStore({ error: "AI generation is not configured on the server.", code: "NOT_CONFIGURED" }, { status: 503 });
    }

    const rec = await getProfilerProfile(id);
    if (!rec) return jsonNoStore({ error: "Profile not found.", code: "NOT_FOUND" }, { status: 404 });

    const body = await request.json().catch(() => ({})) as {
      wordLimit?: number; customInstructions?: string; includeStudentAnswers?: boolean;
    } | null;
    const wordLimit = Math.min(MAX_WORD_LIMIT, Math.max(MIN_WORD_LIMIT,
      Math.round(Number(body?.wordLimit)) || DEFAULT_WORD_LIMIT));
    const includeStudentAnswers = body?.includeStudentAnswers !== false;

    // "Search once, forever": cached hits cost 0 tokens; a miss runs the
    // single official-domain-scoped web_search then is cached permanently.
    const guidelineResolution = rec.targetUniversity
      ? await resolveUniversityGuidelines({
          universityName: rec.targetUniversity,
          officialDomain: rec.profile?.targetUniversityDomain ?? null,
          client,
          consultantId: consultant.id,
        })
      : null;

    const result = await generateSop({
      client,
      profile: rec.profile,
      brief: rec.brief,
      answers: includeStudentAnswers ? rec.answers : null,
      englishCalibration: recalibrateIfAuto(rec.englishCalibration) ?? rec.englishCalibration,
      targetUniversity: rec.targetUniversity,
      targetProgram: rec.targetProgram,
      degreeLevel: rec.degreeLevel,
      wordLimit,
      customInstructions: body?.customInstructions ?? null,
      includeStudentAnswers,
      guidelineResolution,
      unavailableDetails: unavailableDetailsFor(rec),
    });

    if (result.refusal) {
      return jsonNoStore({ error: "The AI declined to draft this SOP — review the source material and try again.", code: "PROVIDER_REFUSAL" }, { status: 502 });
    }
    if (!result.sopText) {
      return jsonNoStore({ error: "The AI returned an empty draft — please try again.", code: "EMPTY_RESULT" }, { status: 502 });
    }

    const sopMeta = {
      generatedAt: new Date().toISOString(),
      wordCount: result.calibrationReport.wordCount,
      wordLimit: result.appliedWordLimit,
      requestedWordLimit: wordLimit,
      appliedTier: recalibrateIfAuto(rec.englishCalibration)?.tier ?? "BAND_6_5",
      calibrationReport: result.calibrationReport,
      usedStudentAnswers: includeStudentAnswers && Array.isArray(rec.answers) && rec.answers.length > 0,
      customInstructions: body?.customInstructions?.trim() || null,
      editedAfterGeneration: false,
      guidelineResolution: guidelineResolution ? {
        mode: guidelineResolution.mode,
        universityId: guidelineResolution.universityId ?? null,
        canonicalName: guidelineResolution.canonicalName ?? null,
        officialDomain: guidelineResolution.officialDomain ?? null,
        summary: guidelineResolution.summary ?? null,
        sourceUrls: guidelineResolution.sourceUrls ?? [],
      } : null,
    };

    const ok = await updateProfilerIntake(rec.id, {
      sopText: result.sopText, sopMeta, status: "SOP_READY",
    });
    if (!ok) return jsonNoStore({ error: "Draft generated but could not be saved.", code: "SAVE_FAILED" }, { status: 500 });

    emitEvent("profiler_generate_sop", {
      profilerProfileId: rec.id,
      consultantId: consultant.id,
      wordCount: sopMeta.wordCount,
      appliedTier: sopMeta.appliedTier,
      aligned: result.calibrationReport.aligned,
      ...result.usage,
      stage: "profilerGenerateSop",
    });

    return jsonNoStore({ sopText: result.sopText, sopMeta, status: "SOP_READY" });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    const timedOut = /timeout|timed out|abort/i.test(String(error?.name ?? "") + String(error?.message ?? ""));
    console.error("profiler generate-sop error:", error);
    return jsonNoStore({
      error: timedOut ? "Generation took too long — please try again." : "SOP generation failed. Please try again.",
      code: timedOut ? "TIMEOUT" : "GENERATE_ERROR",
    }, { status: timedOut ? 504 : 500 });
  }
}



/** Gaps / documents the student confirmed they can't provide — the SOP writes around them. */
function unavailableDetailsFor(rec: any): string[] {
  const ap = readAutopilot(rec);
  const out = new Set<string>();
  for (const g of ap.gapStatuses ?? []) if (g.status === "unavailable_write_around") out.add(g.title);
  for (const d of ap.requestedDocuments ?? []) {
    if (d.status === "unavailable") out.add(`${d.label} (not available${d.note ? ` — ${d.note}` : ""})`);
  }
  return [...out].slice(0, 10);
}
