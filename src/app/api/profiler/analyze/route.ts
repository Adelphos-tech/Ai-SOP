// ============================================================
// POST /api/profiler/analyze — multipart document upload + 2-stage
// AI analysis. Persists a DRAFT profiler_profiles row.
// Streams NDJSON progress events when the client asks for them
// (Accept: application/x-ndjson | text/event-stream); otherwise
// returns the plain JSON profile as before.
// ============================================================
import { NextRequest } from "next/server";
import type OpenAI from "openai";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import { getOpenAIClient } from "@/lib/ai/openai-client";
import { emitEvent } from "@/lib/observability/events";
import {
  analyzeFiles, synthesizeProfile, profilerModel, profilerExtractModel, fileKind, STAGE_A_BUDGET_MS,
  type AnalyzeProgressEvent, type FileResult, applySmartRequiredDefaults, sanitizeRequestedDocuments } from "@/lib/profiler/document-analysis";
import { computeEnglishCalibration, type EnglishSubScores } from "@/lib/profiler/ielts-calibration";
import { normalizeOfficialDomain } from "@/lib/profiler/university-guidelines";
import { createProfilerProfile, type ProfilerRecord, type SuggestedQuestion } from "@/lib/profiler/profiler-store";
import {
  MAX_PROFILER_FILES, MAX_PROFILER_FILE_BYTES, MAX_PROFILER_TOTAL_BYTES,
} from "@/lib/profiler/file-validation";
import { randomUUID } from "crypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MIN_QUESTIONS = 4;
const MAX_QUESTIONS = 7;
const HEARTBEAT_MS = 10_000;

const DEFAULT_QUESTIONS: Omit<SuggestedQuestion, "id" | "source">[] = [
  { prompt: "What first drew you to this field, and what experience made you sure you want to study it further?", helperText: "A specific moment or project works best.", category: "Motivation", required: true },
  { prompt: "Why did you choose this program and university over others?", helperText: "Mention courses, faculty, labs or location that matter to you.", category: "Program Fit", required: true },
  { prompt: "What do you want to be doing in the first 2–3 years after graduating?", helperText: null, category: "Short-term Goals", required: true },
  { prompt: "Where do you see your career in 5–10 years?", helperText: null, category: "Long-term Goals", required: false },
];

interface AnalysisInput {
  files: { index: number; fileName: string; mime: string; size: number; buffer: Buffer }[];
  targetUniversity: string | null;
  targetUniversityDomain: string | null;
  targetProgram: string | null;
  degreeLevel: string | null;
  client: OpenAI;
  consultantId: string;
  onProgress?: (event: AnalyzeProgressEvent) => void;
}

type AnalysisOutcome =
  | { ok: true; record: ProfilerRecord }
  | { ok: false; body: Record<string, unknown>; status: number };

