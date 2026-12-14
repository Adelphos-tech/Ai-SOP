// ============================================================
// Smart Profiler — Autopilot student loop (Round 1 → AI gate →
// Round 2 → ready_for_sop). Mocked DB + OpenAI, zero network.
// Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" npx tsx tests/profiler-autopilot.test.ts
// ============================================================
import assert from "node:assert/strict";
import { createHash } from "crypto";
import { NextRequest } from "next/server";

import { GET as publicIntake, POST as submitIntake } from "../src/app/api/public/intake/[token]/route";
import { PATCH as patchProfile } from "../src/app/api/profiler/profiles/[id]/route";
import { POST as generateSopRoute } from "../src/app/api/profiler/profiles/[id]/generate-sop/route";
import { createProfilerProfile, getProfilerProfile, updateProfilerIntake, listProfilerProfiles } from "../src/lib/profiler/profiler-store";
import { computeEnglishCalibration } from "../src/lib/profiler/ielts-calibration";
import { getOpenAIClient } from "../src/lib/ai/openai-client";
import {
  evaluateStudentAnswersForFollowUp, applyRound2ToGapStatuses, autopilotStateFor, readAutopilot,
} from "../src/lib/profiler/intake-followup";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.stack ?? e}`); }
}

const now = Date.now();
const COUNSELOR = { id: "c-1", email: "kai@dvivid.test", name: "Kai Counselor", role: "CONSULTANT", organization_id: null, is_active: 1 };
const TOKEN = "8".repeat(64);
const tokenHash = (t: string) => createHash("sha256").update(t).digest("hex");
function seedDb() {
  globalThis.__MOCK_DB = {
    consultants: { [COUNSELOR.id]: { ...COUNSELOR, password_hash: "x", created_at: new Date(), updated_at: new Date() } },
    sessionRows: {
      [tokenHash(TOKEN)]: {
        session_id: "sess-ap", expires_at: new Date(now + 3600_000),
        consultant_id: COUNSELOR.id, email: COUNSELOR.email, name: COUNSELOR.name,
        role: COUNSELOR.role, organization_id: null, is_active: 1,
      },
    },
    profilerProfiles: {},
  } as any;
}
let ipSeq = 0;
const req = (path: string, init: RequestInit = {}) => new NextRequest(`http://localhost${path}`, {
  ...init, headers: { ...(init.headers || {}), "x-forwarded-for": `10.0.0.${++ipSeq}` },
});
const authed = (init: RequestInit = {}) => ({ ...init, headers: { ...(init.headers || {}), cookie: `dvivid_session=${TOKEN}` } });
const idp = (id: string) => ({ params: Promise.resolve({ id }) });
const tokp = (token: string) => ({ params: Promise.resolve({ token }) });
const jsonBody = (b: any, method = "POST"): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(b) });

const GAPS = [
  { title: "Employment gap 2022–2023", detail: "12-month gap", mitigation: "Explain" },
  { title: "Missing final transcript", detail: "Semesters 7–8 absent", mitigation: "Upload" },
];

async function openProfile(token: string) {
  const p = await createProfilerProfile({
    createdByConsultantId: COUNSELOR.id,
    candidateName: "Arjun Mehta", targetUniversity: "University of Toronto", targetProgram: "MS Computer Science",
    profile: { name: "Arjun Mehta", education: [{ degree: "B.Tech" }], projects: [{ name: "Fraud detection" }], conflicts: [], fileResults: [] },
    brief: { executiveSummary: "Solid engineer.", strengths: [], gapsAndRisks: GAPS, recommendedSopAngle: { openingHook: "h", narrativeArc: "a", careerGoals: "g" } },
    englishCalibration: computeEnglishCalibration({ subScores: { test: "IELTS", writing: 7.0, overall: 7.5 } }),
    questions: [
      { id: "q1", prompt: "What drew you to computer science?", helperText: null, category: "Motivation", source: "ai", required: true },
      { id: "q2", prompt: "Why this program at Toronto?", helperText: null, category: "Program Fit", source: "ai", required: true },
      { id: "q3", prompt: "Share a project link (optional)", helperText: null, category: "Links", source: "ai", required: false },
    ],
  });
  await updateProfilerIntake(p.id, { intakeToken: token, intakeExpiresAt: new Date(now + 7 * 86400000), status: "AWAITING_STUDENT" });
  return p;
}

