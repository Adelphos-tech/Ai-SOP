// ============================================================
// POST /api/public/intake/[token]/upload — student missing-document
// upload (multipart: file + documentId) or "I don't have this right
// now" (JSON: { documentId, unavailable, note }). No auth — the
// intake token is the credential. Uploads merge in the background.
// ============================================================
import { NextRequest } from "next/server";
import { jsonNoStore } from "@/lib/auth/rbac";
import { getOpenAIClient } from "@/lib/ai/openai-client";
import { getProfileByIntakeToken } from "@/lib/profiler/profiler-store";
import { readAutopilot } from "@/lib/profiler/autopilot-state";
import {
  STUDENT_UPLOAD_MAX_BYTES, STUDENT_UPLOAD_MAX_FILES, setRequestedDocumentUnavailable,
  startStudentDocumentMerge, studentUploadCount, validateStudentUpload,
} from "@/lib/profiler/student-upload";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ token: string }> };

const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 15;
const hits = new Map<string, number[]>();
function rateLimited(key: string): boolean {
  const now = Date.now();
  const list = (hits.get(key) ?? []).filter(t => now - t < WINDOW_MS);
  if (list.length >= MAX_PER_WINDOW) { hits.set(key, list); return true; }
  list.push(now);
  hits.set(key, list);
  return false;
}

export async function POST(request: NextRequest, { params }: Params) {
  try {
    const { token } = await params;
    const tokenStr = String(token ?? "");
    const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
    if (rateLimited(`${tokenStr}:${ip}`)) {
      return jsonNoStore({ error: "Too many attempts — please wait a few minutes and try again.", code: "RATE_LIMITED" }, { status: 429 });
    }

    const rec = await getProfileByIntakeToken(tokenStr);
    if (!rec) return jsonNoStore({ error: "This link is not valid.", code: "NOT_FOUND" }, { status: 404 });
    if (rec.status === "REVOKED" || (rec.intakeExpiresAt && new Date(rec.intakeExpiresAt).getTime() < Date.now())) {
      return jsonNoStore({ error: "This link has expired — ask your counselor for a new one.", code: "GONE" }, { status: 410 });
    }
    if (rec.status !== "AWAITING_STUDENT") {
      return jsonNoStore({ error: "This questionnaire is already submitted — send any extra documents to your counselor directly.", code: "LOCKED" }, { status: 409 });
    }

    const docs = readAutopilot(rec).requestedDocuments ?? [];
    const isJson = (request.headers.get("content-type") ?? "").includes("application/json");

    if (isJson) {
      const body = await request.json().catch(() => null);
      const doc = docs.find(d => d.id === body?.documentId);
      if (!doc) return jsonNoStore({ error: "That document request wasn't found.", code: "UNKNOWN_DOCUMENT" }, { status: 400 });
      if (doc.status === "processing" || doc.status === "uploaded") {
        return jsonNoStore({ error: "This document is already uploaded.", code: "ALREADY_UPLOADED" }, { status: 409 });
      }
      const unavailable = body?.unavailable !== false;
      await setRequestedDocumentUnavailable(rec.id, doc.id, unavailable, typeof body?.note === "string" ? body.note : null);
      return jsonNoStore({ ok: true, document: { id: doc.id, status: unavailable ? "unavailable" : "pending" } });
    }

    const form = await request.formData().catch(() => null);
    const file = form?.get("file");
    const documentId = String(form?.get("documentId") ?? "");
    const doc = docs.find(d => d.id === documentId);
    if (!doc) return jsonNoStore({ error: "That document request wasn't found.", code: "UNKNOWN_DOCUMENT" }, { status: 400 });
    if (!(file instanceof File)) return jsonNoStore({ error: "Choose a file to upload.", code: "NO_FILE" }, { status: 400 });
    if (doc.status === "processing") {
      return jsonNoStore({ error: "We're still checking your last upload for this document — give it a minute.", code: "IN_PROGRESS" }, { status: 409 });
    }
    // Reject oversize before buffering the whole body.
    if (file.size > STUDENT_UPLOAD_MAX_BYTES) {
      return jsonNoStore({ error: `This file is ${(file.size / 1048576).toFixed(1)} MB — the limit is 10 MB. Try a smaller scan or a PDF.`, code: "FILE_TOO_LARGE" }, { status: 413 });
    }
    const buffer = Buffer.from(await file.arrayBuffer());
    const check = validateStudentUpload(rec, { name: file.name, size: file.size, buffer });
    if (!check.ok) return jsonNoStore({ error: check.error, code: check.code }, { status: check.status });

    const client = getOpenAIClient();
    if (!client) return jsonNoStore({ error: "Uploads are temporarily unavailable — please try again later.", code: "UNAVAILABLE" }, { status: 503 });

    await startStudentDocumentMerge({
      profileId: rec.id, documentId: doc.id,
      file: { name: file.name, mime: file.type, size: file.size, buffer },
      client,
    });
    return jsonNoStore({
      ok: true,
      document: { id: doc.id, status: "processing", fileName: file.name },
      uploadsRemaining: Math.max(0, STUDENT_UPLOAD_MAX_FILES - studentUploadCount(rec) - 1),
    }, { status: 202 });
  } catch (error: any) {
    console.error("public intake upload error:", error);
    return jsonNoStore({ error: "Could not upload the file — please try again.", code: "UPLOAD_ERROR" }, { status: 500 });
  }
}
