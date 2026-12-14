// ============================================================
// POST /api/profiler/profiles/[id]/merge-documents — merge NEW
// documents into an existing profile without starting over.
// Stage A runs only on the new files; Stage B receives the saved
// candidateProfile + earlier file summary and produces the merged
// profile/brief plus NEW suggested questions.
//
// Preservation guardrails: never touches intake_token,
// intake_expires_at, answers_json, submitted_at, sop_text,
// questions_json or status. When an SOP already exists the row is
// flagged sop_meta_json.staleAfterMerge so the UI can prompt a
// regeneration.
// Streams NDJSON when Accept: application/x-ndjson; otherwise a
// plain JSON { profile, newSuggestedQuestions } response.
// ============================================================
import { NextRequest } from "next/server";
import type OpenAI from "openai";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import { getOpenAIClient } from "@/lib/ai/openai-client";
import { emitEvent } from "@/lib/observability/events";
import {
  analyzeFiles, synthesizeMerge, profilerModel, profilerExtractModel, fileKind, STAGE_A_BUDGET_MS,
  type AnalyzeProgressEvent, type FileResult,
} from "@/lib/profiler/document-analysis";
import { computeEnglishCalibration, type EnglishSubScores } from "@/lib/profiler/ielts-calibration";
import {
  getProfilerProfile, updateProfilerProfile, updateProfilerIntake,
  type ProfilerRecord, type SuggestedQuestion,
} from "@/lib/profiler/profiler-store";
import {
  MAX_PROFILER_FILES, MAX_PROFILER_FILE_BYTES, MAX_PROFILER_TOTAL_BYTES,
} from "@/lib/profiler/file-validation";
import { randomUUID } from "crypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEARTBEAT_MS = 10_000;

type Params = { params: Promise<{ id: string }> };

interface MergeInput {
  files: { index: number; fileName: string; mime: string; size: number; buffer: Buffer }[];
  existing: ProfilerRecord;
  client: OpenAI;
  onProgress?: (event: AnalyzeProgressEvent) => void;
}

interface MergeSummary {
  mergedFiles: number;
  warnings: number;
  resolvedGaps: number;
  ieltsChanged: boolean;
}

interface MergeResult {
  profile: ProfilerRecord;
  newSuggestedQuestions: SuggestedQuestion[];
  summary: MergeSummary;
}

type MergeOutcome =
  | { ok: true; result: MergeResult }
  | { ok: false; body: Record<string, unknown>; status: number };

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

