// ============================================================
// GET    /api/admin/student-database/[id] — full student record
// PATCH  /api/admin/student-database/[id] — reassign counselor
//          and/or edit contact/target fields (autopilot untouched)
// DELETE /api/admin/student-database/[id] — delete the profile
//          (?force=1 to delete while background analysis runs)
// Admin-only on every verb.
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireAdmin } from "@/lib/auth/rbac";
import {
  counselorMap, findConsultantById, getProfilerProfile,
  reassignProfilerOwner, studentDetailDto, updateProfilerProfile,
} from "@/lib/admin/student-database";
import { normalizeStudentEmail, normalizeWhatsAppPhone, DeliveryInputError } from "@/lib/profiler/student-delivery";
import { deleteStudentProfile } from "@/lib/profiler/profile-delete";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: Params) {
  try {
    await requireAdmin(request);
    const { id } = await params;
    const rec = await getProfilerProfile(String(id ?? ""));
    if (!rec) return jsonNoStore({ error: "Student not found.", code: "NOT_FOUND" }, { status: 404 });
    const counselors = await counselorMap();
    return jsonNoStore({ student: studentDetailDto(rec, counselors) });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("GET /api/admin/student-database/[id] error:", error);
    return jsonNoStore({ error: "Failed to load the student record.", code: "GET_ERROR" }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest, { params }: Params) {
  try {
    await requireAdmin(request);
    const { id } = await params;
    const rec = await getProfilerProfile(String(id ?? ""));
    if (!rec) return jsonNoStore({ error: "Student not found.", code: "NOT_FOUND" }, { status: 404 });

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonNoStore({ error: "Expected a JSON body.", code: "BAD_REQUEST" }, { status: 400 });
    }

    // ---- counselor reassignment ----
    if (typeof body.counselorId === "string" && body.counselorId && body.counselorId !== rec.createdByConsultantId) {
      const target = await findConsultantById(body.counselorId);
      if (!target) return jsonNoStore({ error: "That counselor doesn't exist.", code: "COUNSELOR_NOT_FOUND" }, { status: 404 });
      if (!target.is_active) return jsonNoStore({ error: "That counselor account is deactivated.", code: "COUNSELOR_INACTIVE" }, { status: 400 });
      const ok = await reassignProfilerOwner(rec.id, target.id);
      if (!ok) return jsonNoStore({ error: "Failed to reassign the counselor.", code: "UPDATE_FAILED" }, { status: 500 });
    }

    // ---- contact / target fields (autopilot is never touched) ----
    const patch: Parameters<typeof updateProfilerProfile>[1] = {};
    if (typeof body.studentName === "string" && body.studentName.trim()) {
      patch.candidateName = body.studentName.trim().slice(0, 120);
    }
    if (body.targetUniversity !== undefined) patch.targetUniversity = String(body.targetUniversity ?? "").trim().slice(0, 200) || null;
    if (body.targetProgram !== undefined) patch.targetProgram = String(body.targetProgram ?? "").trim().slice(0, 200) || null;

    const profilePatch: Record<string, string | null> = {};
    try {
      if (body.email !== undefined) {
        profilePatch.email = String(body.email ?? "").trim() ? normalizeStudentEmail(body.email) : null;
      }
      if (body.phone !== undefined) {
        profilePatch.phone = String(body.phone ?? "").trim() ? normalizeWhatsAppPhone(body.phone) : null;
      }
    } catch (e: any) {
      if (e instanceof DeliveryInputError) return jsonNoStore({ error: e.message, code: "INVALID_CONTACT" }, { status: 400 });
      throw e;
    }
    if (patch.candidateName) profilePatch.name = patch.candidateName;
    if (Object.keys(profilePatch).length) {
      // profile_json merge — autopilot key stays exactly as stored.
      patch.profile = { ...(rec.profile ?? {}), ...profilePatch };
    }
    if (Object.keys(patch).length) {
      const ok = await updateProfilerProfile(rec.id, patch);
      if (!ok) return jsonNoStore({ error: "Failed to save changes.", code: "UPDATE_FAILED" }, { status: 500 });
    }

    const fresh = await getProfilerProfile(rec.id);
    const counselors = await counselorMap();
    return jsonNoStore({ student: studentDetailDto(fresh!, counselors) });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("PATCH /api/admin/student-database/[id] error:", error);
    return jsonNoStore({ error: "Failed to update the student record.", code: "PATCH_ERROR" }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest, { params }: Params) {
  try {
    await requireAdmin(request);
    const { id } = await params;
    const rec = await getProfilerProfile(String(id ?? ""));
    if (!rec) return jsonNoStore({ error: "Student not found.", code: "NOT_FOUND" }, { status: 404 });

    const force = new URL(request.url).searchParams.get("force") === "1"
      || new URL(request.url).searchParams.get("force") === "true";
    const result = await deleteStudentProfile(rec.id, { force });
    if (result === "in_flight") {
      return jsonNoStore({
        error: "A document analysis or merge is currently running for this student — wait for it to finish, or delete again with ?force=1.",
        code: "IN_FLIGHT",
      }, { status: 409 });
    }
    return jsonNoStore({ ok: true });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("DELETE /api/admin/student-database/[id] error:", error);
    return jsonNoStore({ error: "Failed to delete the student record.", code: "DELETE_ERROR" }, { status: 500 });
  }
}
