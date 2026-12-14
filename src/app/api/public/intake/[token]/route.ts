// ============================================================
// GET /api/public/intake/[token] — public student intake lookup
// POST /api/public/intake/[token] — public student answer submit
// No auth by design — the intake_token IS the credential. Only a
// minimal safe DTO ever leaves this route.
// ============================================================
import { NextRequest } from "next/server";
import { jsonNoStore } from "@/lib/auth/rbac";
import { getProfileByIntakeToken, updateProfilerIntake, updateProfilerProfile } from "@/lib/profiler/profiler-store";
import { getOpenAIClient } from "@/lib/ai/openai-client";
import { emitEvent } from "@/lib/observability/events";
import {
  readAutopilot, evaluateStudentAnswersForFollowUp, applyRound2ToGapStatuses, mergeGapStatuses,
  type AutopilotData, type FollowUpDecision,
} from "@/lib/profiler/intake-followup";
import { getProfilerProfile } from "@/lib/profiler/profiler-store";
import { STUDENT_UPLOAD_MAX_FILES, studentUploadCount } from "@/lib/profiler/student-upload";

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

// One AI gate per profile at a time — single PM2 instance, like the rate limiter.
const gateInFlight = new Set<string>();

/** Minimal safe payload — never leaks consultant IDs, profile_json, brief_json, conflicts, sop_text. */
function publicDto(rec: any) {
  const expired = isExpired(rec.intakeExpiresAt);
  const status = rec.status === "REVOKED" ? "REVOKED"
    : expired && rec.status === "AWAITING_STUDENT" ? "EXPIRED"
    : rec.status === "SUBMITTED" || rec.status === "SOP_READY" ? "SUBMITTED"
    : rec.status;
  const open = status === "AWAITING_STUDENT";
  const ap = readAutopilot(rec);
  // Student-first flow: Link 1 collects documents (not questions).
  const stage: string | null =
    ap.autopilotState === "awaiting_initial_uploads" ? "initial_upload"
    : ap.autopilotState === "analyzing_uploads" || ap.autopilotState === "analysis_failed" ? "upload_received"
    : null;
  const step: 1 | 2 = open && ap.autopilotState === "awaiting_followup" ? 2 : 1;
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
    stage,
    expiresAt: rec.intakeExpiresAt ?? null,
    submittedAt: rec.submittedAt ?? null,
    // Questions are only meaningful while the link is open; a reopened link
    // pre-fills the student's earlier answers so they can edit and resubmit.
    step,
    questions: open && step === 1 && !stage ? (rec.questions ?? []).map((q: any) => ({
      id: q.id,
      prompt: q.prompt,
      helperText: q.helperText ?? null,
      category: q.category ?? null,
      required: q.required === true,
      draftAnswer: answersById.get(q.id) ?? null,
    })) : [],
    // Step 2 — AI follow-up clarifications (resumes here if the student reopens the link).
    followUpQuestions: open && step === 2 ? (ap.followUpQuestions ?? []).map(q => ({
      id: q.id, prompt: q.prompt, hint: q.hint ?? null, category: q.category ?? null, required: true,
      draftAnswer: answersById.get(q.id) ?? null,
    })) : [],
    // Optional missing-document slots — never block submission.
    requestedDocuments: open && !stage ? (ap.requestedDocuments ?? []).map(d => ({
      id: d.id, label: d.label, reason: d.reason,
      status: d.status === "failed" ? "pending" : d.status,
      note: d.note ?? null, fileName: d.fileName ?? null,
    })) : [],
    uploadsRemaining: open && !stage ? Math.max(0, STUDENT_UPLOAD_MAX_FILES - studentUploadCount(rec)) : 0,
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

    const ap = readAutopilot(rec);
    if (ap.autopilotState === "awaiting_initial_uploads" || ap.autopilotState === "analyzing_uploads" || ap.autopilotState === "analysis_failed") {
      return jsonNoStore({ error: "Your questionnaire isn't ready yet — your counselor will send the next link shortly.", code: "NOT_READY" }, { status: 409 });
    }
    if (ap.autopilotState === "awaiting_followup") return submitRound2(rec, ap, answers);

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
    if (gateInFlight.has(rec.id)) {
      return jsonNoStore({ error: "Your answers are already being reviewed — please wait a moment.", code: "IN_PROGRESS" }, { status: 409 });
    }

    // Save Round 1 first so nothing is lost if the student closes the tab
    // during the AI check. Earlier follow-up answers (reopened link) are kept.
    const priorRound2 = (Array.isArray(rec.answers) ? rec.answers : []).filter((a: any) => a?.round === 2);
    const round1Saved = await updateProfilerIntake(rec.id, { answers: [...clean, ...priorRound2] });
    if (!round1Saved) return jsonNoStore({ error: "Could not save your answers — please try again.", code: "SAVE_FAILED" }, { status: 500 });

    // ---- AI quality gate: at most once per link, always fails open ----
    let decision: FollowUpDecision | null = null;
    let evaluation: AutopilotData["evaluation"];
    if (ap.evaluatedAt) {
      evaluation = "skipped_already_evaluated";
    } else {
      gateInFlight.add(rec.id);
      const started = Date.now();
      try {
        const client = getOpenAIClient();
        if (!client) throw new Error("OpenAI is not configured");
        decision = await evaluateStudentAnswersForFollowUp({
          client, profile: rec.profile, brief: rec.brief, questions, answers: clean,
          targetProgram: rec.targetProgram, targetUniversity: rec.targetUniversity,
        });
        evaluation = decision.needsFollowUp ? "followup" : "passed";
        emitEvent("profiler_followup_gate", {
          profileId: rec.id, needsFollowUp: decision.needsFollowUp, questions: decision.followUpQuestions.length,
          inputTokens: decision.usage.inputTokens, outputTokens: decision.usage.outputTokens, ms: Date.now() - started,
        });
      } catch (e: any) {
        evaluation = "failed_open";
        emitEvent("profiler_followup_gate_failed_open", { profileId: rec.id, reason: String(e?.message ?? e).slice(0, 200), ms: Date.now() - started });
      } finally {
        gateInFlight.delete(rec.id);
      }
    }
    const nowIso = new Date().toISOString();
    const evaluatedAt = ap.evaluatedAt ?? nowIso;

    if (decision?.needsFollowUp) {
      await saveAutopilot(rec, cur => ({
        autopilotState: "awaiting_followup", followUpRound: 1,
        followUpQuestions: decision!.followUpQuestions, gapStatuses: mergeGapStatuses(cur.gapStatuses, decision!.gapStatuses),
        evaluatedAt, evaluation,
      }));
      return jsonNoStore({
        ok: true, step: 2,
        followUpQuestions: decision.followUpQuestions.map(q => ({ id: q.id, prompt: q.prompt, hint: q.hint, category: q.category, required: true, draftAnswer: null })),
      });
    }

    const submittedAt = new Date();
    await saveAutopilot(rec, cur => ({
      autopilotState: "ready_for_sop", followUpRound: cur.followUpRound ?? 0,
      gapStatuses: decision ? mergeGapStatuses(cur.gapStatuses, decision.gapStatuses) : cur.gapStatuses ?? [],
      evaluatedAt, evaluation, completedAt: submittedAt.toISOString(),
    }));
    const ok = await updateProfilerIntake(rec.id, { status: "SUBMITTED", submittedAt });
    if (!ok) return jsonNoStore({ error: "Could not save your answers — please try again.", code: "SAVE_FAILED" }, { status: 500 });
    return jsonNoStore({ ok: true, step: "done", submittedAt: submittedAt.toISOString() });
  } catch (error: any) {
    console.error("public intake submit error:", error);
    return jsonNoStore({ error: "Could not submit your answers — please try again.", code: "SUBMIT_ERROR" }, { status: 500 });
  }
}

