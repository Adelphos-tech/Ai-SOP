// ============================================================
// Smart Profiler — student missing-document uploads (server)
// ============================================================
// Files uploaded on the public intake link are validated, then
// merged in the background through the SAME Stage A (with ID
// redaction) + Stage B merge pipeline counselors use. Merges run
// one at a time per profile so concurrent uploads never race.
// ============================================================
import type OpenAI from "openai";
import { emitEvent } from "@/lib/observability/events";
import { magicKind } from "./document-analysis";
import { getProfilerProfile, updateProfilerProfile, type ProfilerRecord } from "./profiler-store";
import { runMerge } from "./merge-pipeline";
import { readAutopilot, setGapStatus, type AutopilotData, type RequestedDocumentState } from "./autopilot-state";

export const STUDENT_UPLOAD_MAX_FILES = 5;
export const STUDENT_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
export const STUDENT_UPLOAD_EXTENSIONS = [".pdf", ".jpg", ".jpeg", ".png", ".docx"];

const extOf = (name: string) => { const i = name.lastIndexOf("."); return i >= 0 ? name.slice(i).toLowerCase() : ""; };

/** Student files already merged + ones still being checked. */
export function studentUploadCount(rec: Pick<ProfilerRecord, "profile">): number {
  const merged = (Array.isArray(rec.profile?.fileResults) ? rec.profile.fileResults : [])
    .filter((f: any) => f?.uploadedBy === "student").length;
  const processing = (readAutopilot(rec).requestedDocuments ?? []).filter(d => d.status === "processing").length;
  return merged + processing;
}

export type UploadCheck = { ok: true } | { ok: false; status: 400 | 409 | 413; code: string; error: string };

export function validateStudentUpload(rec: ProfilerRecord, file: { name: string; size: number; buffer: Buffer }): UploadCheck {
  const ext = extOf(file.name);
  if (!STUDENT_UPLOAD_EXTENSIONS.includes(ext)) {
    return { ok: false, status: 400, code: "UNSUPPORTED_TYPE", error: "Please upload a PDF, JPG, PNG or Word (DOCX) file." };
  }
  if (file.size > STUDENT_UPLOAD_MAX_BYTES) {
    return { ok: false, status: 413, code: "FILE_TOO_LARGE", error: `This file is ${(file.size / 1048576).toFixed(1)} MB — the limit is 10 MB. Try a smaller scan or a PDF.` };
  }
  if (file.size === 0) return { ok: false, status: 400, code: "EMPTY_FILE", error: "This file is empty — please choose it again." };
  const expected = ext === ".pdf" ? "pdf" : ext === ".docx" ? "docx" : "image";
  if (magicKind(file.buffer) !== expected) {
    return { ok: false, status: 400, code: "CONTENT_MISMATCH", error: "This file's contents don't match its type — please upload the original PDF, photo or Word file." };
  }
  if (studentUploadCount(rec) >= STUDENT_UPLOAD_MAX_FILES) {
    return { ok: false, status: 409, code: "UPLOAD_LIMIT", error: `You've already uploaded ${STUDENT_UPLOAD_MAX_FILES} files — your counselor will take it from here.` };
  }
  return { ok: true };
}

/** Patch autopilot on the LATEST stored profile (merges rewrite profile_json). */
async function patchAutopilot(profileId: string, fn: (cur: AutopilotData) => Partial<AutopilotData>) {
  const fresh = await getProfilerProfile(profileId);
  if (!fresh) return;
  const cur = readAutopilot(fresh);
  await updateProfilerProfile(profileId, { profile: { ...(fresh.profile ?? {}), autopilot: { ...cur, ...fn(cur) } } });
}

const updateDoc = (docs: RequestedDocumentState[] | undefined, id: string, patch: Partial<RequestedDocumentState>) =>
  (docs ?? []).map(d => (d.id === id ? { ...d, ...patch, updatedAt: new Date().toISOString() } : d));

// ---- per-profile serial queue ----
const queues = new Map<string, Promise<void>>();