async function runMerge(input: MergeInput): Promise<MergeOutcome> {
  const { files, existing, client, onProgress } = input;

  // ---- Stage A: extract ONLY the new files (concurrency 3) ----
  const preflight: FileResult[] = [];
  const analyzable: MergeInput["files"] = [];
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
      const orig = ev.index != null ? analyzable[ev.index]?.index ?? ev.index : ev.index;
      onProgress?.({ ...ev, index: orig });
    },
  });
  const stageAMs = Date.now() - stageAStart;
  const newFileResults: FileResult[] = [...preflight, ...stageA.results];

  // ---- Stage B: merge synthesis against the saved profile ----
  onProgress?.({ type: "synthesizing" });
  const stageBStart = Date.now();
  const oldQuestions: SuggestedQuestion[] = Array.isArray(existing.questions) ? existing.questions : [];
  const stageB = await synthesizeMerge({
    existingProfile: existing.profile ?? {},
    existingFileResults: Array.isArray(existing.profile?.fileResults) ? existing.profile.fileResults : [],
    existingQuestionPrompts: oldQuestions.map((q) => q.prompt),
    newFileResults,
    client, model: profilerModel(),
  });
  const stageBMs = Date.now() - stageBStart;

  if (stageB.refusal) {
    return { ok: false, status: 502, body: { error: "The AI declined to merge these documents. Remove sensitive content and try again.", code: "PROVIDER_REFUSAL" } };
  }
  if (!stageB.synthesis) {
    const usable = newFileResults.some((f) => f.status === "ok");
    return {
      ok: false, status: usable ? 502 : 422,
      body: {
        error: usable ? "Couldn't merge the extracted content into this profile." : "None of the new files could be read. Check they're clear, unprotected documents.",
        code: "MERGE_EMPTY",
        fileResults: newFileResults,
      },
    };
  }

  const s = stageB.synthesis;
  const nowIso = new Date().toISOString();

  // ---- English calibration: recompute from merged test scores,
  //      but keep a counselor's manual override unless cleared. ----
  const mergedEnglish: EnglishSubScores | null = newFileResults
    .map((f) => f.extraction?.englishTest)
    .find((e): e is EnglishSubScores => !!e && (e.writing != null || e.overall != null || e.production != null || e.cefr != null))
    ?? existing.englishCalibration?.subScores
    ?? null;
  const englishCalibration = computeEnglishCalibration({
    subScores: mergedEnglish,
    manualOverride: existing.englishCalibration?.manualOverride ?? "Auto",
  });
  const ieltsChanged = englishCalibration.calibratedBand !== existing.englishCalibration?.calibratedBand
    || englishCalibration.tier !== existing.englishCalibration?.tier;

  // ---- Merge history: append new file results, keep every prior file ----
  const appendedNew = newFileResults.map((f) => ({ ...f, addedAt: nowIso }));
  const mergedProfile = {
    ...s.candidateProfile,
    // Contact details the new documents don't show stay as saved (counselor may have edited them).
    phone: s.candidateProfile?.phone || existing.profile?.phone || null,
    email: s.candidateProfile?.email || existing.profile?.email || null,
    conflicts: s.conflicts ?? [],
    fileResults: [
      ...(Array.isArray(existing.profile?.fileResults) ? existing.profile.fileResults : []),
      ...appendedNew,
    ],
    ...(existing.profile?.autopilot ? { autopilot: existing.profile.autopilot } : {}),
  };

  // ---- Questions are NEVER overwritten — only NEW, non-duplicate
  //      suggestions are returned for the counselor to opt into. ----
  const existingPrompts = new Set(oldQuestions.map((q) => norm(q.prompt ?? "")));
  const newSuggestedQuestions: SuggestedQuestion[] = (s.suggestedQuestions ?? [])
    .filter((q) => q?.prompt?.trim() && !existingPrompts.has(norm(q.prompt)))
    .slice(0, 5)
    .map((q) => ({
      id: randomUUID(),
      prompt: q.prompt.trim(),
      helperText: q.helperText ?? null,
      category: q.category || "General",
      source: "ai" as const,
      required: q.required === true,
    }));

  const resolvedGaps = Math.max(
    0,
    (existing.brief?.gapsAndRisks?.length ?? 0) - (s.profileBrief?.gapsAndRisks?.length ?? 0),
  );

  // ---- Persist — touches ONLY candidate_name (if refined), profile,
  //      brief and english calibration. status / intake / answers /
  //      questions / sop_text are intentionally absent from the patch. ----
  const name = s.candidateProfile?.name?.trim();
  await updateProfilerProfile(existing.id, {
    ...(name ? { candidateName: name } : {}),
    profile: mergedProfile,
    brief: s.profileBrief,
    englishCalibration,
  });

  // ---- Flag a stale SOP without touching its text ----
  if (existing.sopText) {
    await updateProfilerIntake(existing.id, {
      sopMeta: {
        ...(existing.sopMeta ?? {}),
        staleAfterMerge: true,
        lastMergedAt: nowIso,
      },
    });
  }

  const saved = await getProfilerProfile(existing.id);
  if (!saved) {
    return { ok: false, status: 500, body: { error: "Merge saved but the profile could not be reloaded.", code: "MERGE_RELOAD_FAILED" } };
  }

  emitEvent("profiler_merge_complete", {
    profilerProfileId: existing.id,
    consultantId: existing.createdByConsultantId,
    fileCount: files.length,
    okFiles: newFileResults.filter((f) => f.status === "ok").length,
    inputTokens: stageA.usage.inputTokens + stageB.usage.inputTokens,
    outputTokens: stageA.usage.outputTokens + stageB.usage.outputTokens,
    stageAMs,
    stageBMs,
    extractModel: profilerExtractModel(),
    stage: "profilerMerge",
  });

  return {
    ok: true,
    result: {
      profile: saved,
      newSuggestedQuestions,
      summary: {
        mergedFiles: newFileResults.filter((f) => f.status === "ok").length,
        warnings: newFileResults.filter((f) => f.status !== "ok").length,
        resolvedGaps,
        ieltsChanged,
      },
    },
  };
}

export async function POST(request: NextRequest, { params }: Params) {
  try {
    await requireUser(request);
    const { id } = await params;
    const existing = await getProfilerProfile(id);
    if (!existing) {
      return jsonNoStore({ error: "Profile not found.", code: "NOT_FOUND" }, { status: 404 });
    }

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
      return jsonNoStore({ error: "Attach at least one document to merge.", code: "NO_FILES" }, { status: 400 });
    }
    if (uploads.length > MAX_PROFILER_FILES) {
      return jsonNoStore({ error: `At most ${MAX_PROFILER_FILES} files per merge.`, code: "TOO_MANY_FILES" }, { status: 400 });
    }
    const totalBytes = uploads.reduce((a, f) => a + f.size, 0);
    if (totalBytes > MAX_PROFILER_TOTAL_BYTES) {
      return jsonNoStore({ error: "Total upload exceeds 35 MB.", code: "TOO_LARGE" }, { status: 400 });
    }

    const files = await Promise.all(uploads.map(async (f, index) => ({
      index, fileName: f.name, mime: f.type, size: f.size, buffer: Buffer.from(await f.arrayBuffer()),
    })));

    const wantsStream = /application\/x-ndjson|text\/event-stream/.test(request.headers.get("accept") ?? "");

    if (!wantsStream) {
      const outcome = await runMerge({ files, existing, client });
      if (!outcome.ok) return jsonNoStore(outcome.body, { status: outcome.status });
      return jsonNoStore(outcome.result);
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
          const outcome = await runMerge({ files, existing, client, onProgress: send });
          if (outcome.ok) {
            send({
              type: "complete",
              profile: outcome.result.profile,
              newSuggestedQuestions: outcome.result.newSuggestedQuestions,
              summary: outcome.result.summary,
            });
          } else {
            send({ type: "error", error: outcome.body.error, code: outcome.body.code, fileResults: outcome.body.fileResults });
          }
        } catch (error: any) {
          console.error("profiler merge stream error:", error);
          send({ type: "error", error: "Merge failed. Please try again.", code: "MERGE_ERROR" });
        } finally {
          closed = true;
          clearInterval(heartbeat);
          try { controller.close(); } catch { /* already closed */ }
        }
      },
      cancel() { /* client disconnected */ },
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
    console.error("profiler merge error:", error);
    return jsonNoStore({ error: "Merge failed. Please try again.", code: "MERGE_ERROR" }, { status: 500 });
  }
}
