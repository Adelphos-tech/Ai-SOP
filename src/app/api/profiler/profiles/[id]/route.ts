// ============================================================
// GET / PATCH / DELETE /api/profiler/profiles/[id]
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import {
  getProfilerProfile, updateProfilerProfile, updateProfilerIntake,
} from "@/lib/profiler/profiler-store";
import { deleteStudentProfile } from "@/lib/profiler/profile-delete";
import { computeEnglishCalibration, evaluateSopCalibration, recalibrateIfAuto, MANUAL_OVERRIDE_VALUES } from "@/lib/profiler/ielts-calibration";
import { normalizeOfficialDomain } from "@/lib/profiler/university-guidelines";
import { getDeliveryConfigStatus } from "@/lib/profiler/student-delivery";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: Params) {
  try {
    await requireUser(request);
    const { id } = await params;
    const profile = await getProfilerProfile(id);
    if (!profile) return jsonNoStore({ error: "Profile not found.", code: "NOT_FOUND" }, { status: 404 });
    // Re-derive calibration under current rules so older profiles pick up
    // fixed test mappings on load (manual overrides are never touched).
    const fresh = recalibrateIfAuto(profile.englishCalibration);
    if (fresh && fresh !== profile.englishCalibration) {
      profile.englishCalibration = fresh;
      const old = (await getProfilerProfile(id))?.englishCalibration;
      if (old?.tier !== fresh.tier || old?.sourceSummary !== fresh.sourceSummary) {
        await updateProfilerProfile(id, { englishCalibration: fresh });
      }
    }
    return jsonNoStore({ profile, deliveryConfig: getDeliveryConfigStatus() });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("profiler get error:", error);
    return jsonNoStore({ error: "Failed to load profile.", code: "GET_ERROR" }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest, { params }: Params) {
  try {
    await requireUser(request);
    const { id } = await params;
    const existing = await getProfilerProfile(id);
    if (!existing) return jsonNoStore({ error: "Profile not found.", code: "NOT_FOUND" }, { status: 404 });

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonNoStore({ error: "Expected a JSON body.", code: "BAD_REQUEST" }, { status: 400 });
    }

    const patch: Parameters<typeof updateProfilerProfile>[1] = {};
    if (typeof body.candidateName === "string" && body.candidateName.trim()) {
      patch.candidateName = body.candidateName.trim();
    }
    if (body.targetUniversity !== undefined) patch.targetUniversity = body.targetUniversity || null;
    if (body.targetProgram !== undefined) patch.targetProgram = body.targetProgram || null;
    if (body.degreeLevel !== undefined) patch.degreeLevel = body.degreeLevel || null;
    if (body.profile !== undefined && typeof body.profile === "object") {
      // autopilot is server-owned (student intake loop) — never overwritten by counselor saves.
      const { autopilot: _ignored, ...rest } = body.profile ?? {};
      patch.profile = existing.profile?.autopilot ? { ...rest, autopilot: existing.profile.autopilot } : rest;
    }
    // Selected official domain rides inside profile_json — no migration needed.
    if (body.targetUniversityDomain !== undefined) {
      patch.profile = {
        ...(patch.profile ?? existing.profile ?? {}),
        targetUniversityDomain: normalizeOfficialDomain(body.targetUniversityDomain),
      };
    }
    if (Array.isArray(body.questions)) {
      const clean = body.questions.filter(
        (q: any) => q && typeof q.id === "string" && typeof q.prompt === "string" && q.prompt.trim(),
      );
      patch.questions = clean.map((q: any) => ({
        id: q.id,
        prompt: q.prompt.trim(),
        helperText: typeof q.helperText === "string" ? q.helperText : null,
        category: typeof q.category === "string" && q.category ? q.category : "Custom",
        source: ["ai", "default", "counselor"].includes(q.source) ? q.source : "counselor",
        required: q.required === true,
      }));
    }

    // Manual IELTS override → recompute the calibration server-side.
    if (body.manualOverride !== undefined) {
      const ov = MANUAL_OVERRIDE_VALUES.includes(body.manualOverride) ? body.manualOverride : "Auto";
      patch.englishCalibration = computeEnglishCalibration({
        subScores: existing.englishCalibration?.subScores ?? null,
        manualOverride: ov,
      });
    }

    // Inline SOP draft edits — recompute word count + calibration report.
    let sopSaved = false;
    if (typeof body.sopText === "string") {
      const tier = recalibrateIfAuto(existing.englishCalibration)?.tier ?? "BAND_6_5";
      const report = evaluateSopCalibration(body.sopText, tier);
      sopSaved = await updateProfilerIntake(id, {
        sopText: body.sopText,
        sopMeta: {
          ...(existing.sopMeta ?? {}),
          wordCount: report.wordCount,
          appliedTier: tier,
          calibrationReport: report,
          editedAfterGeneration: true,
        },
      });
      if (!sopSaved) return jsonNoStore({ error: "Failed to save the SOP draft.", code: "UPDATE_FAILED" }, { status: 500 });
    }

    if (!Object.keys(patch).length) {
      if (sopSaved) return jsonNoStore({ profile: await getProfilerProfile(id) });
      return jsonNoStore({ error: "Nothing to update.", code: "EMPTY_PATCH" }, { status: 400 });
    }
    const ok = await updateProfilerProfile(id, patch);
    if (!ok) return jsonNoStore({ error: "Failed to save changes.", code: "UPDATE_FAILED" }, { status: 500 });
    return jsonNoStore({ profile: await getProfilerProfile(id) });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("profiler patch error:", error);
    return jsonNoStore({ error: "Failed to save changes.", code: "PATCH_ERROR" }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest, { params }: Params) {
  try {
    const consultant = await requireUser(request);
    const { id } = await params;
    const existing = await getProfilerProfile(id);
    if (!existing) return jsonNoStore({ error: "Profile not found.", code: "NOT_FOUND" }, { status: 404 });
    // Only the profile's creator or an admin may delete; list/read/edit
    // stay shared across all logged-in consultants.
    if (existing.createdByConsultantId !== consultant.id && consultant.role !== "ADMIN") {
      return jsonNoStore({ error: "Only the profile's creator or an administrator can delete it.", code: "FORBIDDEN" }, { status: 403 });
    }
    // Never pull the row out from under a background analysis/merge —
    // admins may override with ?force=1 (background jobs bail safely).
    const force = consultant.role === "ADMIN"
      && ["1", "true"].includes(new URL(request.url).searchParams.get("force") ?? "");
    const result = await deleteStudentProfile(id, { force });
    if (result === "in_flight") {
      return jsonNoStore({
        error: "A document analysis or merge is still running for this profile — wait for it to finish before deleting.",
        code: "IN_FLIGHT",
      }, { status: 409 });
    }
    return jsonNoStore({ ok: true });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("profiler delete error:", error);
    return jsonNoStore({ error: "Failed to delete profile.", code: "DELETE_ERROR" }, { status: 500 });
  }
}