/** True while a student missing-doc merge is queued/running for the profile. */
export const isStudentMergeRunning = (profileId: string) => queues.has(profileId);

/** Test/ops helper — resolves once every queued merge for the profile has finished. */
export async function waitForStudentMerges(profileId: string): Promise<void> {
  while (queues.has(profileId)) await queues.get(profileId);
}

/**
 * Mark the slot as processing and queue the background merge. Returns
 * immediately — the student is never kept waiting on Stage A/B.
 */
export async function startStudentDocumentMerge(opts: {
  profileId: string;
  documentId: string;
  file: { name: string; mime: string; size: number; buffer: Buffer };
  client: OpenAI;
}): Promise<void> {
  const { profileId, documentId, file, client } = opts;
  await patchAutopilot(profileId, cur => ({
    requestedDocuments: updateDoc(cur.requestedDocuments, documentId, { status: "processing", fileName: file.name.slice(0, 120), error: null, note: null }),
  }));

  const job = async () => {
    const started = Date.now();
    try {
      const existing = await getProfilerProfile(profileId);
      if (!existing) return;
      const outcome = await runMerge({
        files: [{ index: 0, fileName: file.name, mime: file.mime || "", size: file.size, buffer: file.buffer }],
        existing, client, uploadedBy: "student", requestedDocumentId: documentId,
      });
      const read = outcome.ok && outcome.result.summary.mergedFiles > 0;
      if (!read) {
        await patchAutopilot(profileId, cur => ({
          requestedDocuments: updateDoc(cur.requestedDocuments, documentId, {
            status: "failed", error: outcome.ok ? "The file couldn't be read clearly." : String((outcome.body as any)?.error ?? "Merge failed"),
          }),
        }));
        emitEvent("profiler_student_upload_failed", { profileId, documentId, ms: Date.now() - started });
        return;
      }
      await patchAutopilot(profileId, cur => {
        const doc = (cur.requestedDocuments ?? []).find(d => d.id === documentId);
        return {
          requestedDocuments: updateDoc(cur.requestedDocuments, documentId, { status: "uploaded", error: null }),
          ...(doc?.targetsGapTitle ? { gapStatuses: setGapStatus(cur.gapStatuses, doc.targetsGapTitle, "verified_by_upload", `Verified by ${file.name.slice(0, 80)}`) } : {}),
        };
      });
      emitEvent("profiler_student_upload_merged", {
        profileId, documentId, ms: Date.now() - started,
        englishChanged: outcome.ok ? outcome.result.summary.ieltsChanged : false,
      });
    } catch (e: any) {
      await patchAutopilot(profileId, cur => ({
        requestedDocuments: updateDoc(cur.requestedDocuments, documentId, { status: "failed", error: "Something went wrong while checking this file." }),
      })).catch(() => {});
      emitEvent("profiler_student_upload_failed", { profileId, documentId, reason: String(e?.message ?? e).slice(0, 200) });
    }
  };

  const prev = queues.get(profileId) ?? Promise.resolve();
  const next = prev.then(job, job);
  queues.set(profileId, next);
  next.finally(() => { if (queues.get(profileId) === next) queues.delete(profileId); });
}

/** "I don't have this right now" — never blocks submission; the SOP writes around it. */
export async function setRequestedDocumentUnavailable(profileId: string, documentId: string, unavailable: boolean, note: string | null) {
  await patchAutopilot(profileId, cur => {
    const doc = (cur.requestedDocuments ?? []).find(d => d.id === documentId);
    const cleanNote = note ? note.trim().slice(0, 200) || null : null;
    return {
      requestedDocuments: updateDoc(cur.requestedDocuments, documentId, unavailable
        ? { status: "unavailable", note: cleanNote }
        : { status: "pending", note: null }),
      ...(doc?.targetsGapTitle && unavailable
        ? { gapStatuses: setGapStatus(cur.gapStatuses, doc.targetsGapTitle, "unavailable_write_around", cleanNote ? `Student: ${cleanNote}` : "Student doesn't have this document right now") }
        : {}),
    };
  });
}

