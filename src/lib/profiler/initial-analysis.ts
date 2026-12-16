// ============================================================
// Smart Profiler — student-first initial uploads (server)
// ============================================================
// Link 1 collects documents directly from the student. On submit
// we lock the link, flip autopilot to "analyzing_uploads", and
// run the same Stage A (per-file, with ID redaction) + Stage B
// (synthesis, English calibration, question defaults) pipeline
// in the background. Success fills the EXISTING draft profile —
// counselor-entered contact info and delivery history are
// preserved — and rotates a fresh Link 2 token for the
// questionnaire. Failure parks the profile in "analysis_failed"
// with a plain-English reason and a retry.
//
// No files are persisted to disk. The submitted buffers are kept
// in memory only long enough to analyze (or retry) — they are
// cleared as soon as the run resolves.
// ============================================================
import { randomUUID } from "crypto";
import type OpenAI from "openai";
import { emitEvent } from "@/lib/observability/events";
import {
  analyzeFiles, synthesizeProfile, buildProfilerQuestions, sanitizeRequestedDocuments,
  profilerModel, profilerExtractModel, STAGE_A_BUDGET_MS, magicKind,
  preflightProfilerFiles, extractedCandidateName, type AnalyzeProgress, type FileResult,
} from "./document-analysis";
import { computeEnglishCalibration, type EnglishSubScores } from "./ielts-calibration";
import {
  getProfilerProfile, updateProfilerProfile, registerAnalysisRunningGuard,
  type ProfilerRecord, type SuggestedQuestion,
} from "./profiler-store";
import { issueIntakeLink } from "./intake-link";
import { readAutopilot, type AutopilotData, type InitialUploadData } from "./autopilot-state";
import { STUDENT_UPLOAD_EXTENSIONS, STUDENT_UPLOAD_MAX_BYTES } from "./student-upload";

export const INITIAL_UPLOAD_MAX_FILES = 12;
export const INITIAL_UPLOAD_MAX_BYTES = STUDENT_UPLOAD_MAX_BYTES;
export const INITIAL_UPLOAD_EXTENSIONS = STUDENT_UPLOAD_EXTENSIONS;

const extOf = (name: string) => { const i = name.lastIndexOf("."); return i >= 0 ? name.slice(i).toLowerCase() : ""; };

export type InitialUploadFile = { name: string; mime: string; size: number; buffer: Buffer };

export type InitialUploadCheck = { ok: true } | { ok: false; status: 400 | 413; code: string; error: string };

/** Per-file validation — same rules as the missing-doc upload, tighter kind check. */
export function validateInitialUploadFile(file: { name: string; size: number; buffer: Buffer }): InitialUploadCheck {
  const ext = extOf(file.name);
  if (!INITIAL_UPLOAD_EXTENSIONS.includes(ext)) {
    return { ok: false, status: 400, code: "UNSUPPORTED_TYPE", error: "Please upload PDF, JPG, PNG or Word (DOCX) files only." };
  }
  if (file.size > INITIAL_UPLOAD_MAX_BYTES) {
    return { ok: false, status: 413, code: "FILE_TOO_LARGE", error: `"${file.name.slice(0, 60)}" is ${(file.size / 1048576).toFixed(1)} MB — the limit is 10 MB per file. Try a smaller scan or a PDF.` };
  }
  if (file.size === 0) {
    return { ok: false, status: 400, code: "EMPTY_FILE", error: `"${file.name.slice(0, 60)}" is empty — please choose it again.` };
  }
  const expected = ext === ".pdf" ? "pdf" : ext === ".docx" ? "docx" : "image";
  if (magicKind(file.buffer) !== expected) {
    return { ok: false, status: 400, code: "CONTENT_MISMATCH", error: `"${file.name.slice(0, 60)}" doesn't match its file type — please upload the original PDF, photo or Word file.` };
  }
  return { ok: true };
}

/** Patch autopilot on the LATEST stored profile — never clobber delivery history. */
async function patchAutopilot(profileId: string, fn: (cur: AutopilotData) => Partial<AutopilotData>) {
  const fresh = await getProfilerProfile(profileId);
  if (!fresh) return;
  const cur = readAutopilot(fresh);
  await updateProfilerProfile(profileId, { profile: { ...(fresh.profile ?? {}), autopilot: { ...cur, ...fn(cur) } } });
}

