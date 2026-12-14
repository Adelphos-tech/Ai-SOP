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
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import { getOpenAIClient } from "@/lib/ai/openai-client";
import { emitEvent } from "@/lib/observability/events";
import { type AnalyzeProgressEvent } from "@/lib/profiler/document-analysis";
import { getProfilerProfile } from "@/lib/profiler/profiler-store";
import {
  MAX_PROFILER_FILES, MAX_PROFILER_FILE_BYTES, MAX_PROFILER_TOTAL_BYTES,
} from "@/lib/profiler/file-validation";
import { runMerge } from "@/lib/profiler/merge-pipeline";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEARTBEAT_MS = 10_000;

type Params = { params: Promise<{ id: string }> };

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
