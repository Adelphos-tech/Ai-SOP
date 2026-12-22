// ============================================================
// GET  /api/humanizer/history — list runs (grouped client-side by
//                                applicantKey; text bodies excluded).
// POST /api/humanizer/history — create the next version for an
//                                applicant (v1, v2, v3 …).
// ============================================================
import { NextRequest } from "next/server";
import {
  AuthError, authErrorResponse, authorizeStudentAccess, requireConsultantSession,
} from "@/lib/auth/consultant-session";
import { jsonNoStore } from "@/lib/auth/rbac";
import {
  createRun, listRuns, normalizeApplicantKey,
  type CreateRunInput, type RyneRunMode,
} from "@/lib/writing-review/humanizer-history";
import { getStudent, getApplication } from "@/lib/application/application-repository";
import { getProfilerProfile } from "@/lib/profiler/profiler-store";
import { countryForDomain } from "@/lib/profiler/university-guidelines";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MODES: RyneRunMode[] = ["balanced", "titan", "apex", "selective", "detection_only"];
const MAX_TEXT = 200_000; // MEDIUMTEXT cap safety — sane upper bound

export async function GET(request: NextRequest) {
  try {
    const consultant = await requireConsultantSession(request);
    const sp = new URL(request.url).searchParams;
    const runs = await listRuns(consultant, {
      q: sp.get("q") ?? undefined,
      applicantKey: sp.get("applicantKey") ?? undefined,
      applicationId: sp.get("applicationId") ?? undefined,
      onlyHumanized: sp.get("onlyHumanized") === "1",
    });
    return jsonNoStore({ runs });
  } catch (e: any) {
    if (e instanceof AuthError) return authErrorResponse(e);
    console.error("humanizer history list error:", e);
    return jsonNoStore({ error: "Failed to load history.", code: "LIST_ERROR" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const consultant = await requireConsultantSession(request);
    const body = await request.json().catch(() => ({}));

    const originalText = String(body.originalText ?? "");
    const humanizedText = String(body.humanizedText ?? "");
    if (!originalText.trim() || !humanizedText.trim()) {
      return jsonNoStore({ error: "originalText and humanizedText are required." }, { status: 400 });
    }
    if (originalText.length > MAX_TEXT || humanizedText.length > MAX_TEXT) {
      return jsonNoStore({ error: `Text exceeds the ${MAX_TEXT.toLocaleString()}-char limit.` }, { status: 400 });
    }
    const ryneMode = String(body.ryneMode ?? "");
    if (!MODES.includes(ryneMode as RyneRunMode)) {
      return jsonNoStore({ error: `ryneMode must be one of: ${MODES.join(", ")}.` }, { status: 400 });
    }

    const studentId = body.studentId ? String(body.studentId) : null;
    const profilerProfileId = body.profilerProfileId ? String(body.profilerProfileId) : null;
    const applicationId = body.applicationId ? String(body.applicationId) : null;

    // Ownership/existence validation on linked entities — resolved
    // records also auto-fill applicant metadata the client didn't send.
    let student: any = null, app: any = null, profile: any = null;
    if (studentId) {
      await authorizeStudentAccess(consultant, studentId); // 400 bad format / 403 disabled
      student = await getStudent(studentId);
      if (!student) {
        return jsonNoStore({ error: "Student not found or not accessible.", code: "LINK_DENIED" }, { status: 403 });
      }
    }
    if (applicationId) {
      app = await getApplication(applicationId).catch(() => null);
      if (!app) {
        return jsonNoStore({ error: "Application not found or not accessible.", code: "LINK_DENIED" }, { status: 403 });
      }
      await authorizeStudentAccess(consultant, app.studentId);
      if (!student) student = await getStudent(app.studentId).catch(() => null);
    }
    if (profilerProfileId) {
      profile = await getProfilerProfile(profilerProfileId).catch(() => null);
      if (!profile) {
        return jsonNoStore({ error: "Profiler profile not found or not accessible.", code: "LINK_DENIED" }, { status: 403 });
      }
      // Profiler profiles are counselor-owned — linking someone else's
      // case to your run is denied (admins exempt).
      if (profile.createdByConsultantId !== consultant.id && consultant.role !== "ADMIN") {
        return jsonNoStore({ error: "Profiler profile not found or not accessible.", code: "LINK_DENIED" }, { status: 403 });
      }
    }

    const linkedStudentId = studentId ?? app?.studentId ?? null;
    const applicantName = String(body.applicantName ?? "").trim()
      || (student ? `${student.firstName} ${student.lastName}`.trim() : "")
      || (profile ? String(profile.candidateName ?? profile.candidate_name ?? "") : "")
      || "Untitled Applicant";
    const applicantKey = normalizeApplicantKey({
      studentId: linkedStudentId, profilerProfileId, applicationId,
      applicantName: body.applicantKey ? undefined : applicantName,
    });
    // An explicit applicantKey may be supplied only when it matches
    // the normalized key — never trust a client-supplied override.
    const input: CreateRunInput = {
      studentId: linkedStudentId, profilerProfileId, applicationId,
      applicantKey, applicantName,
      targetUniversity: (body.targetUniversity ?? app?.universityName ?? profile?.target_university ?? profile?.targetUniversity) ? String(body.targetUniversity ?? app?.universityName ?? profile?.target_university ?? profile?.targetUniversity).slice(0, 255) : null,
      program: (body.program ?? app?.programName ?? profile?.target_program ?? profile?.targetProgram) ? String(body.program ?? app?.programName ?? profile?.target_program ?? profile?.targetProgram).slice(0, 255) : null,
      country: (body.country ?? app?.country ?? (profile ? countryForDomain(profile.profile?.targetUniversityDomain ?? null) : null))
        ? String(body.country ?? app?.country ?? (profile ? countryForDomain(profile.profile?.targetUniversityDomain ?? null) : null)).slice(0, 255) : null,
      ryneMode: ryneMode as RyneRunMode,
      fineTune: body.fineTune ?? null,
      originalText, humanizedText,
      detectionReport: body.detectionReport ?? null,
      qaAudit: body.qaAudit ?? null,
    };
    const run = await createRun(consultant.id, input);
    return jsonNoStore({ run });
  } catch (e: any) {
    if (e instanceof AuthError) return authErrorResponse(e);
    console.error("humanizer history create error:", e);
    return jsonNoStore({ error: "Failed to save run.", code: "CREATE_ERROR" }, { status: 500 });
  }
}
