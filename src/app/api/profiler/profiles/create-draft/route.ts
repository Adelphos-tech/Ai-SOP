// ============================================================
// POST /api/profiler/profiles/create-draft — student-first flow.
// Counselor types a name + WhatsApp number; we create the
// profiler_profiles row in autopilotState "awaiting_initial_uploads"
// and mint Link 1 (the public document-upload link). No files,
// no AI — analysis runs after the student uploads.
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import { createProfilerProfile } from "@/lib/profiler/profiler-store";
import { issueIntakeLink, intakeShareUrl } from "@/lib/profiler/intake-link";
import { computeEnglishCalibration } from "@/lib/profiler/ielts-calibration";
import { normalizeWhatsAppPhone, normalizeStudentEmail, DeliveryInputError } from "@/lib/profiler/student-delivery";
import { emitEvent } from "@/lib/observability/events";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  try {
    const consultant = await requireUser(request);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonNoStore({ error: "Expected a JSON body.", code: "BAD_REQUEST" }, { status: 400 });
    }

    const studentName = String(body.studentName ?? "").trim().slice(0, 120);
    if (!studentName) {
      return jsonNoStore({ error: "Student name is required.", code: "NAME_REQUIRED" }, { status: 400 });
    }

    let phone: string;
    try {
      phone = normalizeWhatsAppPhone(body.phone);
    } catch (e: any) {
      const msg = e instanceof DeliveryInputError ? e.message : "Enter a valid WhatsApp number (e.g. 98765 43210 or +1 415 555 0100).";
      return jsonNoStore({ error: msg, code: "INVALID_PHONE" }, { status: 400 });
    }

    let email: string | null = null;
    if (body.email != null && String(body.email).trim()) {
      try {
        email = normalizeStudentEmail(body.email);
      } catch (e: any) {
        const msg = e instanceof DeliveryInputError ? e.message : "That email address doesn't look right.";
        return jsonNoStore({ error: msg, code: "INVALID_EMAIL" }, { status: 400 });
      }
    }

    const targetUniversity = String(body.targetUniversity ?? "").trim().slice(0, 200) || null;
    const targetProgram = String(body.targetProgram ?? "").trim().slice(0, 200) || null;

    const record = await createProfilerProfile({
      createdByConsultantId: consultant.id,
      candidateName: studentName,
      targetUniversity, targetProgram, degreeLevel: null,
      profile: {
        name: studentName, phone, email,
        autopilot: {
          autopilotState: "awaiting_initial_uploads",
          initialUpload: { status: "awaiting" },
        },
      },
      brief: null,
      englishCalibration: computeEnglishCalibration({ subScores: null }),
      questions: [],
    });

    // Link 1 — the student's document-upload link (status → AWAITING_STUDENT).
    const linked = (await issueIntakeLink(record))!;
    emitEvent("profiler_draft_created", {
      profilerProfileId: record.id, consultantId: consultant.id, flow: "student_upload",
    });
    return jsonNoStore({ id: record.id, intakeUrl: intakeShareUrl(request, linked.intakeToken!), record: linked }, { status: 201 });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("create-draft error:", error);
    return jsonNoStore({ error: "Failed to create the applicant.", code: "CREATE_FAILED" }, { status: 500 });
  }
}