/**
 * Apply an autopilot patch on top of the LATEST stored profile — a
 * background student-upload merge may have rewritten profile_json
 * since this request read it.
 */
async function saveAutopilot(rec: any, patch: (cur: AutopilotData) => Partial<AutopilotData>) {
  const fresh = (await getProfilerProfile(rec.id)) ?? rec;
  const cur = readAutopilot(fresh);
  await updateProfilerProfile(rec.id, { profile: { ...(fresh.profile ?? {}), autopilot: { ...cur, ...patch(cur) } } });
}

/** Round 2 (final) — no AI call. Answered follow-ups are appended; skipped ones become write-around. */
async function submitRound2(rec: any, ap: AutopilotData, answers: any[]) {
  const followUps = ap.followUpQuestions ?? [];
  const byId = new Map<string, any>(answers.filter((a: any) => a?.questionId).map((a: any) => [a.questionId, a]));
  const round2: { questionId: string; prompt: string; answer: string; round: 2 }[] = [];
  const answeredIds = new Set<string>();
  for (const q of followUps) {
    const a = byId.get(q.id);
    const text = a && a.skipped !== true ? String(a.answer ?? "").trim().slice(0, MAX_ANSWER_CHARS) : "";
    if (!text) continue; // blank or skipped → "write around it"
    round2.push({ questionId: q.id, prompt: q.prompt, answer: text, round: 2 });
    answeredIds.add(q.id);
  }
  const followUpIds = new Set(followUps.map(q => q.id));
  const kept = (Array.isArray(rec.answers) ? rec.answers : []).filter((a: any) => !followUpIds.has(a?.questionId));
  const submittedAt = new Date();
  await saveAutopilot(rec, cur => ({
    autopilotState: "ready_for_sop",
    gapStatuses: mergeGapStatuses(cur.gapStatuses, applyRound2ToGapStatuses(cur.gapStatuses, followUps, answeredIds)),
    completedAt: submittedAt.toISOString(),
  }));
  const ok = await updateProfilerIntake(rec.id, { answers: [...kept, ...round2], status: "SUBMITTED", submittedAt });
  if (!ok) return jsonNoStore({ error: "Could not save your answers — please try again.", code: "SAVE_FAILED" }, { status: 500 });
  emitEvent("profiler_followup_round2", { profileId: rec.id, answered: answeredIds.size, skipped: followUps.length - answeredIds.size });
  return jsonNoStore({ ok: true, step: "done", submittedAt: submittedAt.toISOString() });
}
