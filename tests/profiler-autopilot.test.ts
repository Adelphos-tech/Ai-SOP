// ============================================================
// Smart Profiler — Autopilot student loop (Round 1 → AI gate →
// Round 2 → ready_for_sop). Mocked DB + OpenAI, zero network.
// Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" npx tsx tests/profiler-autopilot.test.ts
// ============================================================
import assert from "node:assert/strict";
import { createHash } from "crypto";
import { NextRequest } from "next/server";

import { GET as publicIntake, POST as submitIntake } from "../src/app/api/public/intake/[token]/route";
import { POST as studentUpload } from "../src/app/api/public/intake/[token]/upload/route";
import { POST as analyze } from "../src/app/api/profiler/analyze/route";
import { sanitizeRequestedDocuments, STAGE_B_SCHEMA } from "../src/lib/profiler/document-analysis";
import { waitForStudentMerges } from "../src/lib/profiler/student-upload";
import { mergeGapStatuses } from "../src/lib/profiler/autopilot-state";
import { PATCH as patchProfile } from "../src/app/api/profiler/profiles/[id]/route";
import { POST as generateSopRoute } from "../src/app/api/profiler/profiles/[id]/generate-sop/route";
import { createProfilerProfile, getProfilerProfile, updateProfilerIntake, updateProfilerProfile, listProfilerProfiles } from "../src/lib/profiler/profiler-store";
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

  // ================= Commit 3: student missing-document uploads =================
  const stageA = (english: any = null, docType = "EXPERIENCE_LETTER") => JSON.stringify({
    documentType: english ? "IELTS_OR_ENGLISH_TEST" : docType, summary: "Official document.",
    education: [], workExperience: english ? [] : [{ title: "Analyst", organization: "Paytm", startDate: "2021-07", endDate: "2023-08", description: "Fraud ML", source: "letter.pdf" }],
    projects: [], testScores: [], certifications: [], achievements: [], englishTest: english,
  });
  const mergeSyn = () => JSON.stringify({
    candidateProfile: { name: "Arjun Mehta", email: null, phone: null, education: [{ degree: "B.Tech" }], workExperience: [{ title: "Analyst", organization: "Paytm" }], projects: [], testScores: [], certifications: [], achievements: [], detectedTargetProgram: null },
    conflicts: [{ field: "Paytm end date", chosenValue: "2023-08", chosenSource: "letter.pdf", alternatives: [{ value: "2022-12", source: "resume.pdf" }], reason: "Official letter overrides the resume." }],
    profileBrief: { executiveSummary: "Verified.", strengths: [], gapsAndRisks: GAPS, recommendedSopAngle: { openingHook: "h", narrativeArc: "a", careerGoals: "g" } },
    suggestedQuestions: [], requestedDocuments: [],
  });
  let stageAReply = stageA();
  function installPipelineStub() {
    behaviour = (o: any) => {
      const name = o?.text?.format?.name ?? "";
      const text = name === "profiler_stage_a" ? stageAReply : name === "profiler_stage_b" ? mergeSyn() : "";
      return { status: "completed", output: [], output_text: text, usage: { input_tokens: 5, output_tokens: 5 } };
    };
  }
  const REQ_DOCS = [
    { id: "doc-1", label: "Official Experience Letter", reason: "Helps verify your exact work dates for the SOP", required: false, targetsGapTitle: "Employment gap 2022–2023", status: "pending" },
    { id: "doc-2", label: "Official English Test Scorecard", reason: "Confirms your English level", required: false, targetsGapTitle: null, status: "pending" },
    { id: "doc-3", label: "Official Final Transcript", reason: "Confirms your final grades", required: false, targetsGapTitle: "Missing final transcript", status: "pending" },
  ];
  async function uploadProfile(token: string, extra: any = {}) {
    const p = await openProfile(token);
    const rec = (await getProfilerProfile(p.id))!;
    await updateProfilerProfile(p.id, { profile: { ...rec.profile, ...extra.profile, autopilot: {
      requestedDocuments: REQ_DOCS,
      delivery: { whatsapp: { status: "sent", to: "+919876543210", provider: "meta", messageId: "wamid.X", sentAt: "2026-12-14T08:00:00.000Z", lastReminderAt: null, reminderCount: 0 } },
      followUpRound: 1, autopilotState: "awaiting_followup",
      followUpQuestions: [{ id: "fu-1", prompt: "Gap?", hint: null, category: "Gap", targetsGapTitle: "Employment gap 2022–2023", required: true }],
      gapStatuses: [{ title: "Employment gap 2022–2023", status: "needs_followup", note: null }, { title: "Missing final transcript", status: "needs_document", note: null }],
      evaluatedAt: "2026-12-14T08:05:00.000Z",
      ...extra.autopilot,
    } } });
    await updateProfilerIntake(p.id, { answers: [{ questionId: "q1", prompt: "What drew you?", answer: "I like AI." }] });
    return p;
  }
  const fileForm = (documentId: string, name: string, body: string | Buffer, type = "application/pdf") => {
    const form = new FormData();
    form.append("documentId", documentId);
    form.append("file", new File([body], name, { type }));
    return { method: "POST", body: form } as RequestInit;
  };

  await check("Stage B schema + sanitizer: requestedDocuments ≤4, never IDs or financial records", async () => {
    assert.ok((STAGE_B_SCHEMA.schema.required as readonly string[]).includes("requestedDocuments"));
    const out = sanitizeRequestedDocuments([
      { label: "Passport copy", reason: "identity", targetsGapTitle: null },
      { label: "Official Experience / Internship Letter", reason: "Verify dates", targetsGapTitle: "Employment gap" },
      { label: "Bank statement", reason: "funds", targetsGapTitle: null },
      { label: "Aadhaar card", reason: "id", targetsGapTitle: null },
      { label: "Original Class XII Marksheet", reason: "Verify Class XII", targetsGapTitle: null },
      { label: "official experience / internship letter", reason: "dup", targetsGapTitle: null },
      { label: "Salary slips", reason: "x", targetsGapTitle: null },
      { label: "Official Final Transcript / Consolidated Marksheet", reason: "CGPA", targetsGapTitle: null },
      { label: "Official English Test Scorecard", reason: "English", targetsGapTitle: null },
      { label: "Degree Certificate", reason: "fifth valid — capped", targetsGapTitle: null },
      { label: "PAN card", reason: "x", targetsGapTitle: null },
    ]);
    assert.equal(out.length, 4);
    assert.deepEqual(out.map(d => d.label), ["Official Experience / Internship Letter", "Original Class XII Marksheet", "Official Final Transcript / Consolidated Marksheet", "Official English Test Scorecard"]);
    assert.ok(out.every(d => d.required === false && d.status === "pending" && /^doc-\d$/.test(d.id)));
    assert.equal(out[0].targetsGapTitle, "Employment gap");

    // analyze persists the sanitised list under autopilot
    behaviour = (o: any) => {
      const name = o?.text?.format?.name ?? "";
      if (name === "profiler_stage_a") return { status: "completed", output: [], output_text: stageA(null, "RESUME"), usage: {} };
      return { status: "completed", output: [], output_text: JSON.stringify({
        ...JSON.parse(mergeSyn()),
        suggestedQuestions: [{ prompt: "Why this program?", helperText: null, category: "Program Fit", required: true }],
        requestedDocuments: [
          { label: "Passport", reason: "identity", targetsGapTitle: null },
          { label: "Official Experience Letter", reason: "Verify work dates", targetsGapTitle: "Employment gap 2022–2023" },
          { label: "Bank statement", reason: "funds", targetsGapTitle: null },
        ],
      }), usage: {} };
    };
    const form = new FormData();
    form.append("files", new File(["resume text"], "resume.txt", { type: "text/plain" }));
    const res = await analyze(req("/api/profiler/analyze", authed({ method: "POST", body: form })));
    assert.equal(res.status, 201);
    const { profile } = await res.json();
    assert.deepEqual(profile.profile.autopilot.requestedDocuments.map((d: any) => d.label), ["Official Experience Letter"]);
  });

  await check("student upload rejects bad type (400), >10 MB (413), mismatched content (400), unknown slot (400), locked (409), >5 files (409)", async () => {
    installPipelineStub(); calls = [];
    await uploadProfile("tok-up-bad");
    const t = "tok-up-bad";
    const exe = await studentUpload(req(`/api/public/intake/${t}/upload`, fileForm("doc-1", "virus.exe", "MZ...", "application/octet-stream")), tokp(t));
    assert.equal(exe.status, 400);
    assert.match((await exe.json()).error, /PDF, JPG, PNG or Word/);
    const big = await studentUpload(req(`/api/public/intake/${t}/upload`, fileForm("doc-1", "big.pdf", Buffer.alloc(10 * 1024 * 1024 + 1, 0x25))), tokp(t));
    assert.equal(big.status, 413);
    const fake = await studentUpload(req(`/api/public/intake/${t}/upload`, fileForm("doc-1", "letter.pdf", "just text, not a pdf")), tokp(t));
    assert.equal(fake.status, 400);
    assert.match((await fake.json()).error, /don't match its type/);
    const unknown = await studentUpload(req(`/api/public/intake/${t}/upload`, fileForm("doc-9", "letter.pdf", "%PDF-1.4 x")), tokp(t));
    assert.equal(unknown.status, 400);

    const capped = await uploadProfile("tok-up-cap");
    const rec = (await getProfilerProfile(capped.id))!;
    await updateProfilerProfile(capped.id, { profile: { ...rec.profile, fileResults: Array.from({ length: 5 }, (_, i) => ({ fileName: `s${i}.pdf`, status: "ok", uploadedBy: "student" })) } });
    const over = await studentUpload(req("/api/public/intake/tok-up-cap/upload", fileForm("doc-1", "letter.pdf", "%PDF-1.4 x")), tokp("tok-up-cap"));
    assert.equal(over.status, 409);
    assert.match((await over.json()).error, /already uploaded 5 files/);

    const locked = await uploadProfile("tok-up-locked");
    await updateProfilerIntake(locked.id, { status: "SUBMITTED" });
    const lk = await studentUpload(req("/api/public/intake/tok-up-locked/upload", fileForm("doc-1", "letter.pdf", "%PDF-1.4 x")), tokp("tok-up-locked"));
    assert.equal(lk.status, 409);
    assert.equal(calls.length, 0, "no AI call for any rejected upload");
  });

  await check("valid upload: 202 → background Stage A + merge → verified_by_upload, tagged file, answers/follow-ups/delivery preserved", async () => {
    installPipelineStub(); stageAReply = stageA(); calls = [];
    const p = await uploadProfile("tok-up-ok");
    const before = (await getProfilerProfile(p.id))!;
    const res = await studentUpload(req("/api/public/intake/tok-up-ok/upload", fileForm("doc-1", "experience-letter.pdf", "%PDF-1.4 official letter")), tokp("tok-up-ok"));
    assert.equal(res.status, 202);
    const body = await res.json();
    assert.equal(body.document.status, "processing");
    assert.equal(body.uploadsRemaining, 4);
    assert.equal(readAutopilot((await getProfilerProfile(p.id))!).requestedDocuments!.find(d => d.id === "doc-1")!.status, "processing");

    await waitForStudentMerges(p.id);
    const saved = (await getProfilerProfile(p.id))!;
    const ap = readAutopilot(saved);
    assert.deepEqual(calls.map(c => c.opts.text.format.name), ["profiler_stage_a", "profiler_stage_b"], "reuses the Stage A + Stage B merge pipeline");
    assert.equal(ap.requestedDocuments!.find(d => d.id === "doc-1")!.status, "uploaded");
    assert.equal(ap.gapStatuses!.find(g => g.title === "Employment gap 2022–2023")!.status, "verified_by_upload");
    assert.equal(ap.gapStatuses!.find(g => g.title === "Missing final transcript")!.status, "needs_document", "other gaps untouched");
    const fr = saved.profile.fileResults.find((f: any) => f.fileName === "experience-letter.pdf");
    assert.equal(fr.uploadedBy, "student");
    assert.equal(fr.requestedDocumentId, "doc-1");
    assert.ok(saved.profile.conflicts.some((c: any) => c.chosenSource === "letter.pdf"), "official letter recorded in conflicts[]");
    assert.deepEqual(saved.answers, before.answers, "student answers untouched");
    assert.equal(saved.status, "AWAITING_STUDENT");
    assert.equal(ap.followUpRound, 1);
    assert.equal(ap.autopilotState, "awaiting_followup");
    assert.deepEqual(ap.followUpQuestions, readAutopilot(before).followUpQuestions);
    assert.deepEqual(ap.delivery, readAutopilot(before).delivery, "delivery metadata preserved");
    // public DTO reflects it; uploads remaining decremented
    const dto = (await (await publicIntake(req("/api/public/intake/tok-up-ok"), tokp("tok-up-ok"))).json()).intake;
    assert.equal(dto.requestedDocuments.find((d: any) => d.id === "doc-1").status, "uploaded");
    assert.equal(dto.uploadsRemaining, 4);
    assert.ok(!JSON.stringify(dto).includes("targetsGapTitle"));
  });

  await check("official scorecard upload recalculates universal English calibration", async () => {
    installPipelineStub(); stageAReply = stageA({ test: "TOEFL", listening: 4, reading: 4, writing: 4, speaking: 4, overall: 4, production: null, cefr: null, scale: "1-6" });
    const p = await uploadProfile("tok-up-eng");
    assert.equal((await getProfilerProfile(p.id))!.englishCalibration.tier, "BAND_7_0_7_5");
    const res = await studentUpload(req("/api/public/intake/tok-up-eng/upload", fileForm("doc-2", "toefl.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "image/png")), tokp("tok-up-eng"));
    assert.equal(res.status, 202);
    await waitForStudentMerges(p.id);
    const saved = (await getProfilerProfile(p.id))!;
    assert.equal(saved.englishCalibration.tier, "BAND_5_5_6_0");
    assert.match(saved.englishCalibration.sourceSummary, /TOEFL iBT 4\/6/);
    assert.equal(readAutopilot(saved).requestedDocuments!.find(d => d.id === "doc-2")!.status, "uploaded");
  });

  await check("unreadable upload marks the slot failed (student can retry); count not consumed", async () => {
    behaviour = () => ({ status: "completed", output: [], output_text: "", usage: {} });
    const p = await uploadProfile("tok-up-fail");
    const res = await studentUpload(req("/api/public/intake/tok-up-fail/upload", fileForm("doc-3", "blurry.pdf", "%PDF-1.4 ???")), tokp("tok-up-fail"));
    assert.equal(res.status, 202);
    await waitForStudentMerges(p.id);
    const saved = (await getProfilerProfile(p.id))!;
    const d = readAutopilot(saved).requestedDocuments!.find(x => x.id === "doc-3")!;
    assert.equal(d.status, "failed");
    const dto = (await (await publicIntake(req("/api/public/intake/tok-up-fail"), tokp("tok-up-fail"))).json()).intake;
    assert.equal(dto.requestedDocuments.find((x: any) => x.id === "doc-3").status, "pending", "student sees a retryable slot");
    assert.equal(dto.uploadsRemaining, 5);
  });

  await check("\"I don't have this right now\" → unavailable + note, gap unavailable_write_around, SOP writes around it", async () => {
    calls = [];
    const p = await uploadProfile("tok-up-na");
    const res = await studentUpload(req("/api/public/intake/tok-up-na/upload", jsonBody({ documentId: "doc-3", unavailable: true, note: "Waiting on university" })), tokp("tok-up-na"));
    assert.equal(res.status, 200);
    assert.equal(calls.length, 0, "no AI call");
    let ap = readAutopilot((await getProfilerProfile(p.id))!);
    const d = ap.requestedDocuments!.find(x => x.id === "doc-3")!;
    assert.equal(d.status, "unavailable");
    assert.equal(d.note, "Waiting on university");
    assert.equal(ap.gapStatuses!.find(g => g.title === "Missing final transcript")!.status, "unavailable_write_around");

    // student can still finish: Round 2 submit works and the status survives
    const r2 = await submitIntake(req("/api/public/intake/tok-up-na", jsonBody({ answers: [{ questionId: "fu-1", answer: "Caring for family." }] })), tokp("tok-up-na"));
    assert.equal(r2.status, 200);
    ap = readAutopilot((await getProfilerProfile(p.id))!);
    assert.equal(ap.gapStatuses!.find(g => g.title === "Missing final transcript")!.status, "unavailable_write_around");
    assert.equal(ap.requestedDocuments!.find(x => x.id === "doc-3")!.status, "unavailable");

    // generateSop gets unavailableDetails + the write-around rule
    let seenSys = "", seenUser = "";
    behaviour = (o: any) => { seenSys = o.input[0].content[0].text; seenUser = o.input[1].content[0].text; return { status: "completed", output: [], output_text: "Draft.", usage: {} }; };
    const gen = await generateSopRoute(req(`/api/profiler/profiles/${p.id}/generate-sop`, authed(jsonBody({ includeStudentAnswers: true }))), idp(p.id));
    assert.equal(gen.status, 200);
    const payload = JSON.parse(seenUser);
    assert.ok(payload.unavailableDetails.includes("Missing final transcript"));
    assert.ok(payload.unavailableDetails.some((x: string) => /Official Final Transcript \(not available — Waiting on university\)/.test(x)));
    assert.match(seenSys, /write smoothly around them; never invent/);

    // locked after submit
    const lk = await studentUpload(req("/api/public/intake/tok-up-na/upload", jsonBody({ documentId: "doc-1", unavailable: true })), tokp("tok-up-na"));
    assert.equal(lk.status, 409);
  });

  await check("AI re-evaluation never downgrades student-set gap statuses", () => {
    const merged = mergeGapStatuses(
      [{ title: "Gap A", status: "verified_by_upload", note: null }, { title: "Gap B", status: "unavailable_write_around", note: null }, { title: "Gap C", status: "unavailable_write_around", note: null }],
      [{ title: "Gap A", status: "needs_followup", note: null }, { title: "Gap B", status: "needs_document", note: null }, { title: "Gap C", status: "resolved_by_answer", note: null }],
    );
    assert.deepEqual(merged.map(g => g.status), ["verified_by_upload", "unavailable_write_around", "resolved_by_answer"]);
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
