// ============================================================
// Smart Profiler Phase 2 — shareable intake links, public
// questionnaire, lifecycle transitions, IELTS-calibrated SOP.
// Mocked DB + OpenAI — zero live network calls.
// Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" npx tsx tests/profiler-phase2.test.ts
// ============================================================
import assert from "node:assert/strict";
import { createHash } from "crypto";
import { NextRequest } from "next/server";

import { POST as createIntake, PATCH as patchIntake } from "../src/app/api/profiler/profiles/[id]/intake/route";
import { GET as publicIntake, POST as submitIntake } from "../src/app/api/public/intake/[token]/route";
import { POST as generateSopRoute } from "../src/app/api/profiler/profiles/[id]/generate-sop/route";
import { PATCH as patchProfile } from "../src/app/api/profiler/profiles/[id]/route";
import {
  createProfilerProfile, getProfilerProfile, updateProfilerIntake,
  listProfilerProfiles,
} from "../src/lib/profiler/profiler-store";
import {
  calibrationDisplayBasis, computeEnglishCalibration, evaluateSopCalibration,
} from "../src/lib/profiler/ielts-calibration";
import { getOpenAIClient } from "../src/lib/ai/openai-client";
import { generateSop, degreeKeyFor, resolveWordTarget } from "../src/lib/profiler/sop-generation";
import { IELTS_TIERS } from "../src/lib/profiler/ielts-calibration";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.message ?? e}`); }
}

// ---------- auth fixture ----------
const now = Date.now();
const COUNSELOR = { id: "c-1", email: "kai@dvivid.test", name: "Kai Counselor", role: "CONSULTANT", organization_id: null, is_active: 1 };
const TOKEN = "7".repeat(64);
const tokenHash = (t: string) => createHash("sha256").update(t).digest("hex");
function seedDb() {
  globalThis.__MOCK_DB = {
    consultants: { [COUNSELOR.id]: { ...COUNSELOR, password_hash: "x", created_at: new Date(), updated_at: new Date() } },
    sessionRows: {
      [tokenHash(TOKEN)]: {
        session_id: "sess-p2", expires_at: new Date(now + 3600_000),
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
const tokp = (token: string) => ({ params: Promise.resolve({ token }) });
const jsonBody = (b: any, method = "POST"): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(b) });

const baseProfile = () => createProfilerProfile({
  createdByConsultantId: COUNSELOR.id,
  candidateName: "Priya Sharma",
  targetUniversity: "UVic",
  targetProgram: "MEng",
  profile: { name: "Priya Sharma", education: [{ degree: "B.Tech" }], conflicts: [], fileResults: [] },
  brief: { executiveSummary: "Strong academic record.", strengths: [{ title: "GPA", detail: "8.9" }], gapsAndRisks: [], recommendedSopAngle: { openingHook: "h", narrativeArc: "a", careerGoals: "g" } },
  englishCalibration: computeEnglishCalibration({ subScores: { test: "IELTS", writing: 6.0, overall: 7.0 } }),
  questions: [
    { id: "q1", prompt: "Why this program?", helperText: null, category: "Program Fit", source: "ai", required: true },
    { id: "q2", prompt: "Long-term goals?", helperText: null, category: "Goals", source: "ai", required: false },
  ],
});

async function main() {
  seedDb();
  process.env.OPENAI_API_KEY = "test-key";

  /* ---------- auth enforcement ---------- */
  await check("intake lifecycle + generate-sop reject unauthenticated callers (401)", async () => {
    for (const call of [
      () => createIntake(req("/api/profiler/profiles/x/intake", { method: "POST" }), idp("x")),
      () => patchIntake(req("/api/profiler/profiles/x/intake", jsonBody({ action: "REVOKE" }, "PATCH")), idp("x")),
      () => generateSopRoute(req("/api/profiler/profiles/x/generate-sop", jsonBody({})), idp("x")),
    ]) {
      const res = await call();
      assert.equal(res.status, 401);
    }
  });

  /* ---------- share link lifecycle ---------- */
  let profile = await baseProfile();
  let link: any;
  await check("POST intake generates an unguessable token + AWAITING_STUDENT + 14-day expiry", async () => {
    const res = await createIntake(req(`/api/profiler/profiles/${profile.id}/intake`, authed({ method: "POST" })), idp(profile.id));
    assert.equal(res.status, 201);
    link = await res.json();
    assert.ok(link.token.length >= 30, "token is long and unguessable");
    assert.match(link.shareUrl, new RegExp(`/intake/${link.token}$`));

    // Behind nginx the public origin must come from forwarded headers,
    // never the upstream http://127.0.0.1:5010 or a plain-http host.
    const proxied = await createIntake(req(`/api/profiler/profiles/${profile.id}/intake`, authed({
      method: "POST",
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "sop.adelphostech.com",
        host: "sop.adelphostech.com",
      },
    })), idp(profile.id));
    const proxiedLink = await proxied.json();
    assert.equal(proxiedLink.shareUrl, `https://sop.adelphostech.com/intake/${link.token}`);
    assert.ok(!/127\.0\.0\.1|localhost|http:\/\/(?!s)/.test(proxiedLink.shareUrl));
    assert.equal(link.status, "AWAITING_STUDENT");
    const days = (new Date(link.expiresAt).getTime() - now) / 86400000;
    assert.ok(days > 13 && days < 15, `~14-day expiry (got ${days.toFixed(1)})`);
  });

  await check("POST intake returns the SAME active link unless regenerate:true", async () => {
    const res = await createIntake(req(`/api/profiler/profiles/${profile.id}/intake`, authed({ method: "POST" })), idp(profile.id));
    const again = await res.json();
    assert.equal(again.token, link.token, "active token is preserved");
    const res2 = await createIntake(req(`/api/profiler/profiles/${profile.id}/intake`, authed(jsonBody({ regenerate: true }))), idp(profile.id));
    const fresh = await res2.json();
    assert.notEqual(fresh.token, link.token, "regenerate issues a fresh token");
    link = fresh; // keep latest for the public tests
  });

  /* ---------- public GET ---------- */
  await check("public GET returns only the minimal safe DTO", async () => {
    const res = await publicIntake(req(`/api/public/intake/${link.token}`), tokp(link.token));
    assert.equal(res.status, 200);
    const { intake } = await res.json();
    assert.equal(intake.candidateName, "Priya Sharma");
    assert.equal(intake.status, "AWAITING_STUDENT");
    assert.equal(intake.questions.length, 2);
    // leak check — nothing internal may appear anywhere in the payload
    const raw = JSON.stringify(intake);
    for (const forbidden of ["createdByConsultantId", "created_by_consultant_id", "profile", "profile_json", "brief", "brief_json", "conflicts", "sopText", "sop_text", "executiveSummary", COUNSELOR.id, "sessionRows"]) {
      assert.ok(!raw.includes(forbidden), `leaked ${forbidden}`);
    }
    // questions carry only the public shape
    for (const q of intake.questions) {
      assert.deepEqual(Object.keys(q).sort(), ["category", "draftAnswer", "helperText", "id", "prompt", "required"].sort());
    }
  });

  await check("public GET → 404 unknown token / REVOKED / EXPIRED / SUBMITTED states", async () => {
    const nf = await publicIntake(req("/api/public/intake/nope"), tokp("nope"));
    assert.equal(nf.status, 404);

    const p2 = await baseProfile();
    await updateProfilerIntake(p2.id, { intakeToken: "revoked-tok", intakeExpiresAt: new Date(now + 86400000), status: "REVOKED" });
    const rv = await (await publicIntake(req("/api/public/intake/revoked-tok"), tokp("revoked-tok"))).json();
    assert.equal(rv.intake.status, "REVOKED");
    assert.equal(rv.intake.questions.length, 0);

    const p3 = await baseProfile();
    await updateProfilerIntake(p3.id, { intakeToken: "expired-tok", intakeExpiresAt: new Date(now - 1000), status: "AWAITING_STUDENT" });
    const ex = await (await publicIntake(req("/api/public/intake/expired-tok"), tokp("expired-tok"))).json();
    assert.equal(ex.intake.status, "EXPIRED");

    const p4 = await baseProfile();
    await updateProfilerIntake(p4.id, {
      intakeToken: "submitted-tok", intakeExpiresAt: new Date(now + 86400000), status: "SUBMITTED",
      submittedAt: new Date(),
      answers: [{ questionId: "q1", prompt: "Why this program?", answer: "secret student answer" }],
    });
    const sub = await (await publicIntake(req("/api/public/intake/submitted-tok"), tokp("submitted-tok"))).json();
    assert.equal(sub.intake.status, "SUBMITTED");
    assert.equal(sub.intake.questions.length, 0, "submitted link exposes no questions");
    assert.ok(!JSON.stringify(sub.intake).includes("secret student answer"), "submitted answers never leave the DTO");
    assert.ok(!JSON.stringify(sub.intake).includes("draftAnswer"), "no draftAnswer outside AWAITING_STUDENT");
  });

  /* ---------- public POST ---------- */
  await check("public POST: required answers enforced (422), then persists answers + SUBMITTED", async () => {
    // Missing the required q1 → 422 with the missing id
    const bad = await submitIntake(req(`/api/public/intake/${link.token}`, jsonBody({
      answers: [{ questionId: "q2", prompt: "Long-term goals?", answer: "Product leadership." }],
    })), tokp(link.token));
    assert.equal(bad.status, 422);
    assert.deepEqual((await bad.json()).missing, ["q1"]);

    const ok = await submitIntake(req(`/api/public/intake/${link.token}`, jsonBody({
      answers: [
        { questionId: "q1", prompt: "Why this program?", answer: "  The embedded systems focus matches my final-year project.  " },
        { questionId: "q2", prompt: "Long-term goals?", answer: "Product leadership in automotive software." },
        { questionId: "bogus", prompt: "injected", answer: "should be dropped" },
      ],
    })), tokp(link.token));
    assert.equal(ok.status, 200);
    const saved = await getProfilerProfile(profile.id);
    assert.equal(saved?.status, "SUBMITTED");
    assert.ok(saved?.submittedAt);
    assert.equal(saved.answers.length, 2, "unknown question IDs are dropped");
    assert.equal(saved.answers[0].answer, "The embedded systems focus matches my final-year project.", "trimmed");
  });

  await check("public POST: duplicate submit → 409, revoked → 410, expired → 410", async () => {
    const dup = await submitIntake(req(`/api/public/intake/${link.token}`, jsonBody({ answers: [] })), tokp(link.token));
    assert.equal(dup.status, 409);

    const rv = await submitIntake(req("/api/public/intake/revoked-tok", jsonBody({ answers: [] })), tokp("revoked-tok"));
    assert.equal(rv.status, 410);
    const ex = await submitIntake(req("/api/public/intake/expired-tok", jsonBody({ answers: [] })), tokp("expired-tok"));
    assert.equal(ex.status, 410);
  });

  /* ---------- REOPEN / REVOKE ---------- */
  await check("PATCH REOPEN: SUBMITTED → AWAITING_STUDENT, answers kept for pre-fill", async () => {
    const res = await patchIntake(req(`/api/profiler/profiles/${profile.id}/intake`, authed(jsonBody({ action: "REOPEN" }, "PATCH"))), idp(profile.id));
    assert.equal(res.status, 200);
    const after = await getProfilerProfile(profile.id);
    assert.equal(after?.status, "AWAITING_STUDENT");
    assert.equal(after.answers.length, 2, "answers preserved for pre-fill");
    // public GET on a reopened link pre-fills draft answers
    const dto = await (await publicIntake(req(`/api/public/intake/${link.token}`), tokp(link.token))).json();
    assert.equal(dto.intake.status, "AWAITING_STUDENT");
    assert.equal(dto.intake.questions[0].draftAnswer, "The embedded systems focus matches my final-year project.");

    const revoke = await patchIntake(req(`/api/profiler/profiles/${profile.id}/intake`, authed(jsonBody({ action: "REVOKE" }, "PATCH"))), idp(profile.id));
    assert.equal(revoke.status, 200);
    const revoked = await getProfilerProfile(profile.id);
    assert.equal(revoked?.status, "REVOKED");
    const gone = await publicIntake(req(`/api/public/intake/${link.token}`), tokp(link.token));
    assert.equal((await gone.json()).intake.status, "REVOKED");
  });

  /* ---------- SOP generation ---------- */
  await check("generate-sop: grounds in profile + answers + tier constraints, saves SOP_READY", async () => {
    // fresh submitted profile so answers flow through
    const p = await baseProfile();
    await updateProfilerIntake(p.id, {
      intakeToken: "sop-tok", intakeExpiresAt: new Date(now + 86400000), status: "SUBMITTED",
      submittedAt: new Date(),
      answers: [{ questionId: "q1", prompt: "Why this program?", answer: "Robotics lab culture." }],
    });
    const client: any = getOpenAIClient();
    let seenSystem = "", seenUser = "";
    client.responses = { create: async (opts: any) => {
      seenSystem = opts.input[0].content[0].text;
      seenUser = opts.input[1].content[0].text;
      return { status: "completed", output: [], output_text: "I chose engineering because the robotics lab felt like home. My final year project taught me embedded systems through careful iteration. Now I want to study mechatronics at a deeper level.", usage: { input_tokens: 50, output_tokens: 60 } };
    } };
    const res = await generateSopRoute(req(`/api/profiler/profiles/${p.id}/generate-sop`, authed(jsonBody({ wordLimit: 700 }))), idp(p.id));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.status, "SOP_READY");
    assert.ok(data.sopText.length > 50);
    assert.equal(data.sopMeta.appliedTier, "BAND_5_5_6_0", "writing 6.0 wins over overall 7.0");
    assert.equal(data.sopMeta.usedStudentAnswers, true);
    assert.equal(data.sopMeta.wordCount, data.sopMeta.calibrationReport.wordCount);
    // tier constraints made it into the system prompt
    assert.match(seenSystem, /Band 5\.5–6\.0|8–15 words|simple and compound/i);
    assert.match(seenSystem, /never inject artificial typos/i);
    assert.match(seenSystem, /plethora|endeavor/, "ornate ban list injected for low band");
    const userPayload = JSON.parse(seenUser);
    assert.equal(userPayload.targetWordCount, 700);
    assert.match(userPayload.studentAnswers, /Robotics lab culture/);
    assert.equal(userPayload.targetUniversity, "UVic");

    const saved = await getProfilerProfile(p.id);
    assert.equal(saved?.status, "SOP_READY");
    assert.equal(saved?.sopText, data.sopText);
  });

  await check("generate-sop: wordLimit clamped, answers excludable, refusal → 502", async () => {
    const p = await baseProfile();
    const client: any = getOpenAIClient();
    let seenUser = "";
    client.responses = { create: async (opts: any) => {
      seenUser = opts.input[1].content[0].text;
      return { status: "completed", output: [], output_text: "Draft text.", usage: {} };
    } };
    await generateSopRoute(req(`/api/profiler/profiles/${p.id}/generate-sop`, authed(jsonBody({ wordLimit: 99999, includeStudentAnswers: false }))), idp(p.id));
    const userPayload = JSON.parse(seenUser);
    assert.equal(userPayload.targetWordCount, 1500, "clamped to the 1500 ceiling");
    assert.equal(userPayload.studentAnswers, null, "answers excluded when toggled off");

    client.responses = { create: async () => ({ status: "completed", output: [{ type: "refusal" }], output_text: "", usage: {} }) };
    const res = await generateSopRoute(req(`/api/profiler/profiles/${p.id}/generate-sop`, authed(jsonBody({}))), idp(p.id));
    assert.equal(res.status, 502);
  });

  /* ---------- PATCH sopText re-runs the calibration check ---------- */
  await check("PATCH sopText persists manual edits with recomputed calibration report", async () => {
    const p = await baseProfile();
    const res = await patchProfile(req(`/api/profiler/profiles/${p.id}`, authed({
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sopText: "I have a plethora of reasons to apply. I endeavor to succeed." }),
    })), idp(p.id));
    assert.equal(res.status, 200);
    const { profile: saved } = await res.json();
    assert.equal(saved.sopText, "I have a plethora of reasons to apply. I endeavor to succeed.");
    assert.equal(saved.sopMeta.editedAfterGeneration, true);
    assert.ok(saved.sopMeta.calibrationReport.bannedWordHits.includes("plethora"));
    assert.equal(saved.sopMeta.calibrationReport.aligned, false);
  });

  /* ---------- evaluateSopCalibration + label ---------- */
  await check("evaluateSopCalibration: length rhythm + ornate-word ban per tier", async () => {
    const ornate = evaluateSopCalibration("My plethora of experiences endeavor to underscore my passion.", "BAND_6_5");
    assert.ok(ornate.bannedWordHits.includes("plethora"));
    assert.ok(ornate.bannedWordHits.includes("endeavor"));
    assert.equal(ornate.aligned, false);

    const clean = evaluateSopCalibration("I studied hard during my four years at college. I built small projects with my classmates every semester. I learned to work carefully on every task.", "BAND_5_5_6_0");
    assert.equal(clean.bannedWordHits.length, 0);
    assert.equal(clean.aligned, true);
    assert.equal(clean.wordCount, 26);

    // ornate words are NOT banned at Band 8.0+
    const high = evaluateSopCalibration("My plethora of experiences endeavor to underscore this.", "BAND_8_0_PLUS");
    assert.equal(high.bannedWordHits.length, 0);
    assert.equal(high.targetAvgSentenceRange, null);
  });

  await check("calibrationDisplayBasis: 'No test detected · Default 6.5' vs (est.) conversions", async () => {
    const noTest = computeEnglishCalibration({ subScores: null });
    assert.equal(calibrationDisplayBasis(noTest), "No test detected · Default 6.5");
    const toefl = computeEnglishCalibration({ subScores: { test: "TOEFL", writing: 24 } });
    assert.equal(calibrationDisplayBasis(toefl), "Estimated from TOEFL iBT Writing 24");
    const ielts = computeEnglishCalibration({ subScores: { test: "IELTS", writing: 6.0, overall: 7.0 } });
    assert.equal(calibrationDisplayBasis(ielts), "IELTS Writing 6.0");
  });

  // ---------- guidelines polish: degree matcher, word-limit priority, CEFR ----------
  await check("degreeKeyFor: accurate matching, null when blank/unknown (no undergraduate leak)", () => {
    for (const d of ["MS in Computer Science", "M.Sc. Data Science", "MA Economics", "PG Diploma", "Master's", "Postgraduate", "LL.M", "M.Tech", "MEng"]) {
      assert.equal(degreeKeyFor(d), "graduate", d);
    }
    for (const d of ["B.Tech", "Undergraduate", "BSc Physics", "BA History", "Bachelor of Arts", "Freshman"]) {
      assert.equal(degreeKeyFor(d), "undergraduate", d);
    }
    for (const d of ["PhD", "Ph.D. Physics", "Doctoral", "DPhil"]) assert.equal(degreeKeyFor(d), "phd", d);
    for (const d of ["MBA", "Executive MBA", "EMBA"]) assert.equal(degreeKeyFor(d), "mba", d);
    for (const d of [null, undefined, "", "   ", "Certificate", "Diploma", "Information Systems", "Mass Communication"]) {
      assert.equal(degreeKeyFor(d as any), null, String(d));
    }
  });

  const officialRes = (g: any): any => ({
    mode: "official_cached", canonicalName: "Stanford University", officialDomain: "stanford.edu",
    guidelines: {
      wordLimitMin: null, wordLimitMax: null, pageLimit: null, formattingRules: [], requiredTopics: ["Why Stanford"],
      explicitDonts: [], degreeNotes: { undergraduate: "COMMON APP ESSAY RULES", graduate: "Name a faculty member", mba: null, phd: null },
      summary: "", ...g,
    },
    sourceUrls: [],
  });

  await check("resolveWordTarget: official max/min are hard bounds; explicit counselor override wins", () => {
    const res = officialRes({ wordLimitMax: 500 });
    assert.equal(resolveWordTarget(900, res, null), 500);
    assert.equal(resolveWordTarget(400, res, null), 400);
    assert.equal(resolveWordTarget(900, res, "Keep it warm and personal"), 500, "unrelated instructions don't override");
    assert.equal(resolveWordTarget(900, res, "Please write 900 words"), 900);
    assert.equal(resolveWordTarget(900, res, "It's fine to exceed the word limit"), 900);
    assert.equal(resolveWordTarget(400, officialRes({ wordLimitMin: 600, wordLimitMax: 1000 }), null), 600);
    assert.equal(resolveWordTarget(900, { mode: "universal_fallback_cached", guidelines: {} } as any, null), 900);
    assert.equal(resolveWordTarget(900, null, null), 900);
  });

  const captureSop = async (opts: { degreeLevel: string | null; resolution: any; wordLimit?: number; customInstructions?: string | null }) => {
    let captured: any = null;
    const client: any = {
      responses: { create: async (o: any) => { captured = o; return { output: [], output_text: "Draft SOP text.", usage: { input_tokens: 1, output_tokens: 1 } }; } },
    };
    const r = await generateSop({
      client, profile: {}, brief: {}, answers: null,
      englishCalibration: { tier: "BAND_7_0_7_5" } as any,
      targetUniversity: "Stanford University", targetProgram: "MS CS", degreeLevel: opts.degreeLevel,
      wordLimit: opts.wordLimit ?? 900, customInstructions: opts.customInstructions ?? null,
      includeStudentAnswers: false, guidelineResolution: opts.resolution,
    });
    return { sys: captured.input[0].content[0].text as string, payload: JSON.parse(captured.input[1].content[0].text), result: r };
  };

  await check("generateSop: university wordLimitMax 500 beats default 900 + PRIORITY clause", async () => {
    const { sys, payload, result } = await captureSop({ degreeLevel: "MS in Computer Science", resolution: officialRes({ wordLimitMax: 500 }) });
    assert.equal(payload.targetWordCount, 500);
    assert.equal(result.appliedWordLimit, 500);
    assert.match(sys, /PRIORITY: these official word\/page limits are hard bounds .* never exceed 500 words/);
    const override = await captureSop({ degreeLevel: "MS", resolution: officialRes({ wordLimitMax: 500 }), customInstructions: "Write about 900 words" });
    assert.equal(override.payload.targetWordCount, 900);
  });

  await check("generateSop: graduate notes for MS; blank/unknown degree omits degree notes", async () => {
    const ms = await captureSop({ degreeLevel: "MS in Computer Science", resolution: officialRes({}) });
    assert.match(ms.sys, /- graduate degree notes: Name a faculty member/);
    assert.doesNotMatch(ms.sys, /COMMON APP/);
    for (const degreeLevel of [null, "", "Certificate"]) {
      const r = await captureSop({ degreeLevel, resolution: officialRes({}) });
      assert.doesNotMatch(r.sys, /degree notes:/, String(degreeLevel));
      assert.doesNotMatch(r.sys, /COMMON APP/, String(degreeLevel));
    }
  });

  await check("IELTS 8.0+ CEFR label is C1–C2", () => {
    assert.equal(IELTS_TIERS.BAND_8_0_PLUS.cefr, "C1–C2 (very good–expert user)");
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