// ---- in-memory file cache (retry after analysis failure needs the bytes) ----
interface PendingBatch { files: InitialUploadFile[]; receivedAt: number }
const pendingBatches = new Map<string, PendingBatch>();
const PENDING_TTL_MS = 6 * 60 * 60 * 1000; // retry within 6h

/** Keep an upload batch in memory so a failed analysis can be retried. */
function stashPending(profileId: string, files: InitialUploadFile[]): void {
  pendingBatches.set(profileId, { files, receivedAt: Date.now() });
}

function prunePending() {
  const cutoff = Date.now() - PENDING_TTL_MS;
  for (const [id, b] of pendingBatches) if (b.receivedAt < cutoff) pendingBatches.delete(id);
}

export function pendingInitialUpload(profileId: string): PendingBatch | null {
  prunePending();
  return pendingBatches.get(profileId) ?? null;
}

/**
 * Stage A results persisted mid-run (both paths save fileResults after
 * extraction). A retry can resume straight at Stage B — no upload buffers
 * needed, so it survives restarts and the pending-batch TTL.
 */
function persistedStageAResults(rec: ProfilerRecord): FileResult[] | null {
  const fr = rec?.profile?.fileResults;
  if (!Array.isArray(fr) || !fr.length) return null;
  return fr.some((f: any) => f?.status === "ok" && f?.extraction) ? (fr as FileResult[]) : null;
}

/**
 * Persist live progress into initialUpload so the profile page (30s poll)
 * can show "Read 9 of 15 documents…" / "Writing the profile summary…".
 * Writes at most every ~1.5s — a single-row UPDATE each, best-effort.
 */
function progressPersister(profileId: string, filesTotal: number): AnalyzeProgress {
  let done = 0;
  let lastWrite = 0;
  return (ev) => {
    if (ev.type === "file_done" || ev.type === "file_warning") done++;
    else if (ev.type !== "synthesizing") return;
    const now = Date.now();
    if (ev.type !== "synthesizing" && now - lastWrite < 1500 && done < filesTotal) return;
    lastWrite = now;
    const progress = ev.type === "synthesizing"
      ? { phase: "synthesizing" as const, filesDone: filesTotal, filesTotal }
      : { phase: "reading" as const, filesDone: done, filesTotal };
    patchAutopilot(profileId, (cur) => ({
      initialUpload: { ...(cur.initialUpload ?? { status: "awaiting" }), progress },
    })).catch(() => {});
  };
}

/** Backfill the placeholder shell name once Stage A knows the real one. */
async function persistStageAResults(profileId: string, fileResults: FileResult[]): Promise<void> {
  const cur = await getProfilerProfile(profileId);
  if (!cur) return;
  const candidateName = cur.candidateName === "Analyzing documents…"
    ? extractedCandidateName(fileResults) ?? cur.candidateName
    : cur.candidateName;
  await updateProfilerProfile(profileId, {
    candidateName,
    profile: { ...(cur.profile ?? {}), fileResults },
  }).catch(() => {});
}

// ---- per-profile serial queue ----
const queues = new Map<string, Promise<unknown>>();

/** Test/ops helper — resolves once any in-flight initial analysis for the profile finishes. */
export async function waitForInitialAnalysis(profileId: string): Promise<void> {
  while (queues.has(profileId)) await queues.get(profileId)!.catch(() => {});
}

export const isInitialAnalysisRunning = (profileId: string) => queues.has(profileId);
registerAnalysisRunningGuard(isInitialAnalysisRunning);

const plainError = (e: any): string => {
  const msg = String(e?.message ?? e ?? "").slice(0, 200);
  if (/timeout|timed out|abort/i.test(msg)) return "The analysis ran out of time — try again.";
  return "Something went wrong while analyzing the documents.";
};

/**
 * Run Stage A + B over the student's batch and write the results into the
 * EXISTING profile row. Counselor-entered phone/email/targets and the whole
 * autopilot delivery history survive; only extracted fields are updated.
 * On success a fresh Link 2 token is issued; on failure the profile is parked
 * in "analysis_failed" (files stay in memory for retry).
 */
