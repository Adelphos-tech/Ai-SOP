// ============================================================
// POST /api/profiler/analyze — multipart document upload + 2-stage
// AI analysis. Persists a DRAFT profiler_profiles row.
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import { getOpenAIClient } from "@/lib/ai/openai-client";
import { emitEvent } from "@/lib/observability/events";
import {
  analyzeFiles, synthesizeProfile, profilerModel, fileKind, STAGE_A_BUDGET_MS,
  type FileResult,
} from "@/lib/profiler/document-analysis";
import { computeEnglishCalibration, type EnglishSubScores } from "@/lib/profiler/ielts-calibration";
import { createProfilerProfile, type SuggestedQuestion } from "@/lib/profiler/profiler-store";
import { randomUUID } from "crypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_FILES = 15;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 35 * 1024 * 1024;
const MIN_QUESTIONS = 4;
const MAX_QUESTIONS = 7;

const DEFAULT_QUESTIONS: Omit<SuggestedQuestion, "id" | "source">[] = [
  { prompt: "What first drew you to this field, and what experience made you sure you want to study it further?", helperText: "A specific moment or project works best.", category: "Motivation", required: true },
  { prompt: "Why did you choose this program and university over others?", helperText: "Mention courses, faculty, labs or location that matter to you.", category: "Program Fit", required: true },
  { prompt: "What do you want to be doing in the first 2–3 years after graduating?", helperText: null, category: "Short-term Goals", required: true },
  { prompt: "Where do you see your career in 5–10 years?", helperText: null, category: "Long-term Goals", required: false },
];

export async function POST(request: NextRequest) {
  try {
    const consultant = await requireUser(request);

    const client = getOpenAIClient();
    if (!client) {
      return jsonNoStore({ error: "AI analysis is not configured on the server.", code: "NOT_CONFIGURED" }, { status: 503 });
    }

    const form = await request.formData().catch(() => null);
    if (!form) {
      return jsonNoStore({ error: "Expected a multipart upload.", code: "BAD_REQUEST" }, { status: 400 });
    }
    const files = form.getAll("files").filter((f): f is File => f instanceof File);
    if (!files.length) {
      return jsonNoStore({ error: "Attach at least one document to analyze.", code: "NO_FILES" }, { status: 400 });
    }
    if (files.length > MAX_FILES) {
      return jsonNoStore({ error: `At most ${MAX_FILES} files per analysis.`, code: "TOO_MANY_FILES" }, { status: 400 });
    }
    const totalBytes = files.reduce((a, f) => a + f.size, 0);
    if (totalBytes > MAX_TOTAL_BYTES) {
      return jsonNoStore({ error: "Total upload exceeds 35 MB.", code: "TOO_LARGE" }, { status: 400 });
    }

    const targetUniversity = (form.get("targetUniversity") as string)?.trim() || null;
    const targetProgram = (form.get("targetProgram") as string)?.trim() || null;
    const degreeLevel = (form.get("degreeLevel") as string)?.trim() || null;

    // ---- Stage A: per-file extraction (concurrency 3) ----
    const buffers = await Promise.all(files.map(async (f) => ({
      fileName: f.name, mime: f.type, size: f.size, buffer: Buffer.from(await f.arrayBuffer()),
    })));

    const preflight: FileResult[] = [];
    const analyzable: { fileName: string; mime: string; buffer: Buffer }[] = [];
    for (const f of buffers) {
      if (f.size > MAX_FILE_BYTES) {
        preflight.push({ fileName: f.fileName, documentType: null, status: "warning", warning: "File exceeds 10 MB — skipped." });
        continue;
      }
      if (!fileKind(f.fileName, f.mime)) {
        preflight.push({ fileName: f.fileName, documentType: null, status: "warning", warning: "Unsupported file type — skipped." });
        continue;
      }
      if (f.buffer.length === 0) {
        preflight.push({ fileName: f.fileName, documentType: null, status: "warning", warning: "Empty file — skipped." });
        continue;
      }
      analyzable.push(f);
    }

    const stageA = await analyzeFiles({
      files: analyzable, client, model: profilerModel(),
      signal: AbortSignal.timeout(STAGE_A_BUDGET_MS),
    });
    const fileResults: FileResult[] = [...preflight, ...stageA.results];

    // ---- Stage B: cross-document synthesis ----
    const stageB = await synthesizeProfile({
      fileResults, targetUniversity, targetProgram, degreeLevel,
      client, model: profilerModel(),
    });
    if (stageB.refusal) {
      return jsonNoStore({ error: "The AI declined to synthesize these documents. Remove sensitive content and try again.", code: "PROVIDER_REFUSAL" }, { status: 502 });
    }
    if (!stageB.synthesis) {
      const usable = fileResults.some((f) => f.status === "ok");
      return jsonNoStore({
        error: usable ? "Couldn't build a profile from the extracted content." : "None of the uploaded files could be read. Check they're clear, unprotected documents.",
        code: "ANALYSIS_EMPTY",
        fileResults,
      }, { status: usable ? 502 : 422 });
    }

    // ---- English calibration from extracted sub-scores ----
    const english: EnglishSubScores | null = fileResults
      .map((f) => f.extraction?.englishTest)
      .find((e): e is EnglishSubScores => !!e && (e.writing != null || e.overall != null)) ?? null;
    const englishCalibration = computeEnglishCalibration({ subScores: english });

    const questions: SuggestedQuestion[] = (stageB.synthesis.suggestedQuestions ?? [])
      .filter((q) => q?.prompt?.trim())
      .slice(0, MAX_QUESTIONS)
      .map((q) => ({
        id: randomUUID(),
        prompt: q.prompt.trim(),
        helperText: q.helperText ?? null,
        category: q.category || "General",
        source: "ai" as const,
        required: q.required === true,
      }));
    // Guarantee at least 4: top up with core SOP prompts the AI didn't cover.
    for (const d of DEFAULT_QUESTIONS) {
      if (questions.length >= MIN_QUESTIONS) break;
      if (questions.some((q) => q.category === d.category)) continue;
      questions.push({ id: randomUUID(), ...d, source: "default" });
    }

    const record = await createProfilerProfile({
      createdByConsultantId: consultant.id,
      candidateName: stageB.synthesis.candidateProfile?.name || "Unknown Candidate",
      targetUniversity, targetProgram, degreeLevel,
      profile: {
        ...stageB.synthesis.candidateProfile,
        conflicts: stageB.synthesis.conflicts,
        fileResults,
      },
      brief: stageB.synthesis.profileBrief,
      englishCalibration,
      questions,
    });

    const usage = {
      inputTokens: stageA.usage.inputTokens + stageB.usage.inputTokens,
      outputTokens: stageA.usage.outputTokens + stageB.usage.outputTokens,
    };
    emitEvent("profiler_analyze_complete", {
      profilerProfileId: record.id,
      consultantId: consultant.id,
      fileCount: files.length,
      okFiles: fileResults.filter((f) => f.status === "ok").length,
      ...usage,
      stage: "profilerAnalyze",
    });

    return jsonNoStore({ profile: record }, { status: 201 });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("profiler analyze error:", error);
    return jsonNoStore({ error: "Analysis failed. Please try again.", code: "ANALYZE_ERROR" }, { status: 500 });
  }
}
