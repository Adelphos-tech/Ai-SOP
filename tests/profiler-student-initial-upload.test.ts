// ============================================================
// Smart Profiler — student-first initial document upload.
// Link 1 collects docs → background Stage A+B → Link 2
// questionnaire. OpenAI + DB mocked — zero live calls.
// Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" npx tsx tests/profiler-student-initial-upload.test.ts
// ============================================================
import assert from "node:assert/strict";
import { createHash } from "crypto";
import { NextRequest } from "next/server";

import { POST as createDraft } from "../src/app/api/profiler/profiles/create-draft/route";
import { POST as sendIntake } from "../src/app/api/profiler/profiles/[id]/send-intake/route";
import { POST as retryAnalysis } from "../src/app/api/profiler/profiles/[id]/retry-analysis/route";
import { GET as getIntake, POST as postIntake } from "../src/app/api/public/intake/[token]/route";
import { POST as initialUpload } from "../src/app/api/public/intake/[token]/initial-upload/route";
import { getProfilerProfile, updateProfilerProfile } from "../src/lib/profiler/profiler-store";
import { getOpenAIClient } from "../src/lib/ai/openai-client";
import { autopilotStateFor, readAutopilot } from "../src/lib/profiler/autopilot-state";
import { waitForInitialAnalysis } from "../src/lib/profiler/initial-analysis";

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
        session_id: "sess-iu", expires_at: new Date(now + 3600_000),
        consultant_id: COUNSELOR.id, email: COUNSELOR.email, name: COUNSELOR.name,
        role: COUNSELOR.role, organization_id: null, is_active: 1,
      },
    },
    profilerProfiles: {},
  } as any;
}
const req = (path: string, init: RequestInit = {}) => new NextRequest(`https://sop.adelphostech.com${path}`, init);
const authed = (init: RequestInit = {}) => ({ ...init, headers: { ...(init.headers || {}), cookie: `dvivid_session=${TOKEN}` } });
const idp = (id: string) => ({ params: Promise.resolve({ id }) });
const tokp = (token: string) => ({ params: Promise.resolve({ token }) });
const jsonBody = (b: any, method = "POST"): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
// unique IPs per call so the public rate limiter never trips inside one suite
let ipSeq = 0;
const pub = (init: RequestInit = {}) => ({ ...init, headers: { ...(init.headers || {}), "x-forwarded-for": `10.0.0.${++ipSeq}` } });

// ---------- fake OpenAI ----------
const STAGE_A_OK = JSON.stringify({
  documentType: "TRANSCRIPT", summary: "B.Com transcript", education: [{ degree: "B.Com", institution: "Mumbai U" }],
  workExperience: [], projects: [], testScores: [], certifications: [], achievements: [], englishTest: null,
});
const STAGE_B_OK = JSON.stringify({
  candidateProfile: { name: "Priya Sharma", phone: "+919999999999", email: "extracted@test.dev", education: [], workExperience: [], projects: [], testScores: [], certifications: [], achievements: [] },
  conflicts: [], profileBrief: { executiveSummary: "s", strengths: [], gapsAndRisks: [], recommendedSopAngle: { openingHook: "h", narrativeArc: "a", careerGoals: "g" } },
  suggestedQuestions: [
    { prompt: "Why this program?", helperText: null, category: "Program Fit", required: true },
    { prompt: "Long-term goals?", helperText: null, category: "Goals", required: true },
  ],
  requestedDocuments: [{ label: "Degree certificate", reason: "Verify completion." }],
});

const pdfFile = (name = "transcript.pdf") =>
  new File([Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(2048, 65)])], name, { type: "application/pdf" });
const formWith = (...files: File[]) => { const f = new FormData(); files.forEach(x => f.append("files", x, x.name)); return f; };

