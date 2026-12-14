// ============================================================
// POST /api/public/intake/[token]/initial-upload — Link 1 submit.
// The student's whole document batch arrives at once (1–12 files,
// ≤10 MB each, PDF/JPG/PNG/DOCX with magic-byte checks). The link
// is locked, the batch is queued for background Stage A+B
// analysis, and the student gets an immediate 202 confirmation.
// No auth — the intake_token IS the credential.
// ============================================================
import { NextRequest } from "next/server";
import { jsonNoStore } from "@/lib/auth/rbac";
import { getProfileByIntakeToken } from "@/lib/profiler/profiler-store";
import { getOpenAIClient } from "@/lib/ai/openai-client";
import { emitEvent } from "@/lib/observability/events";
import { readAutopilot } from "@/lib/profiler/autopilot-state";
import {
  startInitialAnalysis, validateInitialUploadFile,
  INITIAL_UPLOAD_MAX_FILES, INITIAL_UPLOAD_MAX_BYTES,
} from "@/lib/profiler/initial-analysis";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ token: string }> };

const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX = 20;

// Lightweight in-memory rate limiter — single PM2 instance.
const hits = new Map<string, number[]>();
function rateLimited(key: string): boolean {
  const now = Date.now();
  const list = (hits.get(key) ?? []).filter(t => now - t < RATE_LIMIT_WINDOW_MS);
  if (list.length >= RATE_LIMIT_MAX) { hits.set(key, list); return true; }
  list.push(now);
  hits.set(key, list);
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > RATE_LIMIT_WINDOW_MS) hits.delete(k);
  }
  return false;
}

const isExpired = (expiresAt: string | null) => !!expiresAt && new Date(expiresAt).getTime() < Date.now();

export async function POST(request: NextRequest, { params }: Params) {
  try {
    const { token } = await params;
    const tokenStr = String(token ?? "");
    const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
    if (rateLimited(`${tokenStr}:${ip}`) || rateLimited(`ip:${ip}`)) {
      return jsonNoStore({ error: "Too many attempts — please wait a few minutes and try again.", code: "RATE_LIMITED" }, { status: 429 });
    }

    const rec = await getProfileByIntakeToken(tokenStr);
    if (!rec) return jsonNoStore({ error: "This link is not valid.", code: "NOT_FOUND" }, { status: 404 });
    if (rec.status === "SUBMITTED" || rec.status === "SOP_READY") {
      return jsonNoStore({ error: "This link has already been submitted.", code: "ALREADY_SUBMITTED" }, { status: 409 });
    }
    if (rec.status === "REVOKED" || isExpired(rec.intakeExpiresAt)) {
      return jsonNoStore({ error: "This link has expired — ask your counselor for a new one.", code: "GONE" }, { status: 410 });
    }

    // Link 1 is single-use for uploads — analysis runs exactly once per token.
    const ap = readAutopilot(rec);
    if (ap.autopilotState !== "awaiting_initial_uploads") {
      return jsonNoStore({
        error: ap.initialUpload?.status && ap.initialUpload.status !== "awaiting"
          ? "Your documents were already received — your counselor will send the next link shortly."
          : "This link isn't collecting documents.",
        code: "ALREADY_RECEIVED",
      }, { status: 409 });
    }

    const client = getOpenAIClient();
    if (!client) {
      return jsonNoStore({ error: "Document analysis isn't available right now — please try again shortly.", code: "NOT_CONFIGURED" }, { status: 503 });
    }

    const form = await request.formData().catch(() => null);
    if (!form) return jsonNoStore({ error: "Expected a multipart upload.", code: "BAD_REQUEST" }, { status: 400 });
    const uploads = form.getAll("files").filter((f): f is File => f instanceof File);
    if (!uploads.length) {
      return jsonNoStore({ error: "Attach at least one document before submitting.", code: "NO_FILES" }, { status: 400 });
    }
    if (uploads.length > INITIAL_UPLOAD_MAX_FILES) {
      return jsonNoStore({ error: `You can upload at most ${INITIAL_UPLOAD_MAX_FILES} files — remove a few and try again.`, code: "TOO_MANY_FILES" }, { status: 400 });
    }

    const files: { name: string; mime: string; size: number; buffer: Buffer }[] = [];
    for (const f of uploads) {
      const buffer = Buffer.from(await f.arrayBuffer());
      const check = validateInitialUploadFile({ name: f.name, size: f.size, buffer });
      if (!check.ok) return jsonNoStore({ error: check.error, code: check.code }, { status: check.status });
      files.push({ name: f.name, mime: f.type || "", size: f.size, buffer });
    }

    // Lock Link 1 + queue background analysis — the student never waits on AI.
    await startInitialAnalysis({ profileId: rec.id, files, client });
    emitEvent("profiler_initial_upload_received", { profileId: rec.id, fileCount: files.length });
    return jsonNoStore({
      received: true, fileCount: files.length,
      message: "Documents received! Our team is reviewing them and will send you a short follow-up link on WhatsApp shortly.",
    }, { status: 202 });
  } catch (error: any) {
    console.error("initial-upload error:", error);
    return jsonNoStore({ error: "Something went wrong while receiving your documents — please try again.", code: "UPLOAD_ERROR" }, { status: 500 });
  }
}