async function runInitialAnalysis(profileId: string, files: InitialUploadFile[], client: OpenAI, stageAResults?: FileResult[]): Promise<void> {
  const started = Date.now();
  const existing = await getProfilerProfile(profileId);
  if (!existing) return;

  // ---- Stage A: per-file extraction (concurrency 3, shared budget) ----
  // A retry after a Stage B failure resumes from persisted fileResults —
  // no paid re-extraction, no need for the in-memory upload buffers.
  let stageAUsage = { inputTokens: 0, outputTokens: 0 };
  let stageAMs = 0;
  let fileResults: FileResult[];
  if (stageAResults) {
    fileResults = stageAResults;
  } else {
    const persistProgress = progressPersister(profileId, files.length);
    const stageAStart = Date.now();
    const stageA = await analyzeFiles({
      files: files.map((f) => ({ fileName: f.name, mime: f.mime, buffer: f.buffer })),
      client, model: profilerExtractModel(),
      signal: AbortSignal.timeout(STAGE_A_BUDGET_MS),
      onProgress: persistProgress,
    });
    stageAMs = Date.now() - stageAStart;
    stageAUsage = stageA.usage;
    fileResults = stageA.results.map((r) => ({ ...r, uploadedBy: "student" }) as FileResult & { uploadedBy: "student" });
    persistProgress({ type: "synthesizing" });
    await persistStageAResults(profileId, fileResults);
  }

  // ---- Stage B: cross-document synthesis ----
  const stageBStart = Date.now();
  const stageB = await synthesizeProfile({
    fileResults,
    targetUniversity: existing.targetUniversity, targetProgram: existing.targetProgram,
    degreeLevel: existing.degreeLevel, client, model: profilerModel(),
  });
  const stageBMs = Date.now() - stageBStart;

  if (stageB.refusal || !stageB.synthesis) {
    const usable = fileResults.some((f) => f.status === "ok");
    const error = stageB.refusal
      ? "The AI declined to read these documents — they may contain sensitive content."
      : usable
        ? "Couldn't build a profile from the extracted content."
        : "None of the uploaded files could be read — check they're clear, unprotected documents.";
    await patchAutopilot(profileId, (cur) => ({
      autopilotState: "analysis_failed",
      initialUpload: { ...(cur.initialUpload ?? { status: "awaiting" }), status: "failed", error },
    }));
    emitEvent("profiler_initial_analysis_failed", { profileId, usable, refusal: stageB.refusal, ms: Date.now() - started });
    return;
  }

  // ---- English calibration + final questions (same recipe as counselor analysis) ----
  const english: EnglishSubScores | null = fileResults
    .map((f) => f.extraction?.englishTest)
    .find((e): e is EnglishSubScores => !!e && (e.writing != null || e.overall != null || e.production != null || e.cefr != null)) ?? null;
  const englishCalibration = computeEnglishCalibration({ subScores: english });
  const finalQuestions = buildProfilerQuestions<SuggestedQuestion>(stageB.synthesis.suggestedQuestions, randomUUID);

  // Re-read before writing so nothing clobbers a concurrent autopilot edit.
  const fresh = await getProfilerProfile(profileId);
  if (!fresh) return;
  const cur = readAutopilot(fresh);
  const kept = fresh.profile ?? {};
  const extracted = stageB.synthesis.candidateProfile ?? {};

  await updateProfilerProfile(profileId, {
    // Counselor-entered name/contact/targets win — they know the student.
    candidateName: fresh.candidateName || extracted.name || "Unknown Candidate",
    profile: {
      ...extracted,
      name: fresh.candidateName || extracted.name,
      phone: kept.phone || extracted.phone || null,
      email: kept.email || extracted.email || null,
      conflicts: stageB.synthesis.conflicts,
      fileResults,
      autopilot: {
        ...cur,
        autopilotState: "waiting_student",
        requestedDocuments: sanitizeRequestedDocuments(stageB.synthesis.requestedDocuments),
        initialUpload: {
          ...(cur.initialUpload ?? {}), status: "analyzed",
          fileCount: fileResults.length, error: null, analyzedAt: new Date().toISOString(),
          progress: null,
        } as InitialUploadData,
      },
    },
    brief: stageB.synthesis.profileBrief,
    englishCalibration,
    questions: finalQuestions,
  });

  // Rotate a fresh Link 2 token — Link 1 is permanently consumed.
  await issueIntakeLink((await getProfilerProfile(profileId))!);

  pendingBatches.delete(profileId);
  emitEvent("profiler_initial_analysis_complete", {
    profileId,
    fileCount: fileResults.length,
    okFiles: fileResults.filter((f) => f.status === "ok").length,
    inputTokens: stageAUsage.inputTokens + stageB.usage.inputTokens,
    outputTokens: stageAUsage.outputTokens + stageB.usage.outputTokens,
    stageAMs, stageBMs, ms: Date.now() - started,
    extractModel: profilerExtractModel(),
    stage: "profilerInitialAnalysis",
  });
}

