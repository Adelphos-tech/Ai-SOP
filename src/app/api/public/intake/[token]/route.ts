// ============================================================
// GET /api/public/intake/[token] — public student intake lookup
// POST /api/public/intake/[token] — public student answer submit
// No auth by design — the intake_token IS the credential. Only a
// minimal safe DTO ever leaves this route.
// ============================================================
import { NextRequest } from "next/server";
import { jsonNoStore } from "@/lib/auth/rbac";
import { getProfileByIntakeToken, updateProfilerIntake } from "@/lib/profiler/profiler-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ token: string }> };

const MAX_ANSWER_CHARS = 3000;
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

/** Minimal safe payload — never leaks consultant IDs, profile_json, brief_json, conflicts, sop_text. */
function publicDto(rec: any) {
  const expired = isExpired(rec.intakeExpiresAt);
  const status = rec.status === "REVOKED" ? "REVOKED"
    : expired && rec.status === "AWAITING_STUDENT" ? "EXPIRED"
    : rec.status === "SUBMITTED" || rec.status === "SOP_READY" ? "SUBMITTED"
    : rec.status;
  const open = status === "AWAITING_STUDENT";
  const answersById = new Map<string, string>(
    (Array.isArray(rec.answers) ? rec.answers : [])
      .filter((a: any) => a?.questionId && typeof a?.answer === "string")
      .map((a: any) => [a.questionId, a.answer]),
  );
  return {
    candidateName: rec.candidateName,
    targetUniversity: rec.targetUniversity ?? null,
    targetProgram: rec.targetProgram ?? null,
    degreeLevel: rec.degreeLevel ?? null,
    status,
    expiresAt: rec.intakeExpiresAt ?? null,
    submittedAt: rec.submittedAt ?? null,
    // Questions are only meaningful while the link is open; a reopened link
    // pre-fills the student's earlier answers so they can edit and resubmit.
    questions: open ? (rec.questions ?? []).map((q: any) => ({
      id: q.id,
      prompt: q.prompt,
      helperText: q.helperText ?? null,
      category: q.category ?? null,
      required: q.required === true,
      draftAnswer: answersById.get(q.id) ?? null,
    })) : [],
  };
}

export async function GET(_request: NextRequest, { params }: Params) {
  try {
    const { token } = await params;
    const rec = await getProfileByIntakeToken(String(token ?? ""));
    if (!rec) return jsonNoStore({ error: "This link is not valid.", code: "NOT_FOUND" }, { status: 404 });
    return jsonNoStore({ intake: publicDto(rec) });
  } catch (error: any) {
    console.error("public intake get error:", error);
    return jsonNoStore({ error: "Failed to load the questionnaire.", code: "GET_ERROR" }, { status: 500 });
  }
}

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
      return jsonNoStore({ error: "This questionnaire has already been submitted.", code: "ALREADY_SUBMITTED", submittedAt: rec.submittedAt }, { status: 409 });
    }
    if (rec.status === "REVOKED" || isExpired(rec.intakeExpiresAt)) {
      return jsonNoStore({ error: "This link has expired — ask your counselor for a new one.", code: "GONE" }, { status: 410 });
    }
    if (rec.status !== "AWAITING_STUDENT") {
      return jsonNoStore({ error: "This questionnaire is not open for answers yet.", code: "NOT_OPEN" }, { status: 409 });
    }

    const body = await request.json().catch(() => null);
    const answers = Array.isArray(body?.answers) ? body.answers : null;
    if (!answers) {
      return jsonNoStore({ error: "Expected { answers: [{ questionId, prompt, answer }] }.", code: "BAD_REQUEST" }, { status: 400 });
    }

    const questions: any[] = rec.questions ?? [];
    const byId = new Map(questions.map(q => [q.id, q]));
    const clean: { questionId: string; prompt: string; answer: string }[] = [];
    const missing: string[] = [];
    for (const a of answers) {
      const q = a?.questionId ? byId.get(a.questionId) : null;
      if (!q) continue; // unknown question IDs are ignored, never trusted
      const text = String(a.answer ?? "").trim().slice(0, MAX_ANSWER_CHARS);
      clean.push({ questionId: q.id, prompt: q.prompt, answer: text });
    }
    const missingQs: any[] = [];
    for (const q of questions) {
      if (q.required && !clean.find(c => c.questionId === q.id && c.answer)) { missing.push(q.id); missingQs.push(q); }
    }
    if (missing.length) {
      const prompts = missingQs.map(q => `“${String(q.prompt).slice(0, 120)}”`).join(", ");
      return jsonNoStore({
        error: `Please answer the required question${missing.length === 1 ? "" : "s"} before submitting: ${prompts}.`,
        code: "REQUIRED_MISSING", missing,
      }, { status: 400 });
    }

    const submittedAt = new Date();
    const ok = await updateProfilerIntake(rec.id, {
      answers: clean, status: "SUBMITTED", submittedAt,
    });
    if (!ok) return jsonNoStore({ error: "Could not save your answers — please try again.", code: "SAVE_FAILED" }, { status: 500 });
    return jsonNoStore({ ok: true, submittedAt: submittedAt.toISOString() });
  } catch (error: any) {
    console.error("public intake submit error:", error);
    return jsonNoStore({ error: "Could not submit your answers — please try again.", code: "SUBMIT_ERROR" }, { status: 500 });
  }
}