// ---- OpenAI stub: records every call; behaviour swappable per test ----
let calls: any[] = [];
let behaviour: (opts: any) => any = () => { throw new Error("no behaviour set"); };
function installStub() {
  const client: any = getOpenAIClient();
  client.responses = { create: async (opts: any, reqOpts: any) => { calls.push({ opts, reqOpts }); return behaviour(opts); } };
}
const gateReply = (d: any) => ({ status: "completed", output: [], output_text: JSON.stringify(d), usage: { input_tokens: 50, output_tokens: 40 } });

const CONCRETE = [
  { questionId: "q1", answer: "Building a fraud-detection model at Paytm that cut false positives 18% made me want to study ML systems properly." },
  { questionId: "q2", answer: "Toronto's CSC2515 and Prof. X's Vector Institute lab match my work on anomaly detection." },
];
const VAGUE = [
  { questionId: "q1", answer: "I like AI." },
  { questionId: "q2", answer: "It is a good university." },
];

async function main() {
  seedDb();
  process.env.OPENAI_API_KEY = "test-key";
  installStub();

  await check("concrete Round 1 → needsFollowUp false → ready_for_sop + SUBMITTED + token locked", async () => {
    calls = [];
    behaviour = () => gateReply({
      needsFollowUp: false, followUpQuestions: [],
      gapStatuses: [
        { title: "Employment gap 2022–2023", status: "resolved_by_answer", note: "Explained via Paytm role" },
        { title: "Missing final transcript", status: "needs_document", note: null },
      ],
    });
    const p = await openProfile("tok-concrete");
    const res = await submitIntake(req("/api/public/intake/tok-concrete", jsonBody({ answers: CONCRETE })), tokp("tok-concrete"));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.step, "done");
    assert.equal(calls.length, 1, "exactly one AI gate call");
    // structured-output contract
    const o = calls[0].opts;
    assert.equal(o.text.format.type, "json_schema");
    assert.equal(o.text.format.strict, true);
    assert.equal(o.max_output_tokens, 900);
    assert.equal(calls[0].reqOpts.maxRetries, 0);
    assert.equal(calls[0].reqOpts.timeout, 25_000);
    const saved = await getProfilerProfile(p.id);
    assert.equal(saved!.status, "SUBMITTED");
    const ap = readAutopilot(saved!);
    assert.equal(ap.autopilotState, "ready_for_sop");
    assert.equal(ap.followUpRound, 0);
    assert.equal(ap.evaluation, "passed");
    assert.deepEqual(ap.gapStatuses!.map(g => g.status), ["resolved_by_answer", "needs_document"]);
    assert.equal(autopilotStateFor(saved!), "ready_for_sop");
    // locked: resubmit → 409 with zero AI calls
    calls = [];
    const again = await submitIntake(req("/api/public/intake/tok-concrete", jsonBody({ answers: CONCRETE })), tokp("tok-concrete"));
    assert.equal(again.status, 409);
    assert.equal(calls.length, 0);
  });

  await check("vague Round 1 → follow-up (≤3) → Round 1 saved + awaiting_followup → GET resumes Step 2 → Round 2 appends + locks", async () => {
    calls = [];
    behaviour = () => gateReply({
      needsFollowUp: true,
      followUpQuestions: [
        { prompt: "What specific moment made you choose computer science?", hint: "A project, job or class.", category: "Motivation", targetsGapTitle: null },
        { prompt: "Which Toronto courses or labs fit your goals?", hint: null, category: "Program Fit", targetsGapTitle: null },
        { prompt: "What did you do during your 2022–2023 gap?", hint: null, category: "Gap Explanation", targetsGapTitle: "Employment gap 2022–2023" },
        { prompt: "A fourth question that must be dropped", hint: null, category: "Extra", targetsGapTitle: null },
      ],
      gapStatuses: [
        { title: "Employment gap 2022–2023", status: "needs_followup", note: null },
        { title: "Missing final transcript", status: "needs_document", note: null },
      ],
    });
    const p = await openProfile("tok-vague");
    const res = await submitIntake(req("/api/public/intake/tok-vague", jsonBody({ answers: VAGUE })), tokp("tok-vague"));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.step, 2);
    assert.equal(body.followUpQuestions.length, 3, "capped at 3");
    assert.ok(body.followUpQuestions.every((q: any) => q.required === true && /^fu-\d$/.test(q.id)));

    let saved = await getProfilerProfile(p.id);
    assert.equal(saved!.status, "AWAITING_STUDENT", "link stays open for Step 2");
    assert.equal(saved!.answers.length, 2, "Round 1 saved before Round 2");
    assert.equal(saved!.answers[0].answer, "I like AI.");
    let ap = readAutopilot(saved!);
    assert.equal(ap.autopilotState, "awaiting_followup");
    assert.equal(ap.followUpRound, 1);
    assert.equal(autopilotStateFor(saved!), "awaiting_followup");

    // reopening the link resumes at Step 2 — Round 1 never wiped
    const dto = (await (await publicIntake(req("/api/public/intake/tok-vague"), tokp("tok-vague"))).json()).intake;
    assert.equal(dto.step, 2);
    assert.equal(dto.questions.length, 0);
    assert.equal(dto.followUpQuestions.length, 3);
    assert.ok(!JSON.stringify(dto).includes("targetsGapTitle"), "internal gap mapping never leaves the server");

    // counselor list pill
    const list = await listProfilerProfiles();
    assert.equal(list.find(x => x.id === p.id)!.autopilotState, "awaiting_followup");

    // a counselor save mid-loop must not wipe server-owned autopilot
    const patch = await patchProfile(req(`/api/profiler/profiles/${p.id}`, authed(jsonBody({ profile: { name: "Arjun M.", autopilot: { autopilotState: "ready_for_sop" } } }, "PATCH"))), idp(p.id));
    assert.equal(patch.status, 200);
    assert.equal(readAutopilot((await getProfilerProfile(p.id))!).autopilotState, "awaiting_followup");

    // Round 2: answer fu-1 + fu-3, skip fu-2 — zero AI calls
    calls = [];
    const r2 = await submitIntake(req("/api/public/intake/tok-vague", jsonBody({ answers: [
      { questionId: "fu-1", answer: "Debugging a payments outage at Paytm in 2021." },
      { questionId: "fu-2", answer: "", skipped: true },
      { questionId: "fu-3", answer: "I cared for my father after surgery and completed Andrew Ng's ML course." },
      { questionId: "q1", answer: "tampering with round 1" },
    ] })), tokp("tok-vague"));
    assert.equal(r2.status, 200);
    assert.equal((await r2.json()).step, "done");
    assert.equal(calls.length, 0, "Round 2 never calls the AI");

    saved = await getProfilerProfile(p.id);
    assert.equal(saved!.status, "SUBMITTED");
    assert.equal(saved!.answers.length, 4, "2 Round 1 + 2 answered follow-ups (skip not stored)");
    assert.equal(saved!.answers[0].answer, "I like AI.", "Round 1 untouched by Round 2 payload");
    assert.deepEqual(saved!.answers.filter((a: any) => a.round === 2).map((a: any) => a.questionId), ["fu-1", "fu-3"]);
    ap = readAutopilot(saved!);
    assert.equal(ap.autopilotState, "ready_for_sop");
    assert.deepEqual(ap.gapStatuses!.map(g => g.status), ["resolved_by_answer", "needs_document"]);

    // locked
    const again = await submitIntake(req("/api/public/intake/tok-vague", jsonBody({ answers: VAGUE })), tokp("tok-vague"));
    assert.equal(again.status, 409);
    assert.equal(calls.length, 0);

    // generateSop receives Round 1 AND Round 2 answers
    let seenUser = "";
    behaviour = (opts: any) => {
      seenUser = opts.input[1].content[0].text;
      return { status: "completed", output: [], output_text: "A calibrated SOP draft.", usage: { input_tokens: 1, output_tokens: 1 } };
    };
    const gen = await generateSopRoute(req(`/api/profiler/profiles/${p.id}/generate-sop`, authed(jsonBody({ includeStudentAnswers: true }))), idp(p.id));
    assert.equal(gen.status, 200);
    const sa = JSON.parse(seenUser).studentAnswers as string;
    assert.match(sa, /I like AI\./);
    assert.match(sa, /Debugging a payments outage/);
    assert.match(sa, /cared for my father/);
  });

  await check("skipped/blank follow-ups → unavailable_write_around", () => {
    const fus: any[] = [
      { id: "fu-1", prompt: "a", hint: null, category: "Gap", targetsGapTitle: "Gap A", required: true },
      { id: "fu-2", prompt: "b", hint: null, category: "Gap", targetsGapTitle: "Gap B", required: true },
    ];
    const out = applyRound2ToGapStatuses(
      [{ title: "Gap A", status: "needs_followup", note: null }, { title: "Gap B", status: "needs_followup", note: null }, { title: "Gap C", status: "needs_document", note: null }],
      fus, new Set(["fu-1"]),
    );
    assert.deepEqual(out.map(g => g.status), ["resolved_by_answer", "unavailable_write_around", "needs_document"]);
  });

  await check("fail-open: AI gate throws → Round 1 completes as ready_for_sop, never re-evaluated", async () => {
    calls = [];
    behaviour = () => { throw new Error("Request timed out."); };
    const p = await openProfile("tok-failopen");
    const res = await submitIntake(req("/api/public/intake/tok-failopen", jsonBody({ answers: VAGUE })), tokp("tok-failopen"));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).step, "done");
    const saved = await getProfilerProfile(p.id);
    assert.equal(saved!.status, "SUBMITTED");
    assert.equal(saved!.answers.length, 2);
    const ap = readAutopilot(saved!);
    assert.equal(ap.autopilotState, "ready_for_sop");
    assert.equal(ap.evaluation, "failed_open");
    assert.ok(ap.evaluatedAt);

    // counselor reopens → student resubmits → no second AI call (one gate per link)
    await updateProfilerIntake(p.id, { status: "AWAITING_STUDENT" });
    assert.equal(autopilotStateFor((await getProfilerProfile(p.id))!), "waiting_student");
    calls = [];
    const again = await submitIntake(req("/api/public/intake/tok-failopen", jsonBody({ answers: CONCRETE })), tokp("tok-failopen"));
    assert.equal(again.status, 200);
    assert.equal(calls.length, 0, "already evaluated — zero additional OpenAI calls");
    assert.equal(readAutopilot((await getProfilerProfile(p.id))!).evaluation, "skipped_already_evaluated");
  });

  await check("fail-open: malformed / refused gate output also completes cleanly", async () => {
    for (const [i, reply] of [
      { status: "completed", output: [], output_text: "not json", usage: {} },
      { status: "completed", output: [{ type: "refusal" }], output_text: "", usage: {} },
    ].entries()) {
      behaviour = () => reply;
      const tok = `tok-bad-${i}`;
      const p = await openProfile(tok);
      const res = await submitIntake(req(`/api/public/intake/${tok}`, jsonBody({ answers: VAGUE })), tokp(tok));
      assert.equal(res.status, 200);
      assert.equal((await getProfilerProfile(p.id))!.status, "SUBMITTED");
    }
  });

  await check("required validation still runs before any AI call (400, zero calls)", async () => {
    calls = [];
    await openProfile("tok-missing");
    const res = await submitIntake(req("/api/public/intake/tok-missing", jsonBody({ answers: [{ questionId: "q1", answer: "x" }] })), tokp("tok-missing"));
    assert.equal(res.status, 400);
    assert.equal(calls.length, 0);
  });

  await check("evaluate: gate cannot invent statuses — unknown gaps dropped, needs_followup without a question downgraded", async () => {
    behaviour = () => gateReply({
      needsFollowUp: true,
      followUpQuestions: [{ prompt: "Tell us about the gap", hint: null, category: "Gap", targetsGapTitle: "employment gap 2022–2023" }],
      gapStatuses: [
        { title: "Missing final transcript", status: "needs_followup", note: null },
        { title: "Invented gap", status: "resolved_by_answer", note: null },
      ],
    });
    const d = await evaluateStudentAnswersForFollowUp({
      client: getOpenAIClient() as any, profile: {}, brief: { gapsAndRisks: GAPS },
      questions: [{ id: "q1", prompt: "Why?" }], answers: [{ questionId: "q1", answer: "x" }],
      targetProgram: null, targetUniversity: null,
    });
    assert.deepEqual(d.gapStatuses.map(g => [g.title, g.status]), [
      ["Employment gap 2022–2023", "needs_followup"],
      ["Missing final transcript", "counselor_check"],
    ]);
  });

  await check("legacy rows without autopilot derive state from status", () => {
    assert.equal(autopilotStateFor({ status: "DRAFT", profile: {} }), "draft");
    assert.equal(autopilotStateFor({ status: "AWAITING_STUDENT", profile: null }), "waiting_student");
    assert.equal(autopilotStateFor({ status: "SUBMITTED", profile: {} }), "ready_for_sop");
    assert.equal(autopilotStateFor({ status: "SOP_READY", profile: {} }), "sop_ready");
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