function enqueue<T>(profileId: string, job: () => Promise<T>): Promise<T> {
  const prev = queues.get(profileId) ?? Promise.resolve();
  const next = prev.then(job, job);
  queues.set(profileId, next);
  next.finally(() => { if (queues.get(profileId) === next) queues.delete(profileId); }).catch(() => {});
  return next;
}

/**
 * Lock Link 1 and queue the background analysis. Called by the public
 * initial-upload route after validation — returns immediately (202).
 */
export async function startInitialAnalysis(opts: {
  profileId: string;
  files: InitialUploadFile[];
  client: OpenAI;
}): Promise<void> {
  const { profileId, files, client } = opts;
  stashPending(profileId, files);
  await patchAutopilot(profileId, (cur) => ({
    autopilotState: "analyzing_uploads",
    initialUpload: {
      status: "analyzing", source: "student", fileCount: files.length,
      files: files.map((f) => ({ name: f.name.slice(0, 120), size: f.size })),
      submittedAt: new Date().toISOString(), error: null,
      analysisStartedAt: new Date().toISOString(),
      progress: { phase: "reading", filesDone: 0, filesTotal: files.length },
    },
  }));
  enqueue(profileId, async () => {
    try {
      await runInitialAnalysis(profileId, files, client);
    } catch (e: any) {
      await patchAutopilot(profileId, (cur) => ({
        autopilotState: "analysis_failed",
        initialUpload: { ...(cur.initialUpload ?? { status: "awaiting" }), status: "failed", error: plainError(e) },
      })).catch(() => {});
      emitEvent("profiler_initial_analysis_failed", { profileId, reason: String(e?.message ?? e).slice(0, 200) });
    }
  });
}

/**
 * Counselor retry — re-queues the same in-memory batch. Returns false when
 * the buffers are gone (server restart) or a run is already in flight.
 */
export async function retryInitialAnalysis(profileId: string, client: OpenAI): Promise<"queued" | "running" | "expired"> {
  if (queues.has(profileId)) return "running";
  const rec = await getProfilerProfile(profileId);
  if (!rec) return "expired";
  // Persisted Stage A results let us resume at Stage B with no buffers.
  const persisted = persistedStageAResults(rec);
  const batch = pendingInitialUpload(profileId);
  if (!persisted && !batch) return "expired";
  const total = persisted?.length ?? batch?.files.length ?? 0;
  await patchAutopilot(profileId, (cur) => ({
    autopilotState: "analyzing_uploads",
    initialUpload: {
      ...(cur.initialUpload ?? { status: "awaiting" }), status: "analyzing", error: null,
      analysisStartedAt: new Date().toISOString(),
      progress: persisted
        ? { phase: "synthesizing" as const, filesDone: total, filesTotal: total }
        : { phase: "reading" as const, filesDone: 0, filesTotal: total },
    },
  }));
  enqueue(profileId, async () => {
    try {
      await runInitialAnalysis(profileId, batch?.files ?? [], client, persisted ?? undefined);
    } catch (e: any) {
      await patchAutopilot(profileId, (cur) => ({
        autopilotState: "analysis_failed",
        initialUpload: { ...(cur.initialUpload ?? { status: "awaiting" }), status: "failed", error: plainError(e) },
      })).catch(() => {});
      emitEvent("profiler_initial_analysis_failed", { profileId, retry: true, reason: String(e?.message ?? e).slice(0, 200) });
    }
  });
  return "queued";
}

// ============================================================
// Counselor desk uploads — the "Upload Docs Myself" path.
// Same Stage A+B machinery and the same per-profile queue, but the
// end state is a plain DRAFT (counselor reviews before any link is
// sent) — no Link 2 rotation, no waiting_student flip. The profile
// row exists before the run starts, so a timeout/crash/restart
// always leaves a retryable record instead of vanishing silently.
// ============================================================

export interface CounselorTargets {
  university?: string | null;
  universityDomain?: string | null;
  program?: string | null;
  degreeLevel?: string | null;
}

export type CounselorAnalysisOutcome =
  | { ok: true; record: ProfilerRecord }
  | { ok: false; error: string; code: string; fileResults?: FileResult[] };

