// ============================================================
// Smart Profiler — merge NEW documents into an existing profile.
// Shared by the counselor merge route and student uploads on the
// public intake link. Stage A runs only on the new files; Stage B
// receives the saved candidateProfile + earlier file summary.
//
// Preservation guardrails: never touches intake_token,
// intake_expires_at, answers_json, submitted_at, sop_text,
// questions_json or status; autopilot state is carried over.
// ============================================================
import type OpenAI from "openai";
import { randomUUID } from "crypto";
import { emitEvent } from "@/lib/observability/events";
import {
  analyzeFiles, synthesizeMerge, profilerModel, profilerExtractModel, fileKind, STAGE_A_BUDGET_MS,
  type AnalyzeProgressEvent, type FileResult,
} from "./document-analysis";
import { computeEnglishCalibration, type EnglishSubScores } from "./ielts-calibration";
import {
  getProfilerProfile, updateProfilerProfile, updateProfilerIntake,
  type ProfilerRecord, type SuggestedQuestion,
} from "./profiler-store";
import { MAX_PROFILER_FILE_BYTES } from "./file-validation";

export interface MergeInput {
  files: { index: number; fileName: string; mime: string; size: number; buffer: Buffer }[];
  existing: ProfilerRecord;
  client: OpenAI;
  onProgress?: (event: AnalyzeProgressEvent) => void;
  /** Who supplied the files — student uploads are tagged on fileResults. */
  uploadedBy?: "counselor" | "student";
  /** Student upload: the requestedDocuments slot this file fills. */
  requestedDocumentId?: string | null;
}

export interface MergeSummary {
  mergedFiles: number;
  warnings: number;
  resolvedGaps: number;
  ieltsChanged: boolean;
}

export interface MergeResult {
  profile: ProfilerRecord;
  newSuggestedQuestions: SuggestedQuestion[];
  summary: MergeSummary;
}

export type MergeOutcome =
  | { ok: true; result: MergeResult }
  | { ok: false; body: Record<string, unknown>; status: number };

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export async function runMerge(input: MergeInput): Promise<MergeOutcome> {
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
  const appendedNew = newFileResults.map((f) => ({
    ...f, addedAt: nowIso,
    ...(input.uploadedBy === "student" ? { uploadedBy: "student" as const, requestedDocumentId: input.requestedDocumentId ?? null } : {}),
  }));
  // Re-read autopilot right before writing — the student loop may have
  // advanced (answers, follow-ups, delivery) while Stage A/B were running.
  const latestAutopilot = (await getProfilerProfile(existing.id))?.profile?.autopilot ?? existing.profile?.autopilot;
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
    ...(latestAutopilot ? { autopilot: latestAutopilot } : {}),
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
