// ============================================================
// POST /api/writing-review/rehumanize-paragraph
// Targeted single-paragraph re-humanize through RYNE ONLY — the
// replacement for the retired OpenAI paragraph-polish flow. Every
// call is billed through the shared spend ledger. Stateless (no
// document row needed) so both the application HumanizerPanel and
// the standalone studio share it.
// ============================================================

import { NextRequest, NextResponse } from "next/server";
import { requireConsultantSession, authErrorResponse, AuthError } from "@/lib/auth/consultant-session";
import { rehumanizeParagraph, validateRehumanizeInput, RehumanizeInputError } from "@/lib/writing-review/rehumanize-paragraph";
import { PUBLIC_INTERNAL_ERROR_MESSAGE } from "@/lib/errors/public-error";

export async function POST(request: NextRequest) {
  try {
    const consultant = await requireConsultantSession(request); // → 401 when logged out

    let body: any;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Request body must be JSON" }, { status: 400 });
    }

    const str = (v: any) => (typeof v === "string" && v.trim() ? v : undefined);
    const input = validateRehumanizeInput(body, {
      actorId: consultant.id,
      ids: {
        documentId: str(body?.documentId),
        applicationId: str(body?.applicationId),
        studentId: str(body?.studentId),
        versionId: str(body?.versionId),
      },
      signal: request.signal,
    });
    const out = await rehumanizeParagraph(input);
    switch (out.kind) {
      case "OK": return NextResponse.json(out.result);
      case "NOT_CONFIGURED":
      case "CONSENT_REQUIRED": return NextResponse.json({ error: out.notice }, { status: 400 });
      case "OVER_BUDGET": return NextResponse.json({ error: out.notice }, { status: 402 });
      case "TOO_LONG": return NextResponse.json({ error: out.notice }, { status: 413 });
      case "DUPLICATE": return NextResponse.json({ error: out.notice }, { status: 409 });
      case "CANCELLED": return NextResponse.json({ error: "Re-humanize cancelled." }, { status: 499 });
      case "ERROR": return NextResponse.json({ error: out.notice, retryable: out.retryable }, { status: 502 });
    }
  } catch (e: any) {
    if (e instanceof RehumanizeInputError) {
      return NextResponse.json({ error: e.message }, { status: 400 });
    }
    if (e instanceof AuthError) return authErrorResponse(e);
    console.error("[rehumanize-paragraph] failed:", e?.message ?? e);
    return NextResponse.json({ error: PUBLIC_INTERNAL_ERROR_MESSAGE }, { status: 502 });
  }
}
