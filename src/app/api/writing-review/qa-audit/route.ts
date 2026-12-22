// ============================================================
// POST /api/writing-review/qa-audit
// Read-only OpenAI QA audit of a humanized draft. NEVER rewrites
// text — returns structured diagnosis + Ryne/manual action advice.
// When applicationId is provided, safe context (university /
// program / country) is fetched server-side with the standard
// consultant authorization — the client cannot fake it.
// ============================================================

import { NextRequest, NextResponse } from "next/server";
import { requireConsultantSession, authErrorResponse, AuthError, authorizeStudentAccess } from "@/lib/auth/consultant-session";
import { getApplication } from "@/lib/application/application-repository";
import { runQaAudit, QaAdvisorInputError } from "@/lib/writing-review/qa-advisor";
import { PUBLIC_INTERNAL_ERROR_MESSAGE } from "@/lib/errors/public-error";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: NextRequest) {
  try {
    const consultant = await requireConsultantSession(request); // → 401 when logged out

    let body: any;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Request body must be JSON" }, { status: 400 });
    }

    // Server-side context enrichment — the application's university,
    // program and country fill in anything the client didn't send.
    if (typeof body?.applicationId === "string" && UUID_RE.test(body.applicationId)) {
      const app = await getApplication(body.applicationId).catch(() => null);
      if (app) {
        await authorizeStudentAccess(consultant, app.studentId);
        body.context = {
          ...(body.context && typeof body.context === "object" ? body.context : {}),
          targetUniversity: body?.context?.targetUniversity ?? app.universityName ?? undefined,
          program: body?.context?.program ?? app.programName ?? undefined,
          country: body?.context?.country ?? app.country ?? undefined,
        };
      }
    }

    const result = await runQaAudit(body);
    return NextResponse.json(result);
  } catch (e: any) {
    if (e instanceof QaAdvisorInputError) {
      return NextResponse.json({ error: e.message }, { status: 400 });
    }
    if (e instanceof AuthError) return authErrorResponse(e);
    if (e?.code === "QUOTA_EXHAUSTED") {
      return NextResponse.json({ error: e.message, code: "QUOTA_EXHAUSTED" }, { status: 402 });
    }
    if (e?.message === "OPENAI_NOT_CONFIGURED") {
      return NextResponse.json({ error: "The QA advisor is not configured" }, { status: 503 });
    }
    console.error("[qa-audit] failed:", e?.message ?? e);
    return NextResponse.json({ error: PUBLIC_INTERNAL_ERROR_MESSAGE }, { status: 502 });
  }
}