async function runAnalysis(input: AnalysisInput): Promise<AnalysisOutcome> {
  const { files, targetUniversity, targetUniversityDomain, targetProgram, degreeLevel, client, consultantId, onProgress } = input;

  // ---- Stage A: per-file extraction (concurrency 3) ----
  const preflight: FileResult[] = [];
  const analyzable: AnalysisInput["files"] = [];
  for (const f of files) {
    const warn = f.size > MAX_PROFILER_FILE_BYTES ? "File exceeds 10 MB — skipped."
      : !fileKind(f.fileName, f.mime) ? "Unsupported file type — skipped."
      : f.buffer.length === 0 ? "Empty file — skipped."
      : null;
    if (warn) {
      preflight.push({ fileName: f.fileName, documentType: null, status: "warning", warning: warn });
      onProgress?.({ type: "file_warning", index: f.index, fileName: f.fileName, warning: warn });
      continue;
    }
    analyzable.push(f);
  }

  const stageAStart = Date.now();
  const stageA = await analyzeFiles({
    files: analyzable, client, model: profilerExtractModel(),
    signal: AbortSignal.timeout(STAGE_A_BUDGET_MS),
    onProgress: (ev) => {
      // Remap Stage A indices (over analyzable files) back to original file indices.
      const orig = ev.index != null ? analyzable[ev.index]?.index ?? ev.index : ev.index;
      onProgress?.({ ...ev, index: orig });
    },
  });
  const stageAMs = Date.now() - stageAStart;
  const fileResults: FileResult[] = [...preflight, ...stageA.results];

  // ---- Stage B: cross-document synthesis ----
  onProgress?.({ type: "synthesizing" });
  const stageBStart = Date.now();
  const stageB = await synthesizeProfile({
    fileResults, targetUniversity, targetProgram, degreeLevel,
    client, model: profilerModel(),
  });
  const stageBMs = Date.now() - stageBStart;

  if (stageB.refusal) {
    return { ok: false, status: 502, body: { error: "The AI declined to synthesize these documents. Remove sensitive content and try again.", code: "PROVIDER_REFUSAL" } };
  }
  if (!stageB.synthesis) {
    const usable = fileResults.some((f) => f.status === "ok");
    return {
      ok: false, status: usable ? 502 : 422,
      body: {
        error: usable ? "Couldn't build a profile from the extracted content." : "None of the uploaded files could be read. Check they're clear, unprotected documents.",
        code: "ANALYSIS_EMPTY",
        fileResults,
      },
    };
  }

  // ---- English calibration from extracted sub-scores ----
  const english: EnglishSubScores | null = fileResults
    .map((f) => f.extraction?.englishTest)
    .find((e): e is EnglishSubScores => !!e && (e.writing != null || e.overall != null || e.production != null || e.cefr != null)) ?? null;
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
  // Deterministic safeguard — core SOP pillars are always required even if
  // the model under-marked them. Runs only here on fresh synthesis.
  const finalQuestions = applySmartRequiredDefaults(questions);

  const record = await createProfilerProfile({
    createdByConsultantId: consultantId,
    candidateName: stageB.synthesis.candidateProfile?.name || "Unknown Candidate",
    targetUniversity, targetProgram, degreeLevel,
    profile: {
      ...stageB.synthesis.candidateProfile,
      ...(targetUniversityDomain ? { targetUniversityDomain } : {}),
      conflicts: stageB.synthesis.conflicts,
      fileResults,
      autopilot: { requestedDocuments: sanitizeRequestedDocuments(stageB.synthesis.requestedDocuments) },
    },
    brief: stageB.synthesis.profileBrief,
    englishCalibration,
    questions: finalQuestions,
  });

  emitEvent("profiler_analyze_complete", {
    profilerProfileId: record.id,
    consultantId,
    fileCount: files.length,
    okFiles: fileResults.filter((f) => f.status === "ok").length,
    inputTokens: stageA.usage.inputTokens + stageB.usage.inputTokens,
    outputTokens: stageA.usage.outputTokens + stageB.usage.outputTokens,
    stageAMs,
    stageBMs,
    extractModel: profilerExtractModel(),
    stage: "profilerAnalyze",
  });

  return { ok: true, record };
}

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
    const uploads = form.getAll("files").filter((f): f is File => f instanceof File);
    if (!uploads.length) {
      return jsonNoStore({ error: "Attach at least one document to analyze.", code: "NO_FILES" }, { status: 400 });
    }
    if (uploads.length > MAX_PROFILER_FILES) {
      return jsonNoStore({ error: `At most ${MAX_PROFILER_FILES} files per analysis.`, code: "TOO_MANY_FILES" }, { status: 400 });
    }
    const totalBytes = uploads.reduce((a, f) => a + f.size, 0);
    if (totalBytes > MAX_PROFILER_TOTAL_BYTES) {
      return jsonNoStore({ error: "Total upload exceeds 35 MB.", code: "TOO_LARGE" }, { status: 400 });
    }

    const targetUniversity = (form.get("targetUniversity") as string)?.trim() || null;
    const targetUniversityDomain = normalizeOfficialDomain(form.get("targetUniversityDomain") as string);
    const targetProgram = (form.get("targetProgram") as string)?.trim() || null;
    const degreeLevel = (form.get("degreeLevel") as string)?.trim() || null;

    const files = await Promise.all(uploads.map(async (f, index) => ({
      index, fileName: f.name, mime: f.type, size: f.size, buffer: Buffer.from(await f.arrayBuffer()),
    })));

    const wantsStream = /application\/x-ndjson|text\/event-stream/.test(request.headers.get("accept") ?? "");

    if (!wantsStream) {
      const outcome = await runAnalysis({ files, targetUniversity, targetUniversityDomain, targetProgram, degreeLevel, client, consultantId: consultant.id });
      if (!outcome.ok) return jsonNoStore(outcome.body, { status: outcome.status });
      return jsonNoStore({ profile: outcome.record }, { status: 201 });
    }

    // ---- NDJSON progress stream ----
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const enc = new TextEncoder();
        const startedAt = Date.now();
        let closed = false;
        const send = (event: object) => {
          if (closed) return;
          try { controller.enqueue(enc.encode(`${JSON.stringify(event)}\n`)); } catch { /* client gone */ }
        };
        const heartbeat = setInterval(() => {
          send({ type: "heartbeat", elapsedMs: Date.now() - startedAt });
        }, HEARTBEAT_MS);
        try {
          const outcome = await runAnalysis({
            files, targetUniversity, targetUniversityDomain, targetProgram, degreeLevel, client,
            consultantId: consultant.id, onProgress: send,
          });
          if (outcome.ok) {
            send({ type: "complete", profileId: outcome.record.id, candidateName: outcome.record.candidateName });
          } else {
            send({ type: "error", error: outcome.body.error, code: outcome.body.code, fileResults: outcome.body.fileResults });
          }
        } catch (error: any) {
          console.error("profiler analyze stream error:", error);
          send({ type: "error", error: "Analysis failed. Please try again.", code: "ANALYZE_ERROR" });
        } finally {
          closed = true;
          clearInterval(heartbeat);
          try { controller.close(); } catch { /* already closed */ }
        }
      },
      cancel() { /* client disconnected — nothing to clean up server-side */ },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "private, no-store, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("profiler analyze error:", error);
    return jsonNoStore({ error: "Analysis failed. Please try again.", code: "ANALYZE_ERROR" }, { status: 500 });
  }
}