async function makeDraft(over: any = {}) {
  const res = await createDraft(req("/api/profiler/profiles/create-draft", authed(jsonBody({
    studentName: "Priya Sharma", phone: "9876543210",
    email: "priya@student.dev", targetUniversity: "TU Munich", targetProgram: "MS CS", ...over,
  }))));
  assert.equal(res.status, 201, await res.clone().text());
  const body = await res.json();
  const rec = (await getProfilerProfile(body.id))!;
  return { id: body.id as string, intakeUrl: body.intakeUrl as string, token: rec.intakeToken!, rec };
}

async function main() {
  seedDb();
  process.env.OPENAI_API_KEY = "test-key";
  const client: any = getOpenAIClient();

  /* ---------- create-draft ---------- */
  await check("create-draft without session → 401", async () => {
    const res = await createDraft(req("/api/profiler/profiles/create-draft", jsonBody({ studentName: "X", phone: "1" })));
    assert.equal(res.status, 401);
  });

  await check("create-draft → awaiting_initial_uploads + Link 1, phone normalized", async () => {
    const { rec, intakeUrl } = await makeDraft();
    assert.equal(rec.status, "AWAITING_STUDENT");
    assert.equal(autopilotStateFor(rec), "awaiting_initial_uploads");
    assert.ok(intakeUrl.includes(`/intake/${rec.intakeToken}`));
    assert.equal(rec.profile.phone, "+919876543210");
    assert.equal(rec.profile.email, "priya@student.dev");
    assert.equal(readAutopilot(rec).initialUpload?.status, "awaiting");
  });

  await check("create-draft invalid phone → 400", async () => {
    const res = await createDraft(req("/api/profiler/profiles/create-draft", authed(jsonBody({ studentName: "X", phone: "12" }))));
    assert.equal(res.status, 400);
  });

  await check("create-draft missing name → 400", async () => {
    const res = await createDraft(req("/api/profiler/profiles/create-draft", authed(jsonBody({ phone: "9876543210" }))));
    assert.equal(res.status, 400);
  });

  /* ---------- Link 1 public page DTO ---------- */
  const draft1 = await makeDraft();
  await check("public GET on Link 1 → stage initial_upload, no questions", async () => {
    const res = await getIntake(req(`/api/public/intake/${draft1.token}`), tokp(draft1.token));
    assert.equal(res.status, 200);
    const { intake } = await res.json();
    assert.equal(intake.status, "AWAITING_STUDENT");
    assert.equal(intake.stage, "initial_upload");
    assert.equal(intake.questions.length, 0);
  });

  await check("questionnaire POST on Link 1 → 409 NOT_READY", async () => {
    const res = await postIntake(req(`/api/public/intake/${draft1.token}`, pub(jsonBody({ answers: [] }))), tokp(draft1.token));
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "NOT_READY");
  });

  /* ---------- send-intake for Link 1 ---------- */
  await check("send-intake wa.me on Link 1 → upload-request template + logged", async () => {
    const res = await sendIntake(req(`/api/profiler/profiles/${draft1.id}/send-intake`, authed(jsonBody({
      mode: "initial", sendWhatsApp: true, phone: "9876500000", deliveryMode: "whatsapp_web",
    }))), idp(draft1.id));
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json();
    assert.ok(body.whatsappUrl.startsWith("https://wa.me/919876500000?text="), body.whatsappUrl);
    assert.match(body.whatsappMessage, /upload your academic documents/i);
    assert.ok(body.whatsappMessage.includes(draft1.token));
    const rec = (await getProfilerProfile(draft1.id))!;
    const wa = readAutopilot(rec).delivery?.whatsapp;
    assert.equal(wa?.status, "opened_whatsapp");
    assert.equal(wa?.to, "+919876500000");
    assert.equal(rec.profile.phone, "+919876500000", "edited To number persisted");
  });

  /* ---------- initial-upload validation ---------- */
  await check("initial-upload bad token → 404", async () => {
    const res = await initialUpload(req("/api/public/intake/nope/initial-upload", pub({ method: "POST", body: formWith(pdfFile()) })), tokp("nope"));
    assert.equal(res.status, 404);
  });
  await check("initial-upload zero files → 400", async () => {
    const res = await initialUpload(req(`/api/public/intake/${draft1.token}/initial-upload`, pub({ method: "POST", body: new FormData() })), tokp(draft1.token));
    assert.equal(res.status, 400);
  });
  await check("initial-upload 13 files → 400", async () => {
    const files = Array.from({ length: 13 }, (_, i) => pdfFile(`f${i}.pdf`));
    const res = await initialUpload(req(`/api/public/intake/${draft1.token}/initial-upload`, pub({ method: "POST", body: formWith(...files) })), tokp(draft1.token));
    assert.equal(res.status, 400);
  });
  await check("initial-upload wrong extension → 400", async () => {
    const res = await initialUpload(req(`/api/public/intake/${draft1.token}/initial-upload`, pub({ method: "POST", body: formWith(new File(["plain"], "notes.txt", { type: "text/plain" })) })), tokp(draft1.token));
    assert.equal(res.status, 400);
  });
  await check("initial-upload >10 MB → 413", async () => {
    const big = new File([Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(11 * 1024 * 1024, 66)])], "big.pdf", { type: "application/pdf" });
    const res = await initialUpload(req(`/api/public/intake/${draft1.token}/initial-upload`, pub({ method: "POST", body: formWith(big) })), tokp(draft1.token));
    assert.equal(res.status, 413);
  });
  await check("initial-upload magic mismatch → 400", async () => {
    const fake = new File([Buffer.from("definitely not a pdf")], "fake.pdf", { type: "application/pdf" });
    const res = await initialUpload(req(`/api/public/intake/${draft1.token}/initial-upload`, pub({ method: "POST", body: formWith(fake) })), tokp(draft1.token));
    assert.equal(res.status, 400);
  });

  /* ---------- happy path: 202 → background analysis → Link 2 ---------- */
  await check("initial-upload → 202, locks Link 1, background analysis flips to waiting_student + Link 2", async () => {
    let call = 0;
    client.responses = { create: async () => ({ status: "completed", output: [], output_text: ++call === 1 ? STAGE_A_OK : STAGE_B_OK, usage: {} }) };

    const link1Token = draft1.token;
    const res = await initialUpload(req(`/api/public/intake/${link1Token}/initial-upload`, pub({ method: "POST", body: formWith(pdfFile(), pdfFile("resume.pdf")) })), tokp(link1Token));
    assert.equal(res.status, 202, await res.clone().text());

    const mid = (await getProfilerProfile(draft1.id))!;
    assert.equal(autopilotStateFor(mid), "analyzing_uploads");
    assert.equal(readAutopilot(mid).initialUpload?.fileCount, 2);

    // Link 1 is locked — a second submit is rejected before burning AI spend.
    const again = await initialUpload(req(`/api/public/intake/${link1Token}/initial-upload`, pub({ method: "POST", body: formWith(pdfFile()) })), tokp(link1Token));
    assert.equal(again.status, 409);

    await waitForInitialAnalysis(draft1.id);
    const done = (await getProfilerProfile(draft1.id))!;
    assert.equal(autopilotStateFor(done), "waiting_student");
    assert.ok(done.intakeToken && done.intakeToken !== link1Token, "Link 2 rotated");
    assert.ok(done.questions.length >= 4, `questions topped up: ${done.questions.length}`);
    // Counselor-entered contact wins over extracted values.
    assert.equal(done.profile.phone, "+919876500000");
    assert.equal(done.profile.email, "priya@student.dev");
    assert.equal(done.targetUniversity, "TU Munich");
    // Delivery history + upload bookkeeping preserved.
    assert.equal(readAutopilot(done).delivery?.whatsapp?.status, "opened_whatsapp");
    assert.equal(readAutopilot(done).initialUpload?.status, "analyzed");
    assert.equal(readAutopilot(done).requestedDocuments?.[0]?.label, "Degree certificate");
    assert.equal(done.profile.fileResults.length, 2);
    assert.equal(done.profile.fileResults[0].uploadedBy, "student");
    assert.equal(done.brief?.executiveSummary, "s");

    // Link 2 serves the questionnaire; old Link 1 token is dead.
    const g2 = await getIntake(req(`/api/public/intake/${done.intakeToken}`), tokp(done.intakeToken!));
    const i2 = (await g2.json()).intake;
    assert.equal(i2.stage, null);
    assert.ok(i2.questions.length >= 4);
    const g1 = await getIntake(req(`/api/public/intake/${link1Token}`), tokp(link1Token));
    assert.equal(g1.status, 404);
  });

  /* ---------- send-intake guards mid-analysis ---------- */
  const draft2 = await makeDraft();
  await check("send-intake while analyzing → 409 ANALYZING", async () => {
    const rec = (await getProfilerProfile(draft2.id))!;
    const ap = readAutopilot(rec);
    await updateProfilerProfile(draft2.id, { profile: { ...rec.profile, autopilot: { ...ap, autopilotState: "analyzing_uploads", initialUpload: { status: "analyzing", fileCount: 1 } } } });
    const res = await sendIntake(req(`/api/profiler/profiles/${draft2.id}/send-intake`, authed(jsonBody({ sendWhatsApp: true, phone: "9876500000", deliveryMode: "whatsapp_web" }))), idp(draft2.id));
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "ANALYZING");
  });

  /* ---------- failure + retry ---------- */
  await check("analysis failure → analysis_failed, then counselor retry → waiting_student", async () => {
    const draft3 = await makeDraft();
    // Stage A ok; Stage B returns no text → synthesis null.
    let call = 0;
    client.responses = { create: async () => ({ status: "completed", output: [], output_text: ++call === 1 ? STAGE_A_OK : "", usage: {} }) };

    const res = await initialUpload(req(`/api/public/intake/${draft3.token}/initial-upload`, pub({ method: "POST", body: formWith(pdfFile()) })), tokp(draft3.token));
    assert.equal(res.status, 202);
    await waitForInitialAnalysis(draft3.id);
    const failed = (await getProfilerProfile(draft3.id))!;
    assert.equal(autopilotStateFor(failed), "analysis_failed");
    assert.ok(readAutopilot(failed).initialUpload?.error, "plain-English error stored");

    // retry without session → 401
    const unauth = await retryAnalysis(req(`/api/profiler/profiles/${draft3.id}/retry-analysis`, { method: "POST" }), idp(draft3.id));
    assert.equal(unauth.status, 401);

    // counselor retry with a healthy model → success
    let call2 = 0;
    client.responses = { create: async () => ({ status: "completed", output: [], output_text: ++call2 === 1 ? STAGE_A_OK : STAGE_B_OK, usage: {} }) };
    const retry = await retryAnalysis(req(`/api/profiler/profiles/${draft3.id}/retry-analysis`, authed({ method: "POST" })), idp(draft3.id));
    assert.equal(retry.status, 202, await retry.clone().text());
    await waitForInitialAnalysis(draft3.id);
    const done = (await getProfilerProfile(draft3.id))!;
    assert.equal(autopilotStateFor(done), "waiting_student");
    assert.ok(done.questions.length >= 4);
    assert.ok(done.intakeToken !== draft3.token, "fresh Link 2 after retry");
  });

  await check("retry on non-failed profile → 409", async () => {
    const res = await retryAnalysis(req(`/api/profiler/profiles/${draft1.id}/retry-analysis`, authed({ method: "POST" })), idp(draft1.id));
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "NOT_FAILED");
  });

  await check("retry when buffers gone → 409 FILES_EXPIRED", async () => {
    const orphan = await makeDraft();
    const rec = (await getProfilerProfile(orphan.id))!;
    const ap = readAutopilot(rec);
    await updateProfilerProfile(orphan.id, { profile: { ...rec.profile, autopilot: { ...ap, autopilotState: "analysis_failed", initialUpload: { status: "failed", error: "x" } } } });
    const res = await retryAnalysis(req(`/api/profiler/profiles/${orphan.id}/retry-analysis`, authed({ method: "POST" })), idp(orphan.id));
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "FILES_EXPIRED");
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
