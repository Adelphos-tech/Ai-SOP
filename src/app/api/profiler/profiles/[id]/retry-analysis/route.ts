// ============================================================
// POST /api/profiler/profiles/[id]/retry-analysis — counselor
// 1-click retry after the student's initial-upload analysis
// failed. Re-runs Stage A+B on the in-memory batch. Once the
// buffers are gone (server restart / TTL) it answers 409 and the
// counselor falls back to uploading the files themselves.
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import { getProfilerProfile } from "@/lib/profiler/profiler-store";
import { getOpenAIClient } from "@/lib/ai/openai-client";
import { autopilotStateFor, readAutopilot } from "@/lib/profiler/autopilot-state";
import { retryCounselorAnalysis, retryInitialAnalysis } from "@/lib/profiler/initial-analysis";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function POST(_request: NextRequest, { params }: Params) {
  try {
    await requireUser(_request);
    const { id } = await params;
    const rec = await getProfilerProfile(String(id ?? ""));
    if (!rec) return jsonNoStore({ error: "Profile not found.", code: "NOT_FOUND" }, { status: 404 });
    if (autopilotStateFor(rec) !== "analysis_failed") {
      return jsonNoStore({ error: "This profile isn't waiting on a failed analysis.", code: "NOT_FAILED" }, { status: 409 });
    }

    const client = getOpenAIClient();
    if (!client) {
      return jsonNoStore({ error: "AI analysis is not configured on the server.", code: "NOT_CONFIGURED" }, { status: 503 });
    }

    // Counselor-uploaded batches re-run the draft-filling counselor analysis;
    // student batches re-run the Link-1 → Link-2 initial pipeline.
    const source = readAutopilot(rec).initialUpload?.source;
    const result = source === "counselor"
      ? await retryCounselorAnalysis(rec.id, client)
      : await retryInitialAnalysis(rec.id, client);
    if (result === "running") {
      return jsonNoStore({ error: "Analysis is already running — give it a moment.", code: "IN_PROGRESS" }, { status: 409 });
    }
    if (result === "expired") {
      return jsonNoStore({
        error: "The uploaded files are no longer in memory — upload them yourself using \"Upload Docs Myself\", or send the student a new link.",
        code: "FILES_EXPIRED",
      }, { status: 409 });
    }
    return jsonNoStore({ retrying: true }, { status: 202 });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("retry-analysis error:", error);
    return jsonNoStore({ error: "Failed to retry the analysis.", code: "RETRY_FAILED" }, { status: 500 });
  }
}
