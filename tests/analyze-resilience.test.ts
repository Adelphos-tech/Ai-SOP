// ============================================================
// Analyze resilience — counselor uploads persist a shell BEFORE
// the run starts, transient OpenAI timeouts retry once, failures
// park the row in analysis_failed with a retryable in-memory
// batch, and stale "analyzing_uploads" rows left behind by a
// restart demote to analysis_failed on read.
// Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" npx tsx tests/analyze-resilience.test.ts
// ============================================================
import assert from "node:assert/strict";
import { createHash } from "crypto";
import { NextRequest } from "next/server";

import { POST as analyze } from "../src/app/api/profiler/analyze/route";
import { POST as retryAnalysis } from "../src/app/api/profiler/profiles/[id]/retry-analysis/route";
import { DELETE as profilerDelete } from "../src/app/api/profiler/profiles/[id]/route";
import { GET as listProfiles } from "../src/app/api/profiler/profiles/route";
import { createProfilerProfile, getProfilerProfile, listProfilerProfiles } from "../src/lib/profiler/profiler-store";
import { getOpenAIClient } from "../src/lib/ai/openai-client";
import { autopilotStateFor, readAutopilot } from "../src/lib/profiler/autopilot-state";
import { waitForInitialAnalysis } from "../src/lib/profiler/initial-analysis";
import { computeEnglishCalibration } from "../src/lib/profiler/ielts-calibration";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.stack ?? e}`); }
}

const now = Date.now();
const COUNSELOR = { id: "c-1", email: "kai@dvivid.test", name: "Kai Counselor", role: "CONSULTANT", organization_id: null, is_active: 1 };
const TOKEN = "7".repeat(64);
const tokenHash = (t: string) => createHash("sha256").update(t).digest("hex");
function seedDb() {
  globalThis.__MOCK_DB = {
    consultants: { [COUNSELOR.id]: { ...COUNSELOR, password_hash: "x", created_at: new Date(), updated_at: new Date() } },
    sessionRows: {
      [tokenHash(TOKEN)]: {
        session_id: "sess-r", expires_at: new Date(now + 3600_000),
        consultant_id: COUNSELOR.id, email: COUNSELOR.email, name: COUNSELOR.name,
        role: COUNSELOR.role, organization_id: null, is_active: 1,
      },
    },
    profilerProfiles: {},
  } as any;
}
const req = (path: string, init: RequestInit = {}) => new NextRequest(`http://localhost${path}`, init);
const authed = (init: RequestInit = {}) => ({ ...init, headers: { ...(init.headers || {}), cookie: `dvivid_session=${TOKEN}` } });
const idp = (id: string) => ({ params: Promise.resolve({ id }) });

const EXTRACTION = JSON.stringify({
  documentType: "TRANSCRIPT", summary: "s", education: [{ degree: "B.Com", institution: "Mumbai U" }],
  workExperience: [], projects: [], testScores: [], certifications: [], achievements: [], englishTest: null,
});
const synthesis = (name = "Rhea Kapoor") => JSON.stringify({
  candidateProfile: { name, email: null, phone: null, education: [], workExperience: [], projects: [], testScores: [], certifications: [], achievements: [] },
  conflicts: [],
  profileBrief: { executiveSummary: "s", strengths: [], gapsAndRisks: [], recommendedSopAngle: { openingHook: "h", narrativeArc: "a", careerGoals: "g" } },
  suggestedQuestions: [{ prompt: "Why this field?", helperText: null, category: "Motivation", required: true }],
});
const ok = (text: string) => ({ status: "completed", output: [], output_text: text, usage: { input_tokens: 5, output_tokens: 5 } });
const timeoutErr = () => Object.assign(new Error("Request timed out"), { name: "APIConnectionTimeoutError" });

const uploadForm = (names: [string, string][] = [["transcript text", "transcript.txt"]]) => {
  const form = new FormData();
  for (const [body, name] of names) form.append("files", new File([body], name, { type: "text/plain" }));
  return form;
};