async function runCounselorAnalysis(
  profileId: string,
  files: InitialUploadFile[],
  targets: CounselorTargets,
  client: OpenAI,
  onProgress?: AnalyzeProgress,
  stageAResults?: FileResult[],
): Promise<CounselorAnalysisOutcome> {
  const started = Date.now();
  const existing = await getProfilerProfile(profileId);
  if (!existing) return { ok: false, error: "Profile no longer exists.", code: "NOT_FOUND" };

  // ---- Stage A: per-file extraction (preflight skips hopeless files) ----
  // A retry after a Stage B failure resumes from persisted fileResults —
  // no paid re-extraction, no need for the in-memory upload buffers.
  let stageAUsage = { inputTokens: 0, outputTokens: 0 };
  let stageAMs = 0;
  let fileResults: FileResult[];
  const persistProgress = progressPersister(profileId, files.length || stageAResults?.length || 0);
  if (stageAResults) {
    fileResults = stageAResults;
    persistProgress({ type: "synthesizing" });
  } else {
    const { warnings, analyzable } = preflightProfilerFiles(
      files.map((f, index) => ({ index, fileName: f.name, mime: f.mime, size: f.size, buffer: f.buffer })),
    );
    warnings.forEach((w) => onProgress?.({ type: "file_warning", fileName: w.fileName, warning: w.warning }));
    const stageAStart = Date.now();
    const stageA = await analyzeFiles({
      files: analyzable.map((f) => ({ fileName: f.fileName, mime: f.mime, buffer: f.buffer })),
      client, model: profilerExtractModel(),
      signal: AbortSignal.timeout(STAGE_A_BUDGET_MS),
      onProgress: (ev) => {
        persistProgress(ev);
        const orig = ev.index != null ? analyzable[ev.index]?.index ?? ev.index : ev.index;
        onProgress?.({ ...ev, index: orig });
      },
    });
    stageAMs = Date.now() - stageAStart;
    stageAUsage = stageA.usage;
    fileResults = [...warnings, ...stageA.results];
  }

  // Persist Stage A progress so a crash mid-Stage-B still leaves partial
  // data (and a resumable retry); backfills the placeholder shell name.
  await persistStageAResults(profileId, fileResults);

  // ---- Stage B: cross-document synthesis ----
  persistProgress({ type: "synthesizing" });
  onProgress?.({ type: "synthesizing" });
  const stageBStart = Date.now();
  const stageB = await synthesizeProfile({
    fileResults,
    targetUniversity: targets.university, targetProgram: targets.program,
    degreeLevel: targets.degreeLevel, client, model: profilerModel(),
  });
  const stageBMs = Date.now() - stageBStart;

  const fail = async (error: string, code: string): Promise<CounselorAnalysisOutcome> => {
    await patchAutopilot(profileId, (cur) => ({
      autopilotState: "analysis_failed",
      initialUpload: { ...(cur.initialUpload ?? { status: "awaiting" }), status: "failed", error },
    }));
    emitEvent("profiler_analyze_failed", {
      profileId, fileCount: fileResults.length,
      okFiles: fileResults.filter((f) => f.status === "ok").length,
      code, ms: Date.now() - started, stage: "profilerAnalyze",
    });
    return { ok: false, error, code, fileResults };
  };

  if (stageB.refusal) {
    return fail("The AI declined to synthesize these documents. Remove sensitive content and try again.", "PROVIDER_REFUSAL");
  }
  if (!stageB.synthesis) {
    const usable = fileResults.some((f) => f.status === "ok");
    return fail(
      usable
        ? "Couldn't build a profile from the extracted content — press Retry Analysis to try again."
        : "None of the uploaded files could be read — check they're clear, unprotected documents.",
      "ANALYSIS_EMPTY",
    );
  }

  // ---- English calibration + questions (same recipe as before) ----
  const english: EnglishSubScores | null = fileResults
    .map((f) => f.extraction?.englishTest)
    .find((e): e is EnglishSubScores => !!e && (e.writing != null || e.overall != null || e.production != null || e.cefr != null)) ?? null;
  const englishCalibration = computeEnglishCalibration({ subScores: english });
  const finalQuestions = buildProfilerQuestions<SuggestedQuestion>(stageB.synthesis.suggestedQuestions, randomUUID);

  const fresh = await getProfilerProfile(profileId);
  if (!fresh) return { ok: false, error: "Profile no longer exists.", code: "NOT_FOUND" };
  const cur = readAutopilot(fresh);
  const extracted = stageB.synthesis.candidateProfile ?? {};

  await updateProfilerProfile(profileId, {
    candidateName: extracted.name || fresh.candidateName,
    profile: {
      ...extracted,
      ...(targets.universityDomain ? { targetUniversityDomain: targets.universityDomain } : {}),
      conflicts: stageB.synthesis.conflicts,
      fileResults,
      autopilot: {
        ...cur,
        // Counselor flow ends in a plain draft — no autopilotState, no link.
        autopilotState: undefined,
        requestedDocuments: sanitizeRequestedDocuments(stageB.synthesis.requestedDocuments),
        initialUpload: {
          ...(cur.initialUpload ?? {}), source: "counselor", status: "analyzed",
          fileCount: fileResults.length, error: null, analyzedAt: new Date().toISOString(),
          progress: null,
        } as InitialUploadData,
      },
    },
    brief: stageB.synthesis.profileBrief,
    englishCalibration,
    questions: finalQuestions,
  });
  pendingBatches.delete(profileId);

  const record = (await getProfilerProfile(profileId))!;
  emitEvent("profiler_analyze_complete", {
    profilerProfileId: profileId,
    consultantId: record.createdByConsultantId,
    fileCount: fileResults.length,
    okFiles: fileResults.filter((f) => f.status === "ok").length,
    inputTokens: stageAUsage.inputTokens + stageB.usage.inputTokens,
    outputTokens: stageAUsage.outputTokens + stageB.usage.outputTokens,
    stageAMs, stageBMs,
    extractModel: profilerExtractModel(),
    stage: "profilerAnalyze",
  });
  return { ok: true, record };
}

