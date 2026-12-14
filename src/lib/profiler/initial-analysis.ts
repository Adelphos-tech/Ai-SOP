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
  type FileResult,
} from "./document-analysis";
import { computeEnglishCalibration, type EnglishSubScores } from "./ielts-calibration";
import {
  getProfilerProfile, updateProfilerProfile,
  type SuggestedQuestion,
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

function prunePending() {
  const cutoff = Date.now() - PENDING_TTL_MS;
  for (const [id, b] of pendingBatches) if (b.receivedAt < cutoff) pendingBatches.delete(id);
}

export function pendingInitialUpload(profileId: string): PendingBatch | null {
  prunePending();
  return pendingBatches.get(profileId) ?? null;
}

// ---- per-profile serial queue ----
const queues = new Map<string, Promise<void>>();

/** Test/ops helper — resolves once any in-flight initial analysis for the profile finishes. */
export async function waitForInitialAnalysis(profileId: string): Promise<void> {
  while (queues.has(profileId)) await queues.get(profileId);
}

export const isInitialAnalysisRunning = (profileId: string) => queues.has(profileId);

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
async function runInitialAnalysis(profileId: string, files: InitialUploadFile[], client: OpenAI): Promise<void> {
  const started = Date.now();
  const existing = await getProfilerProfile(profileId);
  if (!existing) return;

  // ---- Stage A: per-file extraction (concurrency 3, shared budget) ----
  const stageAStart = Date.now();
  const stageA = await analyzeFiles({
    files: files.map((f) => ({ fileName: f.name, mime: f.mime, buffer: f.buffer })),
    client, model: profilerExtractModel(),
    signal: AbortSignal.timeout(STAGE_A_BUDGET_MS),
  });
  const stageAMs = Date.now() - stageAStart;
  const fileResults: FileResult[] = stageA.results.map((r) => ({ ...r, uploadedBy: "student" }) as FileResult & { uploadedBy: "student" });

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
          fileCount: files.length, error: null, analyzedAt: new Date().toISOString(),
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
    fileCount: files.length,
    okFiles: fileResults.filter((f) => f.status === "ok").length,
    inputTokens: stageA.usage.inputTokens + stageB.usage.inputTokens,
    outputTokens: stageA.usage.outputTokens + stageB.usage.outputTokens,
    stageAMs, stageBMs, ms: Date.now() - started,
    extractModel: profilerExtractModel(),
    stage: "profilerInitialAnalysis",
  });
}

function enqueue(profileId: string, job: () => Promise<void>) {
  const prev = queues.get(profileId) ?? Promise.resolve();
  const next = prev.then(job, job);
  queues.set(profileId, next);
  next.finally(() => { if (queues.get(profileId) === next) queues.delete(profileId); });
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
  pendingBatches.set(profileId, { files, receivedAt: Date.now() });
  await patchAutopilot(profileId, (cur) => ({
    autopilotState: "analyzing_uploads",
    initialUpload: {
      status: "analyzing", fileCount: files.length,
      files: files.map((f) => ({ name: f.name.slice(0, 120), size: f.size })),
      submittedAt: new Date().toISOString(), error: null,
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
  const batch = pendingInitialUpload(profileId);
  if (!batch) return "expired";
  await patchAutopilot(profileId, (cur) => ({
    autopilotState: "analyzing_uploads",
    initialUpload: { ...(cur.initialUpload ?? { status: "awaiting" }), status: "analyzing", error: null },
  }));
  enqueue(profileId, async () => {
    try {
      await runInitialAnalysis(profileId, batch.files, client);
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
