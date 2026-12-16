// ============================================================
// POST /api/profiler/analyze — multipart document upload + 2-stage
// AI analysis. Creates the profiler_profiles shell BEFORE the run
// starts so a timeout/crash/restart always leaves a retryable row
// (analysis_failed + in-memory batch) instead of losing the upload.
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
  preflightProfilerFiles, type AnalyzeProgressEvent, type ProfilerUploadFile,
} from "@/lib/profiler/document-analysis";
import { computeEnglishCalibration } from "@/lib/profiler/ielts-calibration";
import { normalizeOfficialDomain } from "@/lib/profiler/university-guidelines";
import { createProfilerProfile } from "@/lib/profiler/profiler-store";
import { startCounselorAnalysis } from "@/lib/profiler/initial-analysis";
import {
  MAX_PROFILER_FILES, MAX_PROFILER_TOTAL_BYTES,
} from "@/lib/profiler/file-validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEARTBEAT_MS = 10_000;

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

    const files: ProfilerUploadFile[] = await Promise.all(uploads.map(async (f, index) => ({
      index, fileName: f.name, mime: f.type, size: f.size, buffer: Buffer.from(await f.arrayBuffer()),
    })));

    const wantsStream = /application\/x-ndjson|text\/event-stream/.test(request.headers.get("accept") ?? "");

    // Nothing could ever be read — same short-circuit as before, no shell needed.
    const { warnings, analyzable } = preflightProfilerFiles(files);
    if (!analyzable.length) {
      const body = {
        error: "None of the uploaded files could be read — check they're clear, unprotected documents in a supported format.",
        code: "ANALYSIS_EMPTY", fileResults: warnings,
      };
      if (!wantsStream) return jsonNoStore(body, { status: 422 });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder();
          warnings.forEach((w) => controller.enqueue(enc.encode(`${JSON.stringify({ type: "file_warning", fileName: w.fileName, warning: w.warning })}\n`)));
          controller.enqueue(enc.encode(`${JSON.stringify({ type: "error", ...body })}\n`));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "private, no-store, no-transform", "X-Accel-Buffering": "no" },
      });
    }

    // ---- Shell profile first: the row survives whatever happens next ----
    const shell = await createProfilerProfile({
      createdByConsultantId: consultant.id,
      candidateName: "Analyzing documents…",
      targetUniversity, targetProgram, degreeLevel,
      profile: {
        autopilot: {
          autopilotState: "analyzing_uploads",
          initialUpload: {
            status: "analyzing", source: "counselor", fileCount: files.length,
            files: files.map((f) => ({ name: f.fileName.slice(0, 120), size: f.size })),
            submittedAt: new Date().toISOString(),
            analysisStartedAt: new Date().toISOString(),
            progress: { phase: "reading", filesDone: 0, filesTotal: files.length },
          },
        },
      },
      brief: {},
      englishCalibration: computeEnglishCalibration({ subScores: null }),
      questions: [],
    });

    const launch = (onProgress?: (event: AnalyzeProgressEvent) => void) =>
      startCounselorAnalysis({
        profileId: shell.id,
        files: files.map((f) => ({ name: f.fileName, mime: f.mime, size: f.size, buffer: f.buffer })),
        targets: { university: targetUniversity, universityDomain: targetUniversityDomain, program: targetProgram, degreeLevel },
        client, onProgress,
      });

    if (!wantsStream) {
      try {
        const outcome = await launch();
        if (!outcome.ok) {
          return jsonNoStore({ error: outcome.error, code: outcome.code, fileResults: outcome.fileResults, profileId: shell.id },
            { status: outcome.code === "ANALYSIS_EMPTY" ? 422 : 502 });
        }
        return jsonNoStore({ profile: outcome.record }, { status: 201 });
      } catch (error: any) {
        console.error("profiler analyze error:", error);
        emitEvent("profiler_analyze_failed", { profileId: shell.id, fileCount: files.length, reason: String(error?.message ?? error).slice(0, 200), stage: "profilerAnalyze" });
        return jsonNoStore({ error: "Analysis failed — your upload was saved. Open the profile to retry.", code: "ANALYZE_ERROR", profileId: shell.id }, { status: 500 });
      }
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
          const outcome = await launch(send);
          if (outcome.ok) {
            send({ type: "complete", profileId: outcome.record.id, candidateName: outcome.record.candidateName });
          } else {
            send({ type: "error", error: outcome.error, code: outcome.code, fileResults: outcome.fileResults, profileId: shell.id });
          }
        } catch (error: any) {
          console.error("profiler analyze stream error:", error);
          emitEvent("profiler_analyze_failed", { profileId: shell.id, fileCount: files.length, reason: String(error?.message ?? error).slice(0, 200), stage: "profilerAnalyze" });
          send({ type: "error", error: "Analysis failed — your upload was saved. Open the profile to retry.", code: "ANALYZE_ERROR", profileId: shell.id });
        } finally {
          closed = true;
          clearInterval(heartbeat);
          try { controller.close(); } catch { /* already closed */ }
        }
      },
      cancel() { /* client disconnected — the queued run keeps going in the background */ },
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