/**
 * Queue the counselor-upload analysis for a profile that already exists
 * (the analyze route creates the shell first). Awaits through the shared
 * per-profile queue and resolves with the run's outcome — the route keeps
 * streaming progress events meanwhile.
 */
export function startCounselorAnalysis(opts: {
  profileId: string;
  files: InitialUploadFile[];
  targets: CounselorTargets;
  client: OpenAI;
  onProgress?: AnalyzeProgress;
}): Promise<CounselorAnalysisOutcome> {
  stashPending(opts.profileId, opts.files);
  return enqueue(opts.profileId, async () => {
    try {
      return await runCounselorAnalysis(opts.profileId, opts.files, opts.targets, opts.client, opts.onProgress);
    } catch (e: any) {
      await patchAutopilot(opts.profileId, (cur) => ({
        autopilotState: "analysis_failed",
        initialUpload: { ...(cur.initialUpload ?? { status: "awaiting" }), status: "failed", error: plainError(e) },
      })).catch(() => {});
      // No emitEvent here — the route's outer catch emits profiler_analyze_failed.
      throw e;
    }
  });
}

/** Retry a failed counselor-upload analysis using the in-memory batch. */
export async function retryCounselorAnalysis(profileId: string, client: OpenAI): Promise<"queued" | "running" | "expired"> {
  if (queues.has(profileId)) return "running";
  const rec = await getProfilerProfile(profileId);
  if (!rec) return "expired";
  // Persisted Stage A results let us resume at Stage B with no buffers —
  // retry works even after a restart or once the pending-batch TTL lapses.
  const persisted = persistedStageAResults(rec);
  const batch = pendingInitialUpload(profileId);
  if (!persisted && !batch) return "expired";
  const total = persisted?.length ?? batch?.files.length ?? 0;
  await patchAutopilot(profileId, (cur) => ({
    autopilotState: "analyzing_uploads",
    initialUpload: {
      ...(cur.initialUpload ?? { status: "awaiting" }), status: "analyzing", error: null,
      analysisStartedAt: new Date().toISOString(),
      progress: persisted
        ? { phase: "synthesizing" as const, filesDone: total, filesTotal: total }
        : { phase: "reading" as const, filesDone: 0, filesTotal: total },
    },
  }));
  enqueue(profileId, async () => {
    try {
      await runCounselorAnalysis(profileId, batch?.files ?? [], {
        university: rec.targetUniversity, program: rec.targetProgram,
        universityDomain: rec.profile?.targetUniversityDomain, degreeLevel: rec.degreeLevel,
      }, client, undefined, persisted ?? undefined);
    } catch (e: any) {
      await patchAutopilot(profileId, (cur) => ({
        autopilotState: "analysis_failed",
        initialUpload: { ...(cur.initialUpload ?? { status: "awaiting" }), status: "failed", error: plainError(e) },
      })).catch(() => {});
      emitEvent("profiler_analyze_failed", { profileId, retry: true, reason: String(e?.message ?? e).slice(0, 200), stage: "profilerAnalyze" });
    }
  });
  return "queued";
}
