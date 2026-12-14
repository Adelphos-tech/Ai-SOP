// ============================================================
// Smart Profiler Upgrades — merge follow-up documents + live desk
// auto-refresh. Mocked DB + OpenAI — zero live network calls.
// Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" npx tsx tests/profiler-upgrades.test.ts
// ============================================================
import assert from "node:assert/strict";
import { createHash } from "crypto";
import { NextRequest } from "next/server";

import { POST as mergeDocuments } from "../src/app/api/profiler/profiles/[id]/merge-documents/route";
import {
  createProfilerProfile, getProfilerProfile, updateProfilerIntake,
} from "../src/lib/profiler/profiler-store";
import { computeEnglishCalibration } from "../src/lib/profiler/ielts-calibration";
import { createVisibilityPoller } from "../src/lib/profiler/use-visibility-polling";
import { getOpenAIClient } from "../src/lib/ai/openai-client";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.message ?? e}`); }
}

// ---------- auth fixture ----------
const now = Date.now();
const COUNSELOR = { id: "c-1", email: "kai@dvivid.test", name: "Kai Counselor", role: "CONSULTANT", organization_id: null, is_active: 1 };
const TOKEN = "9".repeat(64);
const tokenHash = (t: string) => createHash("sha256").update(t).digest("hex");
function seedDb() {
  globalThis.__MOCK_DB = {
    consultants: { [COUNSELOR.id]: { ...COUNSELOR, password_hash: "x", created_at: new Date(), updated_at: new Date() } },
    sessionRows: {
      [tokenHash(TOKEN)]: {
        session_id: "sess-up", expires_at: new Date(now + 3600_000),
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

// ---------- OpenAI fixtures ----------
const stageAExtraction = (english: any = null) => JSON.stringify({
  documentType: english ? "IELTS_OR_ENGLISH_TEST" : "TRANSCRIPT",
  summary: english ? "Official IELTS Test Report Form." : "Official semester transcript.",
  education: english ? [] : [{ degree: "B.Tech", institution: "ABC University", field: "ECE", startYear: "2019", endYear: "2023", score: "8.2", scoreType: "CGPA", source: "transcript.pdf" }],
  workExperience: [], projects: [], testScores: [], certifications: [], achievements: [],
  englishTest: english,
});
const mergedSynthesis = (withIeltsFacts = false) => JSON.stringify({
  candidateProfile: {
    name: "Priya Sharma", email: null, phone: null,
    education: [{ degree: "B.Tech", institution: "ABC University", field: "ECE", startYear: "2019", endYear: "2023", score: "8.2", scoreType: "CGPA", source: "transcript.pdf" }],
    workExperience: [], projects: [],
    testScores: withIeltsFacts ? [{ test: "IELTS", score: "7.5", date: "2024", source: "ielts-trf.pdf" }] : [],
    certifications: [], achievements: [], detectedTargetProgram: null,
  },
  conflicts: [{
    field: "B.Tech CGPA", chosenValue: "8.2", chosenSource: "transcript.pdf",
    alternatives: [{ value: "8.9", source: "resume.txt" }],
    reason: "Official transcript overrides the resume claim.",
  }],
  profileBrief: {
    executiveSummary: "Verified academic record.",
    strengths: [{ title: "Verified CGPA", detail: "8.2 confirmed by transcript" }],
    gapsAndRisks: [], // the earlier gap is now resolved
    recommendedSopAngle: { openingHook: "h", narrativeArc: "a", careerGoals: "g" },
  },
  suggestedQuestions: [
    { prompt: "Why this program?", helperText: null, category: "Program Fit", required: false }, // duplicate — must be filtered
    { prompt: "Your official report shows a recent IELTS — how did you prepare?", helperText: null, category: "Test Prep", required: false },
  ],
});

function stubOpenAI(opts: { stageA?: any; stageB?: any; onCall?: (name: string) => void }) {
  const client: any = getOpenAIClient();
  client.responses = {
    create: async (o: any) => {
      const name = o?.text?.format?.name ?? "";
      opts.onCall?.(name);
      const text = name === "profiler_stage_a" ? opts.stageA : opts.stageB;
      return { status: "completed", output: [], output_text: text ?? "", usage: { input_tokens: 10, output_tokens: 20 } };
    },
  };
}

const uploadForm = (...files: [name: string, body: string, mime?: string][]) => {
  const form = new FormData();
  for (const [name, body, mime] of files) form.append("files", new File([body], name, { type: mime ?? "text/plain" }));
  return form;
};

const seedProfile = (overrides: { cal?: any; status?: any } = {}) => createProfilerProfile({
  createdByConsultantId: COUNSELOR.id,
  candidateName: "Priya Sharma",
  profile: {
    name: "Priya Sharma",
    education: [{ degree: "B.Tech", score: "8.9", scoreType: "CGPA", source: "resume.txt" }],
    testScores: [], conflicts: [],
    fileResults: [{ fileName: "resume.txt", documentType: "RESUME", status: "ok" }],
  },
  brief: {
    executiveSummary: "Resume-only facts.", strengths: [],
    gapsAndRisks: [{ title: "Unverified CGPA", detail: "8.9 is resume-only", mitigation: "Ask for transcript" }],
    recommendedSopAngle: { openingHook: "h", narrativeArc: "a", careerGoals: "g" },
  },
  englishCalibration: overrides.cal ?? computeEnglishCalibration({ subScores: { test: "IELTS", writing: 6.0, overall: 7.0 } }),
  questions: [
    { id: "q1", prompt: "Why this program?", helperText: null, category: "Program Fit", source: "ai", required: true },
    { id: "q2", prompt: "Long-term goals?", helperText: null, category: "Goals", source: "ai", required: false },
  ],
}).then(async (p) => {
  if (overrides.status) {
    await updateProfilerIntake(p.id, {
      intakeToken: "merge-tok", intakeExpiresAt: new Date(now + 86400000),
      status: overrides.status,
      submittedAt: new Date(),
      answers: [{ questionId: "q1", prompt: "Why this program?", answer: "Because of the labs." }],
      sopText: overrides.status === "SOP_READY" ? "Existing SOP draft." : null,
      sopMeta: overrides.status === "SOP_READY" ? { generatedAt: new Date().toISOString(), wordCount: 3 } : null,
    });
  }
  return getProfilerProfile(p.id);
});

async function main() {
  seedDb();
  process.env.OPENAI_API_KEY = "test-key";

  /* ---------- auth + existence ---------- */
  await check("merge-documents rejects unauthenticated (401) and missing profile (404)", async () => {
    const unauth = await mergeDocuments(req("/api/profiler/profiles/x/merge-documents", { method: "POST", body: uploadForm(["a.txt", "x"]) }), idp("x"));
    assert.equal(unauth.status, 401);
    const nf = await mergeDocuments(req("/api/profiler/profiles/nope/merge-documents", authed({ method: "POST", body: uploadForm(["a.txt", "x"]) })), idp("nope"));
    assert.equal(nf.status, 404);
  });

  /* ---------- merge: official doc overrides resume-only facts ---------- */
  await check("merge: official transcript overrides resume CGPA, appends fileResults, JSON response", async () => {
    const p = await seedProfile();
    stubOpenAI({ stageA: stageAExtraction(null), stageB: mergedSynthesis() });
    const res = await mergeDocuments(req(`/api/profiler/profiles/${p!.id}/merge-documents`, authed({
      method: "POST", body: uploadForm(["transcript.pdf", "%PDF-1.4 official", "application/pdf"]),
    })), idp(p!.id));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.summary.mergedFiles, 1);
    assert.ok(data.summary.resolvedGaps >= 1, "earlier gap resolved by transcript");
    const saved = await getProfilerProfile(p!.id);
    // Official 8.2 replaced resume-only 8.9, disagreement recorded
    assert.equal(saved!.profile.education[0].score, "8.2");
    assert.equal(saved!.profile.education[0].source, "transcript.pdf");
    assert.ok(saved!.profile.conflicts.some((c: any) => c.field === "B.Tech CGPA" && c.chosenValue === "8.2"));
    // Full file history kept: resume + transcript with addedAt stamp
    const frs = saved!.profile.fileResults;
    assert.equal(frs.length, 2);
    assert.equal(frs[0].fileName, "resume.txt");
    assert.equal(frs[1].fileName, "transcript.pdf");
    assert.ok(frs[1].addedAt, "new fileResults stamped with addedAt");
    // brief regenerated
    assert.equal(saved!.brief.executiveSummary, "Verified academic record.");
    // NEW suggested questions returned — duplicate prompt filtered
    assert.equal(data.newSuggestedQuestions.length, 1);
    assert.match(data.newSuggestedQuestions[0].prompt, /IELTS/);
    // questions_json untouched
    assert.equal(saved!.questions.length, 2);
  });

  /* ---------- strict preservation ---------- */
  await check("merge: intake link, answers, questions, manual override and status all preserved; SOP flagged stale", async () => {
    const cal = computeEnglishCalibration({ subScores: { test: "IELTS", writing: 6.0, overall: 7.0 }, manualOverride: "7.0" });
    const p = await seedProfile({ cal, status: "SOP_READY" });
    stubOpenAI({ stageA: stageAExtraction(null), stageB: mergedSynthesis() });
    const res = await mergeDocuments(req(`/api/profiler/profiles/${p!.id}/merge-documents`, authed({
      method: "POST", body: uploadForm(["transcript.pdf", "%PDF-1.4 official", "application/pdf"]),
    })), idp(p!.id));
    assert.equal(res.status, 200);
    const saved = await getProfilerProfile(p!.id);
    // NOTHING intake-related may move
    assert.equal(saved!.status, "SOP_READY", "status not downgraded");
    assert.equal(saved!.intakeToken, "merge-tok");
    assert.equal(saved!.answers.length, 1);
    assert.ok(saved!.submittedAt);
    assert.equal(saved!.questions.length, 2);
    assert.equal(saved!.sopText, "Existing SOP draft.", "sop_text untouched");
    // manual IELTS override preserved over newly detected scores
    assert.equal(saved!.englishCalibration.manualOverride, "7.0");
    assert.equal(saved!.englishCalibration.tier, "BAND_7_0_7_5");
    assert.equal(saved!.englishCalibration.basis, "Manual override — Strong Academic (C1)");
    // existing SOP flagged stale
    assert.equal(saved!.sopMeta.staleAfterMerge, true);
    assert.ok(saved!.sopMeta.lastMergedAt);
  });

  await check("merge: no manual override → new IELTS report updates calibration; SUBMITTED link stays SUBMITTED", async () => {
    const p = await seedProfile({ status: "SUBMITTED" });
    stubOpenAI({
      stageA: stageAExtraction({ test: "IELTS", listening: 7.5, reading: 7.5, writing: 7.5, speaking: 7.5, overall: 7.5 }),
      stageB: mergedSynthesis(true),
    });
    const res = await mergeDocuments(req(`/api/profiler/profiles/${p!.id}/merge-documents`, authed({
      method: "POST", body: uploadForm(["ielts-trf.pdf", "%PDF-1.4 trf", "application/pdf"]),
    })), idp(p!.id));
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.summary.ieltsChanged, true);
    const saved = await getProfilerProfile(p!.id);
    assert.equal(saved!.englishCalibration.calibratedBand, 7.25, "new official IELTS wins");
    assert.equal(saved!.status, "SUBMITTED", "submitted link untouched");
    assert.equal(saved!.intakeToken, "merge-tok");
    // no SOP exists → no stale flag
    assert.ok(!saved!.sopMeta || !saved!.sopMeta.staleAfterMerge);
  });

  /* ---------- NDJSON streaming ---------- */
  await check("merge: NDJSON stream emits file_start → file_done → synthesizing → complete", async () => {
    const p = await seedProfile();
    stubOpenAI({ stageA: stageAExtraction(null), stageB: mergedSynthesis() });
    const res = await mergeDocuments(req(`/api/profiler/profiles/${p!.id}/merge-documents`, authed({
      method: "POST", body: uploadForm(["a.txt", "doc a"], ["b.txt", "doc b"]),
      headers: { Accept: "application/x-ndjson" },
    })), idp(p!.id));
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/x-ndjson/);
    assert.equal(res.headers.get("x-accel-buffering"), "no");
    assert.match(res.headers.get("cache-control") ?? "", /no-transform/);
    const text = await res.text();
    const events = text.trim().split("\n").map((l) => JSON.parse(l));
    const types = events.map((e) => e.type);
    assert.deepEqual(types.filter((t) => t !== "heartbeat"),
      ["file_start", "file_start", "file_done", "file_done", "synthesizing", "complete"]);
    const complete = events[events.length - 1];
    assert.equal(complete.profile.id, p!.id);
    assert.ok(Array.isArray(complete.newSuggestedQuestions));
  });

  /* ---------- useVisibilityPolling core ---------- */
  function fakeEnv(initialVisible = true) {
    const state = {
      visible: initialVisible,
      now: 10_000,
      wakeHandlers: [] as (() => void)[],
      hideHandlers: [] as (() => void)[],
      intervalFn: null as null | (() => void),
    };
    const env = {
      isVisible: () => state.visible,
      onWake: (h: () => void) => { state.wakeHandlers.push(h); return () => {}; },
      onHide: (h: () => void) => { state.hideHandlers.push(h); return () => {}; },
      setIntervalFn: ((fn: any) => { state.intervalFn = fn; return 1 as any; }) as any,
      clearIntervalFn: (() => { state.intervalFn = null; }) as any,
      now: () => state.now,
    };
    return { state, env };
  }
  const flush = () => new Promise((r) => setImmediate(r));

  await check("visibility poller: ticks while visible, pauses hidden, aborts in-flight on hide/stop", async () => {
    const { state, env } = fakeEnv(true);
    const polls: string[] = [];
    let heldSignal: AbortSignal | null = null;
    const poller = createVisibilityPoller(async (signal) => {
      polls.push("tick");
      heldSignal = signal;
      await new Promise((r) => setTimeout(r, 5)); // simulate an in-flight fetch
    }, { intervalMs: 100, throttleMs: 50, env });

    assert.ok(poller.running, "interval armed while visible");
    state.intervalFn!(); await flush(); await flush();
    assert.equal(polls.length, 1);

    // hidden → interval cleared + in-flight aborted
    state.visible = false;
    state.hideHandlers.forEach((h) => h());
    assert.equal(poller.running, false);
    assert.equal(heldSignal?.aborted, true);
    await new Promise((r) => setTimeout(r, 15)); // let the aborted poll settle
    state.intervalFn = () => { void poller.tick(); }; // simulate stray timer
    state.intervalFn(); await flush();
    assert.equal(polls.length, 1, "no ticks while hidden");

    // back to visible → immediate refresh (past throttle) + interval re-armed
    state.visible = true;
    state.now += 100;
    state.wakeHandlers.forEach((h) => h());
    await flush(); await flush();
    assert.equal(polls.length, 2, "immediate refresh on visibility restore");
    assert.ok(poller.running);

    poller.stop();
    assert.equal(poller.running, false);
  });

  await check("visibility poller: wake events throttled to ≥5s to stop tab-switch spam", async () => {
    const { state, env } = fakeEnv(false);
    let n = 0;
    createVisibilityPoller(() => { n++; }, { intervalMs: 100, throttleMs: 5_000, env });
    // rapid tab switching: visible, hidden, visible — wake fires twice in <5s
    state.visible = true; state.wakeHandlers.forEach((h) => h()); await flush(); await flush();
    state.visible = false;
    state.visible = true; state.now += 100; state.wakeHandlers.forEach((h) => h()); await flush(); await flush();
    assert.equal(n, 1, "second wake inside the throttle window is skipped");
    // past the window → refresh allowed again
    state.now += 5_000; state.wakeHandlers.forEach((h) => h()); await flush(); await flush();
    assert.equal(n, 2);
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
