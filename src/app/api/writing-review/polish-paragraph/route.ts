// ============================================================
// POST /api/writing-review/polish-paragraph
// Surgical per-paragraph fine-tune for humanized drafts — OpenAI
// only, ZERO Ryne spend. Stateless (no document row needed) so both
// the application HumanizerPanel and the standalone studio share it.
// ============================================================

import { NextRequest, NextResponse } from "next/server";
import { requireConsultantSession, authErrorResponse, AuthError } from "@/lib/auth/consultant-session";
import { polishParagraph, ParagraphPolishInputError } from "@/lib/writing-review/paragraph-polish";
import { PUBLIC_INTERNAL_ERROR_MESSAGE } from "@/lib/errors/public-error";

export async function POST(request: NextRequest) {
  try {
    await requireConsultantSession(request); // → 401 when logged out

    let body: any;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Request body must be JSON" }, { status: 400 });
    }

    const result = await polishParagraph(body);
    return NextResponse.json(result);
  } catch (e: any) {
    if (e instanceof ParagraphPolishInputError) {
      return NextResponse.json({ error: e.message }, { status: 400 });
    }
    if (e instanceof AuthError) return authErrorResponse(e);
    if (e?.code === "QUOTA_EXHAUSTED") {
      return NextResponse.json({ error: e.message, code: "QUOTA_EXHAUSTED" }, { status: 402 });
    }
    if (e?.message === "OPENAI_NOT_CONFIGURED") {
      return NextResponse.json({ error: "Paragraph polish is not configured" }, { status: 503 });
    }
    console.error("[polish-paragraph] failed:", e?.message ?? e);
    return NextResponse.json({ error: PUBLIC_INTERNAL_ERROR_MESSAGE }, { status: 502 });
  }
}