async function main() {
  process.env.OPENAI_API_KEY = "test-key";
  seedDb();
  const client: any = getOpenAIClient();

  /* ---------- shell persisted BEFORE analysis ---------- */
  let firstId = "";
  await check("analyze persists the shell up-front and fills it on success", async () => {
    let call = 0;
    client.responses = { create: async () => ok(++call === 1 ? EXTRACTION : synthesis()) };
    const res = await analyze(req("/api/profiler/analyze", authed({ method: "POST", body: uploadForm() })));
    assert.equal(res.status, 201);
    const { profile } = await res.json();
    firstId = profile.id;
    assert.equal(profile.candidateName, "Rhea Kapoor");
    assert.equal(profile.status, "DRAFT");
    assert.equal(autopilotStateFor(profile), "draft");
    assert.equal(profile.profile.fileResults.length, 1);
    assert.equal(profile.profile.fileResults[0].status, "ok");
    assert.equal(readAutopilot(profile).initialUpload?.source, "counselor");
  });

  await check("shell-visible stages: DRAFT + analyzing_uploads → analyzing pill state", async () => {
    const rec = await createProfilerProfile({
      createdByConsultantId: COUNSELOR.id, candidateName: "Shell",
      profile: { autopilot: { autopilotState: "analyzing_uploads" } },
      brief: {}, englishCalibration: computeEnglishCalibration({ subScores: null }), questions: [],
    });
    assert.equal(autopilotStateFor(rec), "analyzing_uploads");
    const list = await listProfilerProfiles();
    assert.equal(list.find(i => i.id === rec.id)?.autopilotState, "analyzing_uploads");
  });

  /* ---------- transient retry ---------- */
  await check("a transient Stage-B timeout retries once and still succeeds", async () => {
    let call = 0;
    client.responses = { create: async () => {
      call++;
      if (call === 2) throw timeoutErr();          // Stage B attempt 1 dies
      return ok(call === 1 ? EXTRACTION : synthesis("Retried Name"));
    } };
    const res = await analyze(req("/api/profiler/analyze", authed({ method: "POST", body: uploadForm() })));
    assert.equal(res.status, 201);
    const { profile } = await res.json();
    assert.equal(profile.candidateName, "Retried Name");
    assert.equal(call, 3, "Stage A once + Stage B twice");
  });

  await check("a non-transient error is NOT retried", async () => {
    let call = 0;
    client.responses = { create: async () => {
      call++;
      if (call === 2) throw Object.assign(new Error("Invalid request"), { status: 400 });
      return ok(call === 1 ? EXTRACTION : synthesis());
    } };
    const res = await analyze(req("/api/profiler/analyze", authed({ method: "POST", body: uploadForm() })));
    assert.equal(res.status, 500); // thrown error → ANALYZE_ERROR
    assert.equal(call, 2);
  });

  /* ---------- failure leaves a retryable row ---------- */
  await check("persistent failure → analysis_failed shell + files stay retryable", async () => {
    let call = 0;
    client.responses = { create: async () => {
      call++;
      if (call === 1) return ok(EXTRACTION);
      throw timeoutErr(); // Stage B keeps timing out
    } };
    const res = await analyze(req("/api/profiler/analyze", authed({ method: "POST", body: uploadForm() })));
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.ok(body.profileId, "error response carries the shell id");
    const rec = await getProfilerProfile(body.profileId);
    assert.ok(rec, "shell row survives the failed run");
    assert.equal(autopilotStateFor(rec!), "analysis_failed");
    const ap = readAutopilot(rec!);
    assert.equal(ap.initialUpload?.source, "counselor");
    assert.equal(ap.initialUpload?.status, "failed");
    assert.match(ap.initialUpload?.error ?? "", /time|wrong/i);
    // Stage A progress persisted even though Stage B died
    assert.equal(rec!.profile.fileResults.length, 1);
    assert.equal(rec!.profile.fileResults[0].status, "ok");
  });

  await check("retry-analysis on counselor-source batch → 202 → resumes at Stage B, profile fills + back to draft", async () => {
    // reuse the failed profile from the previous test — its Stage A
    // fileResults were persisted, so retry must NOT re-run extraction.
    const rows = await listProfilerProfiles();
    const failed = rows.find(r => r.candidateName === "Analyzing documents…");
    assert.ok(failed);
    let call = 0;
    client.responses = { create: async () => { call++; return ok(synthesis("Recovered Candidate")); } };
    const res = await retryAnalysis(req(`/api/profiler/profiles/${failed.id}/retry-analysis`, authed({ method: "POST" })), idp(failed.id));
    assert.equal(res.status, 202);
    await waitForInitialAnalysis(failed.id);
    const rec = (await getProfilerProfile(failed.id))!;
    assert.equal(call, 1, "Stage B only — persisted Stage A results skipped re-extraction");
    assert.equal(rec.candidateName, "Recovered Candidate");
    assert.equal(autopilotStateFor(rec), "draft");
    assert.equal(readAutopilot(rec).initialUpload?.status, "analyzed");
    assert.ok(rec.questions.length >= 1);
  });

  await check("retry-analysis → 409 FILES_EXPIRED when no batch is stashed", async () => {
    const orphan = await createProfilerProfile({
      createdByConsultantId: COUNSELOR.id, candidateName: "No Batch",
      profile: { autopilot: { autopilotState: "analysis_failed", initialUpload: { status: "failed", source: "counselor", error: "x" } } },
      brief: {}, englishCalibration: computeEnglishCalibration({ subScores: null }), questions: [],
    });
    const res = await retryAnalysis(req(`/api/profiler/profiles/${orphan.id}/retry-analysis`, authed({ method: "POST" })), idp(orphan.id));
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "FILES_EXPIRED");
  });

  /* ---------- stale analyzing demotion (restart recovery) ---------- */
  await check("stale analyzing_uploads with no live job → demoted to analysis_failed on read", async () => {
    const stale = await createProfilerProfile({
      createdByConsultantId: COUNSELOR.id, candidateName: "Stale Run",
      profile: { autopilot: { autopilotState: "analyzing_uploads", initialUpload: { status: "analyzing", source: "counselor" } } },
      brief: {}, englishCalibration: computeEnglishCalibration({ subScores: null }), questions: [],
    });
    // backdate so it looks like a pre-restart leftover
    (globalThis.__MOCK_DB as any).profilerProfiles[stale.id].updated_at = new Date(now - 600_000);
    const rec = (await getProfilerProfile(stale.id))!;
    assert.equal(autopilotStateFor(rec), "analysis_failed");
    assert.match(readAutopilot(rec).initialUpload?.error ?? "", /restarted/i);
    // persisted, not just in-memory
    assert.equal(autopilotStateFor((await getProfilerProfile(stale.id))!), "analysis_failed");
  });

  await check("fresh analyzing_uploads rows are NOT demoted (live or just-queued run)", async () => {
    const fresh = await createProfilerProfile({
      createdByConsultantId: COUNSELOR.id, candidateName: "Live Run",
      profile: { autopilot: { autopilotState: "analyzing_uploads", initialUpload: { status: "analyzing" } } },
      brief: {}, englishCalibration: computeEnglishCalibration({ subScores: null }), questions: [],
    });
    const rec = (await getProfilerProfile(fresh.id))!;
    assert.equal(autopilotStateFor(rec), "analyzing_uploads"); // updated_at < 90s → left alone
  });

  await check("a queued job blocks demotion AND delete (in-flight guard)", async () => {
    const shell = await createProfilerProfile({
      createdByConsultantId: COUNSELOR.id, candidateName: "In Flight",
      profile: { autopilot: { autopilotState: "analyzing_uploads", initialUpload: { status: "analyzing", source: "counselor" } } },
      brief: {}, englishCalibration: computeEnglishCalibration({ subScores: null }), questions: [],
    });
    // hang the OpenAI call so the job stays in the queue
    let release!: (v: any) => void;
    const gate = new Promise((r) => { release = r; });
    client.responses = { create: () => gate as Promise<any> };
    const { startCounselorAnalysis } = await import("../src/lib/profiler/initial-analysis");
    const job = startCounselorAnalysis({
      profileId: shell.id,
      files: [{ name: "t.txt", mime: "text/plain", size: 5, buffer: Buffer.from("hello") }],
      targets: {}, client,
    });
    // backdate: even with an old updated_at the live queue must protect it
    (globalThis.__MOCK_DB as any).profilerProfiles[shell.id].updated_at = new Date(now - 600_000);
    const rec = (await getProfilerProfile(shell.id))!;
    assert.equal(autopilotStateFor(rec), "analyzing_uploads", "live job must not demote");
    const del = await profilerDelete(req(`/api/profiler/profiles/${shell.id}`, authed({ method: "DELETE" })), idp(shell.id));
    assert.equal(del.status, 409);
    // let the job finish (Stage A timeout error → analysis_failed)
    release(ok(EXTRACTION));
    await job.catch(() => {});
    await waitForInitialAnalysis(shell.id);
  });

  /* ---------- NDJSON stream carries profileId on failure ---------- */
  await check("streaming failure emits error event WITH the saved shell's profileId", async () => {
    let call = 0;
    client.responses = { create: async () => { call++; if (call === 1) return ok(EXTRACTION); throw timeoutErr(); } };
    const res = await analyze(req("/api/profiler/analyze", authed({
      method: "POST", body: uploadForm(), headers: { Accept: "application/x-ndjson" },
    })));
    assert.equal(res.status, 200);
    const events = (await res.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const err = events.find((e: any) => e.type === "error");
    assert.ok(err, "error event emitted");
    assert.ok(err.profileId, "error event carries profileId so the client can offer a retry link");
    const rec = (await getProfilerProfile(err.profileId))!;
    assert.equal(autopilotStateFor(rec), "analysis_failed");
  });

  /* ---------- OpenAI quota 429s fast-fail (no retry burn) ---------- */
  await check("a 429 credit_balance_exhausted is NOT retried — fails fast", async () => {
    let call = 0;
    client.responses = { create: async () => {
      call++;
      if (call === 2) throw Object.assign(
        new Error("429 You have no credits remaining or exceeded your current quota"),
        { status: 429, code: "credit_balance_exhausted" });
      return ok(call === 1 ? EXTRACTION : synthesis());
    } };
    const res = await analyze(req("/api/profiler/analyze", authed({ method: "POST", body: uploadForm() })));
    assert.equal(res.status, 500);
    assert.equal(call, 2, "Stage A once + Stage B once — the quota 429 must not consume the retry");
  });

  await check("a 429 insufficient_quota (error.type) is NOT retried either", async () => {
    let call = 0;
    client.responses = { create: async () => {
      call++;
      if (call === 2) throw Object.assign(
        new Error("429 quota exceeded"),
        { status: 429, error: { type: "insufficient_quota" } });
      return ok(call === 1 ? EXTRACTION : synthesis());
    } };
    const res = await analyze(req("/api/profiler/analyze", authed({ method: "POST", body: uploadForm() })));
    assert.equal(res.status, 500);
    assert.equal(call, 2);
  });

  await check("an ordinary 429 rate limit still uses the one transient retry", async () => {
    let call = 0;
    client.responses = { create: async () => {
      call++;
      if (call === 2) throw Object.assign(new Error("429 rate limit reached"), { status: 429 });
      return ok(call === 1 ? EXTRACTION : synthesis("Rate Limit Survivor"));
    } };
    const res = await analyze(req("/api/profiler/analyze", authed({ method: "POST", body: uploadForm() })));
    assert.equal(res.status, 201);
    assert.equal(call, 3, "Stage A once + Stage B twice (transient retry)");
    const { profile } = await res.json();
    assert.equal(profile.candidateName, "Rate Limit Survivor");
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
