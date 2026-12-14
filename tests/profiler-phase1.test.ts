/* Smart Profiler Phase 1 — auth, IELTS calibration, 2-stage analysis,
 * PATCH persistence. Mocked DB + OpenAI — no live network calls.
 *
 *   NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" \
 *     npx tsx tests/profiler-phase1.test.ts
 */
import assert from "node:assert/strict";
import { createHash } from "crypto";
import { NextRequest } from "next/server";

import { GET as listProfiles } from "../src/app/api/profiler/profiles/route";
import { GET as getProfile, PATCH as patchProfile, DELETE as deleteProfile } from "../src/app/api/profiler/profiles/[id]/route";
import { POST as analyze } from "../src/app/api/profiler/analyze/route";
import {
  computeEnglishCalibration,
  bandToTier,
  IELTS_TIERS,
  recalibrateIfAuto,
  englishTestDisplay,
  toeflScaleIs2026,
} from "../src/lib/profiler/ielts-calibration";
import {
  analyzeSingleFile, analyzeFiles, synthesizeProfile, redactSensitiveIds,
  fileKind, magicKind, STAGE_A_SCHEMA, STAGE_B_SCHEMA, type FileResult, applySmartRequiredDefaults} from "../src/lib/profiler/document-analysis";
import { createProfilerProfile, getProfilerProfile, listProfilerProfiles } from "../src/lib/profiler/profiler-store";
import { validateProfilerFiles } from "../src/lib/profiler/file-validation";
import { getOpenAIClient } from "../src/lib/ai/openai-client";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.message ?? e}`); }
}

// ---------- auth fixture (mirrors admin-users.test.ts) ----------
const now = Date.now();
const COUNSELOR = { id: "c-1", email: "kai@dvivid.test", name: "Kai Counselor", role: "CONSULTANT", organization_id: null, is_active: 1 };
const OTHER = { id: "c-2", email: "other@dvivid.test", name: "Other Counselor", role: "CONSULTANT", organization_id: null, is_active: 1 };
const ADMIN = { id: "a-1", email: "admin@dvivid.test", name: "Site Admin", role: "ADMIN", organization_id: null, is_active: 1 };
const TOKEN = "7".repeat(64);
const OTHER_TOKEN = "8".repeat(64);
const ADMIN_TOKEN = "9".repeat(64);
const tokenHash = (t: string) => createHash("sha256").update(t).digest("hex");
function seedDb() {
  globalThis.__MOCK_DB = {
    consultants: Object.fromEntries([COUNSELOR, OTHER, ADMIN].map(c => [c.id, { ...c, password_hash: "x", created_at: new Date(), updated_at: new Date() }])),
    sessionRows: {},
    profilerProfiles: {},
  } as any;
  for (const [tok, c] of [[TOKEN, COUNSELOR], [OTHER_TOKEN, OTHER], [ADMIN_TOKEN, ADMIN]] as const) {
    (globalThis.__MOCK_DB as any).sessionRows[tokenHash(tok)] = {
      session_id: `sess-${tok.slice(0, 1)}`, expires_at: new Date(now + 3600_000),
      consultant_id: c.id, email: c.email, name: c.name,
      role: c.role, organization_id: null, is_active: 1,
    };
  }
}
const req = (path: string, init: RequestInit = {}) => new NextRequest(`http://localhost${path}`, init);
const authed = (init: RequestInit = {}, token = TOKEN) => ({ ...init, headers: { ...(init.headers || {}), cookie: `dvivid_session=${token}` } });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const json = (b: any): RequestInit => ({ method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });

// ---------- fake OpenAI client ----------
const fakeResponses = (body: string | { refusal: true }) => ({
  responses: {
    create: async () => typeof body === "string"
      ? { status: "completed", output: [], output_text: body, usage: { input_tokens: 10, output_tokens: 20 } }
      : { status: "completed", output: [{ type: "refusal" }], output_text: "", usage: { input_tokens: 5, output_tokens: 0 } },
  },
});
const extraction = (over: any = {}) => JSON.stringify({
  documentType: "TRANSCRIPT", summary: "s", education: [{ degree: "B.Com", institution: "Mumbai U" }],
  workExperience: [], projects: [], testScores: [], certifications: [], achievements: [],
  englishTest: null, ...over,
});

async function main() {
  seedDb();

  /* ---------- auth enforcement ---------- */
  for (const [label, call] of [
    ["GET /api/profiler/profiles", () => listProfiles(req("/api/profiler/profiles"))],
    ["GET /api/profiler/profiles/x", () => getProfile(req("/api/profiler/profiles/x"), params("x"))],
    ["PATCH /api/profiler/profiles/x", () => patchProfile(req("/api/profiler/profiles/x", json({})), params("x"))],
    ["DELETE /api/profiler/profiles/x", () => deleteProfile(req("/api/profiler/profiles/x"), params("x"))],
    ["POST /api/profiler/analyze", () => analyze(req("/api/profiler/analyze", { method: "POST" }))],
  ] as [string, () => Promise<Response>][]) {
    await check(`${label} without session → 401`, async () => {
      assert.equal((await call()).status, 401);
    });
  }

  /* ---------- IELTS calibration ---------- */
  await check("Writing-weighted: Overall 7.0 + Writing 6.0 → BAND_5_5_6_0 with gap note", () => {
    const c = computeEnglishCalibration({ subScores: { test: "IELTS", listening: 7.5, reading: 7.0, writing: 6.0, speaking: 7.0, overall: 7.0 } });
    assert.equal(c.tier, "BAND_5_5_6_0");
    assert.equal(c.calibratedBand, 5.75);
    assert.match(c.gapNote ?? "", /Overall 7 but Writing 6/i);
    assert.equal(c.sourceSummary, "IELTS 7.0 (Writing 6.0)");
  });
  await check("TOEFL legacy → direct tier from Writing", () => {
    const c = computeEnglishCalibration({ subScores: { test: "TOEFL", writing: 25, overall: 100 } });
    assert.equal(c.tier, "BAND_6_5");
    assert.equal(c.estimated, false);
    assert.match(c.sourceSummary, /TOEFL iBT 100\/120 \(Writing 25\/30\)/);
  });
  await check("PTE → direct tier from Writing", () => {
    const c = computeEnglishCalibration({ subScores: { test: "PTE", writing: 60 } });
    assert.equal(c.tier, "BAND_6_5");
    assert.equal(c.estimated, false);
  });
  await check("manual override 8.0 → BAND_8_0_PLUS regardless of scores", () => {
    const c = computeEnglishCalibration({
      subScores: { test: "IELTS", writing: 5.5, overall: 6.0 },
      manualOverride: "8.0",
    });
    assert.equal(c.tier, "BAND_8_0_PLUS");
    assert.equal(c.manualOverride, "8.0");
  });
  await check("no score → conservative BAND_6_5 default, flagged estimated", () => {
    const c = computeEnglishCalibration({});
    assert.equal(c.tier, "BAND_6_5");
    assert.equal(c.estimated, true);
  });
  await check("band mapping sanity (tier boundaries)", () => {
    assert.equal(bandToTier(7.5), "BAND_7_0_7_5");
    assert.equal(bandToTier(6.5), "BAND_6_5");
    assert.equal(bandToTier(8.0), "BAND_8_0_PLUS");
    assert.equal(bandToTier(6.0), "BAND_5_5_6_0");
  });

  /* ---------- universal multi-test calibration ---------- */
  const tierOf = (subScores: any, manualOverride?: any) =>
    computeEnglishCalibration({ subScores, manualOverride }).tier;

  await check("TOEFL iBT 2026 1–6 scale: Writing prioritized, all-bands coverage", () => {
    // Shivaraj's report: L 6 · R 5 · W 5 · S 4.5 · O 5 → Strong Academic (C1)
    assert.equal(tierOf({ test: "TOEFL", listening: 6, reading: 5, writing: 5, speaking: 4.5, overall: 5 }), "BAND_7_0_7_5");
    assert.equal(tierOf({ test: "TOEFL", writing: 4.0, overall: 4.0 }), "BAND_5_5_6_0");
    assert.equal(tierOf({ test: "TOEFL", writing: 4.5 }), "BAND_6_5");
    assert.equal(tierOf({ test: "TOEFL", overall: 4.5 }), "BAND_6_5");
    assert.equal(tierOf({ test: "TOEFL", writing: 5.5 }), "BAND_7_0_7_5");
    assert.equal(tierOf({ test: "TOEFL", writing: 6.0, overall: 6 }), "BAND_8_0_PLUS");
    // declared scale overrides numeric ambiguity
    assert.equal(tierOf({ test: "TOEFL", overall: 5, scale: "1-6" }), "BAND_7_0_7_5");
    const c = computeEnglishCalibration({ subScores: { test: "TOEFL", listening: 6, reading: 5, writing: 5, speaking: 4.5, overall: 5 } });
    assert.equal(c.sourceSummary, "TOEFL iBT 5/6 (Writing 5/6)");
  });

  await check("TOEFL legacy 0–120 scale: any score >6 → legacy tables", () => {
    assert.equal(tierOf({ test: "TOEFL", writing: 21, overall: 75 }), "BAND_5_5_6_0");
    assert.equal(tierOf({ test: "TOEFL", writing: 24, overall: 88 }), "BAND_6_5");
    assert.equal(tierOf({ test: "TOEFL", writing: 27, overall: 102 }), "BAND_7_0_7_5");
    assert.equal(tierOf({ test: "TOEFL", writing: 30, overall: 115 }), "BAND_8_0_PLUS");
    // overall fallback when writing absent
    assert.equal(tierOf({ test: "TOEFL", overall: 80 }), "BAND_5_5_6_0");
    assert.equal(tierOf({ test: "TOEFL", overall: 88 }), "BAND_6_5");
    assert.equal(tierOf({ test: "TOEFL", overall: 100 }), "BAND_7_0_7_5");
    assert.equal(tierOf({ test: "TOEFL", overall: 110 }), "BAND_8_0_PLUS");
    // declared legacy scale wins even when all scores ≤6
    assert.equal(tierOf({ test: "TOEFL", overall: 5, scale: "0-120" }), "BAND_5_5_6_0");
  });

  await check("IELTS 0–9: writing priority + overall fallback", () => {
    assert.equal(tierOf({ test: "IELTS", writing: 6.0, overall: 7.0 }), "BAND_5_5_6_0");
    assert.equal(tierOf({ test: "IELTS", writing: 6.5 }), "BAND_6_5");
    assert.equal(tierOf({ test: "IELTS", overall: 7.0 }), "BAND_7_0_7_5");
    assert.equal(tierOf({ test: "IELTS", writing: 8.0 }), "BAND_8_0_PLUS");
  });

  await check("PTE 10–90: writing + overall tables", () => {
    assert.equal(tierOf({ test: "PTE", overall: 54 }), "BAND_5_5_6_0");
    assert.equal(tierOf({ test: "PTE", overall: 60 }), "BAND_6_5");
    assert.equal(tierOf({ test: "PTE", overall: 70 }), "BAND_7_0_7_5");
    assert.equal(tierOf({ test: "PTE", overall: 80 }), "BAND_8_0_PLUS");
    assert.equal(tierOf({ test: "PTE", writing: 58, overall: 70 }), "BAND_5_5_6_0", "writing prioritized over higher overall");
    assert.equal(tierOf({ test: "PTE", writing: 65 }), "BAND_6_5");
    assert.equal(tierOf({ test: "PTE", writing: 75 }), "BAND_7_0_7_5");
    assert.equal(tierOf({ test: "PTE", writing: 85 }), "BAND_8_0_PLUS");
    const c = computeEnglishCalibration({ subScores: { test: "PTE", overall: 68, writing: 70 } });
    assert.equal(c.sourceSummary, "PTE 68 (Writing 70)");
  });

  await check("Duolingo 10–160: production + overall", () => {
    assert.equal(tierOf({ test: "DUOLINGO", overall: 115 }), "BAND_5_5_6_0");
    assert.equal(tierOf({ test: "DUOLINGO", overall: 125 }), "BAND_6_5");
    assert.equal(tierOf({ test: "DUOLINGO", overall: 135 }), "BAND_7_0_7_5");
    assert.equal(tierOf({ test: "DUOLINGO", overall: 150 }), "BAND_8_0_PLUS");
    assert.equal(tierOf({ test: "DUOLINGO", production: 140, overall: 115 }), "BAND_7_0_7_5", "production prioritized");
    const c = computeEnglishCalibration({ subScores: { test: "DUOLINGO", overall: 135 } });
    assert.equal(c.sourceSummary, "DET 135");
  });

  await check("Cambridge 140–230 + direct CEFR", () => {
    assert.equal(tierOf({ test: "CAMBRIDGE", overall: 170 }), "BAND_5_5_6_0");
    assert.equal(tierOf({ test: "CAMBRIDGE", overall: 180 }), "BAND_6_5");
    assert.equal(tierOf({ test: "CAMBRIDGE", overall: 190 }), "BAND_7_0_7_5");
    assert.equal(tierOf({ test: "CAMBRIDGE", overall: 210 }), "BAND_8_0_PLUS");
    assert.equal(tierOf({ test: "CEFR", cefr: "B1" }), "BAND_5_5_6_0");
    assert.equal(tierOf({ test: "CEFR", cefr: "B2" }), "BAND_6_5");
    assert.equal(tierOf({ test: "CEFR", cefr: "C1" }), "BAND_7_0_7_5");
    assert.equal(tierOf({ test: "CEFR", cefr: "C2" }), "BAND_8_0_PLUS");
    assert.equal(tierOf({ test: "C1" }), "BAND_7_0_7_5", "bare CEFR level as test name");
  });

  await check("universal tier metadata + default source summary", () => {
    assert.equal(IELTS_TIERS.BAND_7_0_7_5.displayName, "Strong Academic");
    assert.equal(IELTS_TIERS.BAND_7_0_7_5.cefrShort, "C1");
    assert.match(IELTS_TIERS.BAND_8_0_PLUS.equivalentsSummary, /TOEFL 6.0/);
    const d = computeEnglishCalibration({});
    assert.equal(d.sourceSummary, "Default (no test uploaded)");
    // manual override stays universal-aware and wins over scores
    const m = computeEnglishCalibration({ subScores: { test: "IELTS", writing: 5.5 }, manualOverride: "7.0" });
    assert.equal(m.tier, "BAND_7_0_7_5");
    assert.match(m.sourceSummary, /Manual override.*Strong Academic/);
  });

  /* ---------- required-question smart defaults ---------- */
  await check("applySmartRequiredDefaults marks core pillars, leaves secondary questions optional", () => {
    const qs = [
      { prompt: "What drew you to this field?", category: "Motivation", required: false },
      { prompt: "Why this university and program?", category: "Program Fit", required: false },
      { prompt: "What are your short-term and long-term career goals?", category: "Goals", required: false },
      { prompt: "Explain the two-year gap between your jobs.", category: "Gap Explanation", required: false },
      { prompt: "Why did you switch from mechanical to data science?", category: "Field Switch", required: false },
      { prompt: "How will you address your low CGPA in semesters 3–4?", category: "Academic Risk", required: false },
      { prompt: "Describe your role in the e-commerce project.", category: "Project Depth", required: false },
      { prompt: "Share your GitHub or portfolio link.", category: "Links", required: false },
      { prompt: "A custom counselor question.", category: "Custom", required: true },
    ];
    const out = applySmartRequiredDefaults(qs);
    assert.deepEqual(out.map(q => q.required), [true, true, true, true, true, true, false, false, true]);
    assert.equal(qs[0].required, false, "input array not mutated");
  });

  await check("analyze end-to-end: model under-marks → core pillars still required in saved profile", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    const client: any = getOpenAIClient();
    let call = 0;
    client.responses = { create: async () => {
      call++;
      if (call === 1) return { status: "completed", output: [], output_text: extraction(), usage: {} };
      return { status: "completed", output: [], output_text: JSON.stringify({
        candidateProfile: { name: "Under-Marked Candidate", education: [], workExperience: [], projects: [], testScores: [], certifications: [], achievements: [] },
        conflicts: [], profileBrief: { executiveSummary: "s", strengths: [], gapsAndRisks: [], recommendedSopAngle: { openingHook: "h", narrativeArc: "a", careerGoals: "g" } },
        suggestedQuestions: [
          { prompt: "Why did you choose this program and university?", helperText: null, category: "Program Fit", required: false },
          { prompt: "What are your long-term career goals?", helperText: null, category: "Goals", required: false },
          { prompt: "Tell us more about your internship project.", helperText: null, category: "Project Depth", required: false },
          { prompt: "Explain your 1-year study gap.", helperText: null, category: "Gap Explanation", required: false },
        ],
      }), usage: {} };
    } };
    const form = new FormData();
    form.append("files", new File(["transcript"], "a.txt", { type: "text/plain" }));
    const res = await analyze(req("/api/profiler/analyze", authed({ method: "POST", body: form })));
    assert.equal(res.status, 201);
    const { profile } = await res.json();
    const flagged = Object.fromEntries(profile.questions.map((q: any) => [q.category, q.required]));
    assert.equal(flagged["Program Fit"], true, "Program Fit auto-required despite model false");
    assert.equal(flagged["Goals"], true, "Goals auto-required");
    assert.equal(flagged["Gap Explanation"], true, "Gap auto-required");
    assert.equal(flagged["Project Depth"], false, "secondary question stays optional");
    await deleteProfile(req(`/api/profiler/profiles/${profile.id}`, authed()), params(profile.id));
  });
  /* ---------- file kind / magic ---------- */
  await check("corrupt file (extension/content mismatch) → warning, not crash", async () => {
    const r = await analyzeSingleFile({
      fileName: "marks.pdf", mime: "application/pdf",
      buffer: Buffer.from("plain text, not a pdf at all"),
      client: fakeResponses(extraction()) as any, model: "m",
    });
    assert.equal(r.result.status, "warning");
    assert.match(r.result.warning ?? "", /doesn't match/);
  });
  await check("unsupported extension → warning, not crash", async () => {
    const r = await analyzeSingleFile({
      fileName: "data.csv", mime: "text/csv", buffer: Buffer.from("a,b"),
      client: fakeResponses(extraction()) as any, model: "m",
    });
    assert.equal(r.result.status, "warning");
  });
  await check("txt file → stage A extraction ok with documentType", async () => {
    const r = await analyzeSingleFile({
      fileName: "cv.txt", mime: "text/plain", buffer: Buffer.from("John Doe — B.Com, Mumbai University"),
      client: fakeResponses(extraction()) as any, model: "m",
    });
    assert.equal(r.result.status, "ok");
    assert.equal(r.result.documentType, "TRANSCRIPT");
  });
  await check("OpenAI refusal → per-file warning, batch continues", async () => {
    const { results } = await analyzeFiles({
      files: [
        { fileName: "a.txt", mime: "text/plain", buffer: Buffer.from("doc a") },
        { fileName: "b.txt", mime: "text/plain", buffer: Buffer.from("doc b") },
      ],
      client: fakeResponses({ refusal: true }) as any, model: "m",
    });
    assert.equal(results.every(r => r.status === "warning" && /declined/i.test(r.warning ?? "")), true);
  });
  await check("time budget: files never started are marked skipped, not lost", async () => {
    const ac = new AbortController(); ac.abort();
    const { results } = await analyzeFiles({
      files: [{ fileName: "a.txt", mime: "text/plain", buffer: Buffer.from("a") }, { fileName: "b.txt", mime: "text/plain", buffer: Buffer.from("b") }],
      client: fakeResponses(extraction()) as any, model: "m", signal: ac.signal,
    });
    assert.equal(results.length, 2);
    assert.ok(results.every(r => r.status === "warning" && /ran out of time/.test(r.warning ?? "")));
  });
  await check("magic-byte detection: %PDF header → pdf", () => {
    assert.equal(magicKind(Buffer.from("%PDF-1.7 junk")), "pdf");
    assert.equal(magicKind(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])), "image");
    assert.equal(magicKind(Buffer.from("hello world")), "text");
    assert.equal(fileKind("x.docx", ""), "docx");
  });
  await check("PII redaction strips Aadhaar/PAN/passport/SSN", () => {
    const t = redactSensitiveIds("Aadhaar 1234 5678 9012 PAN ABCDE1234F Pass A1234567 SSN 123-45-6789");
    assert.ok(!/1234[\s-]?5678[\s-]?9012/.test(t));
    assert.ok(!/ABCDE1234F/.test(t));
    assert.ok(!/A1234567/.test(t));
    assert.ok(!/123-45-6789/.test(t));
  });

  /* ---------- Stage B synthesis + conflict hierarchy ---------- */
  await check("synthesis passes transcript-over-resume conflicts through", async () => {
    const syn = {
      candidateProfile: { name: "Aesha S", email: null, phone: null, education: [], workExperience: [], projects: [], testScores: [], certifications: [], achievements: [], detectedTargetProgram: "MDes" },
      conflicts: [{
        field: "cgpa", chosenValue: "8.2", chosenSource: "transcript.pdf",
        alternatives: [{ value: "8.9", source: "resume.docx" }],
        reason: "Official transcript outranks the resume claim.",
      }],
      profileBrief: {
        executiveSummary: "s", strengths: [], gapsAndRisks: [],
        recommendedSopAngle: { openingHook: "h", narrativeArc: "a", careerGoals: "g" },
      },
      suggestedQuestions: [{ prompt: "Why this program?", helperText: null, category: "Motivation", required: true }],
    };
    const files: FileResult[] = [{ fileName: "t.pdf", documentType: "TRANSCRIPT", status: "ok", extraction: JSON.parse(extraction()) }];
    const { synthesis } = await synthesizeProfile({
      fileResults: files, client: fakeResponses(JSON.stringify(syn)) as any, model: "m",
    });
    assert.equal(synthesis!.conflicts[0].chosenSource, "transcript.pdf");
    assert.equal(synthesis!.suggestedQuestions.length, 1);
  });
  await check("synthesis with zero usable files returns null (no crash)", async () => {
    const { synthesis } = await synthesizeProfile({
      fileResults: [{ fileName: "x.pdf", documentType: null, status: "warning" }],
      client: fakeResponses("{}") as any, model: "m",
    });
    assert.equal(synthesis, null);
  });

  await check("strict schemas: every object closed and every property required", () => {
    const walk = (node: any, path: string) => {
      if (!node || typeof node !== "object") return;
      if (node.type === "object") {
        assert.equal(node.additionalProperties, false, `${path} must set additionalProperties:false`);
        assert.deepEqual([...(node.required ?? [])].sort(), Object.keys(node.properties ?? {}).sort(), `${path} must require every key`);
      }
      for (const [k, v] of Object.entries(node)) walk(v, `${path}.${k}`);
    };
    walk(STAGE_A_SCHEMA.schema, "A");
    walk(STAGE_B_SCHEMA.schema, "B");
  });

  /* ---------- POST /api/profiler/analyze end-to-end (mocked OpenAI) ---------- */
  await check("analyze: corrupt file warns, transcript wins conflict, DRAFT persisted, no file_id created", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    const client: any = getOpenAIClient();
    let filesApiCalls = 0;
    client.files = { create: async () => { filesApiCalls++; return { id: "file-x" }; }, del: async () => { filesApiCalls++; } };
    const synthesis = {
      candidateProfile: { name: "Aesha Shah", email: null, phone: null, education: [], workExperience: [], projects: [], testScores: [], certifications: [], achievements: [], detectedTargetProgram: "MDes" },
      conflicts: [{ field: "cgpa", chosenValue: "8.2", chosenSource: "transcript.txt", alternatives: [{ value: "8.9", source: "resume.txt" }], reason: "Official transcript outranks resume." }],
      profileBrief: { executiveSummary: "s", strengths: [], gapsAndRisks: [], recommendedSopAngle: { openingHook: "h", narrativeArc: "a", careerGoals: "g" } },
      suggestedQuestions: [
        { prompt: "Why design?", helperText: null, category: "Motivation", required: true },
        { prompt: "Why UVic?", helperText: null, category: "Program Fit", required: true },
        { prompt: "Goals?", helperText: null, category: "Goals", required: true },
        { prompt: "Explain the 2022 gap", helperText: null, category: "Gap Explanation", required: false },
      ],
    };
    let call = 0;
    client.responses = { create: async () => {
      call++;
      const text = call <= 2
        ? extraction({ englishTest: call === 1 ? { test: "IELTS", listening: 7.5, reading: 7, writing: 6, speaking: 7, overall: 7 } : null })
        : JSON.stringify(synthesis);
      return { status: "completed", output: [], output_text: text, usage: { input_tokens: 1, output_tokens: 1 } };
    } };
    const form = new FormData();
    form.append("files", new File(["Official transcript CGPA 8.2"], "transcript.txt", { type: "text/plain" }));
    form.append("files", new File(["Resume claims CGPA 8.9"], "resume.txt", { type: "text/plain" }));
    form.append("files", new File(["not really a pdf"], "broken.pdf", { type: "application/pdf" }));
    form.append("targetProgram", "MDes");
    const res = await analyze(req("/api/profiler/analyze", authed({ method: "POST", body: form })));
    assert.equal(res.status, 201);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    const { profile } = await res.json();
    assert.equal(profile.status, "DRAFT");
    assert.equal(profile.candidateName, "Aesha Shah");
    assert.equal(profile.profile.conflicts[0].chosenSource, "transcript.txt");
    const broken = profile.profile.fileResults.find((f: any) => f.fileName === "broken.pdf");
    assert.equal(broken.status, "warning");
    assert.equal(profile.englishCalibration.tier, "BAND_5_5_6_0");
    assert.equal(profile.questions.length, 4);
    assert.ok(profile.questions.every((q: any) => q.source === "ai" && q.id));
    assert.equal(filesApiCalls, 0, "PDFs go inline — no temporary file_id may be created");
    // cleanup so later list assertions start empty
    await deleteProfile(req(`/api/profiler/profiles/${profile.id}`, authed()), params(profile.id));
  });

  await check("analyze streams NDJSON progress: file events → synthesizing → complete with profileId", async () => {
    const client: any = getOpenAIClient();
    let call = 0;
    client.responses = { create: async () => {
      call++;
      const text = call <= 2 ? extraction() : JSON.stringify({
        candidateProfile: { name: "Streamed Candidate", email: null, phone: null, education: [], workExperience: [], projects: [], testScores: [], certifications: [], achievements: [], detectedTargetProgram: null },
        conflicts: [], profileBrief: { executiveSummary: "s", strengths: [], gapsAndRisks: [], recommendedSopAngle: { openingHook: "h", narrativeArc: "a", careerGoals: "g" } },
        suggestedQuestions: [{ prompt: "Q1", helperText: null, category: "Motivation", required: true }],
      });
      return { status: "completed", output: [], output_text: text, usage: { input_tokens: 1, output_tokens: 1 } };
    } };
    const form = new FormData();
    form.append("files", new File(["transcript"], "a.txt", { type: "text/plain" }));
    form.append("files", new File(["resume"], "b.txt", { type: "text/plain" }));
    const res = await analyze(req("/api/profiler/analyze", authed({
      method: "POST", body: form, headers: { Accept: "application/x-ndjson" },
    })));
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/x-ndjson/);
    assert.equal(res.headers.get("x-accel-buffering"), "no");
    const raw = await res.text();
    const events = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const types = events.map((e: any) => e.type);
    assert.equal(types.filter((t: string) => t === "file_start").length, 2);
    assert.equal(types.filter((t: string) => t === "file_done").length, 2);
    assert.ok(types.includes("synthesizing"));
    const complete = events.find((e: any) => e.type === "complete");
    assert.ok(complete?.profileId, "complete event carries the saved profile id");
    assert.equal(complete.candidateName, "Streamed Candidate");
    // Order: every file event precedes synthesizing, which precedes complete.
    assert.ok(types.lastIndexOf("file_done") < types.indexOf("synthesizing"));
    assert.ok(types.indexOf("synthesizing") < types.indexOf("complete"));
    const saved = await getProfilerProfile(complete.profileId);
    assert.ok(saved, "streamed analysis still persisted the profile");
    await deleteProfile(req(`/api/profiler/profiles/${complete.profileId}`, authed()), params(complete.profileId));
  });

  await check("analyze stream emits error event (not a hang) when nothing is readable", async () => {
    const client: any = getOpenAIClient();
    client.responses = { create: async () => ({ status: "completed", output: [], output_text: extraction(), usage: {} }) };
    const form = new FormData();
    form.append("files", new File([""], "empty.txt", { type: "text/plain" }));
    const res = await analyze(req("/api/profiler/analyze", authed({
      method: "POST", body: form, headers: { Accept: "application/x-ndjson" },
    })));
    assert.equal(res.status, 200);
    const events = (await res.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const err = events.find((e: any) => e.type === "error");
    assert.ok(err, "expected an error event");
    assert.equal(err.code, "ANALYSIS_EMPTY");
  });

  /* ---------- client-side file validation helper ---------- */
  await check("validateProfilerFiles rejects unsupported/oversized/over-limit files with reasons", async () => {
    const { accepted, rejections } = validateProfilerFiles([
      { name: "photo.heic", size: 1024 },
      { name: "old.doc", size: 1024 },
      { name: "big.pdf", size: 11 * 1024 * 1024 },
      { name: "ok.pdf", size: 1024 },
      { name: "also-ok.PNG", size: 2048 },
    ], []);
    assert.deepEqual(accepted.map((f) => f.name), ["ok.pdf", "also-ok.PNG"], "valid files accepted (ext check is case-insensitive)");
    const byName = Object.fromEntries(rejections.map((r) => [r.fileName, r.reason]));
    assert.match(byName["photo.heic"], /not supported/);
    assert.match(byName["old.doc"], /not supported/);
    assert.match(byName["big.pdf"], /exceeds 10 MB/);
  });

  await check("validateProfilerFiles enforces max count and total batch size against staged files", async () => {
    const staged = Array.from({ length: 14 }, (_, i) => ({ name: `f${i}.pdf`, size: 1024 }));
    const count = validateProfilerFiles([{ name: "one.pdf", size: 100 }, { name: "two.pdf", size: 100 }], staged);
    assert.deepEqual(count.accepted.map((f) => f.name), ["one.pdf"]);
    assert.match(count.rejections[0].reason, /maximum 15 files/);

    const total = validateProfilerFiles(
      [{ name: "rest.pdf", size: 10 * 1024 * 1024 }],
      [{ name: "existing.pdf", size: 30 * 1024 * 1024 }],
    );
    assert.equal(total.accepted.length, 0);
    assert.match(total.rejections[0].reason, /35 MB total limit/);
  });

  await check("analyze tops up to 4 questions with core SOP defaults when AI returns fewer", async () => {
    const client: any = getOpenAIClient();
    let call = 0;
    client.responses = { create: async () => {
      call++;
      const text = call === 1 ? extraction() : JSON.stringify({
        candidateProfile: { name: "Few Q", email: null, phone: null, education: [], workExperience: [], projects: [], testScores: [], certifications: [], achievements: [], detectedTargetProgram: null },
        conflicts: [],
        profileBrief: { executiveSummary: "s", strengths: [], gapsAndRisks: [], recommendedSopAngle: { openingHook: "h", narrativeArc: "a", careerGoals: "g" } },
        suggestedQuestions: [{ prompt: "Why design?", helperText: null, category: "Motivation", required: true }],
      });
      return { status: "completed", output: [], output_text: text, usage: { input_tokens: 1, output_tokens: 1 } };
    } };
    const form = new FormData();
    form.append("files", new File(["transcript"], "t.txt", { type: "text/plain" }));
    const res = await analyze(req("/api/profiler/analyze", authed({ method: "POST", body: form })));
    assert.equal(res.status, 201);
    const { profile } = await res.json();
    assert.equal(profile.questions.length, 4);
    assert.equal(profile.questions.filter((q: any) => q.category === "Motivation").length, 1, "no duplicate core category");
    assert.equal(profile.questions.filter((q: any) => q.source === "default").length, 3);
    await deleteProfile(req(`/api/profiler/profiles/${profile.id}`, authed()), params(profile.id));
  });

  /* ---------- store + PATCH persistence ---------- */
  const seeded = await createProfilerProfile({
    createdByConsultantId: COUNSELOR.id, candidateName: "Test Candidate",
    targetProgram: "MBA", profile: { name: "Test Candidate", conflicts: [], fileResults: [] },
    brief: { executiveSummary: "s" },
    englishCalibration: computeEnglishCalibration({ subScores: { test: "IELTS", writing: 6.0, overall: 7.0 } }),
    questions: [{ id: "q1", prompt: "Why this field?", category: "Motivation", source: "ai", required: true }],
  });

  await check("list shows the saved profile with tier + question count", async () => {
    const list = await listProfilerProfiles();
    assert.equal(list.length, 1);
    assert.equal(list[0].ieltsTier, "BAND_5_5_6_0");
    assert.equal(list[0].questionCount, 1);
  });
  await check("GET profile returns full record (authed)", async () => {
    const res = await getProfile(req(`/api/profiler/profiles/${seeded.id}`, authed()), params(seeded.id));
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.equal(d.profile.candidateName, "Test Candidate");
  });
  await check("PATCH persists counselor edits + custom questions + override", async () => {
    const res = await patchProfile(req(`/api/profiler/profiles/${seeded.id}`, authed(json({
      candidateName: "Renamed Candidate",
      questions: [
        { id: "q1", prompt: "Edited prompt", category: "Motivation", source: "ai", required: false },
        { id: "q2", prompt: "My custom question", category: "Custom", source: "counselor", required: true },
      ],
      manualOverride: "7.5",
    }))), params(seeded.id));
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.equal(d.profile.candidateName, "Renamed Candidate");
    assert.equal(d.profile.questions.length, 2);
    assert.equal(d.profile.questions[1].source, "counselor");
    assert.equal(d.profile.englishCalibration.tier, "BAND_7_0_7_5");
    assert.equal(d.profile.englishCalibration.manualOverride, "7.5");
  });
  await check("PATCH on missing profile → 404", async () => {
    const res = await patchProfile(req("/api/profiler/profiles/nope", authed(json({ candidateName: "x" }))), params("nope"));
    assert.equal(res.status, 404);
  });
  await check("DELETE by a non-creator counselor → 403", async () => {
    const foreign = await createProfilerProfile({
      createdByConsultantId: COUNSELOR.id, candidateName: "Foreign",
      profile: {}, brief: {}, englishCalibration: computeEnglishCalibration({}), questions: [],
    });
    const res = await deleteProfile(req(`/api/profiler/profiles/${foreign.id}`, authed({}, OTHER_TOKEN)), params(foreign.id));
    assert.equal(res.status, 403);
    assert.notEqual(await getProfilerProfile(foreign.id), null, "profile must survive a forbidden delete");
  });
  await check("DELETE by admin on someone else's profile → 200", async () => {
    const foreign = await createProfilerProfile({
      createdByConsultantId: OTHER.id, candidateName: "Other's",
      profile: {}, brief: {}, englishCalibration: computeEnglishCalibration({}), questions: [],
    });
    const res = await deleteProfile(req(`/api/profiler/profiles/${foreign.id}`, authed({}, ADMIN_TOKEN)), params(foreign.id));
    assert.equal(res.status, 200);
    assert.equal(await getProfilerProfile(foreign.id), null);
  });
  await check("DELETE removes the profile", async () => {
    const res = await deleteProfile(req(`/api/profiler/profiles/${seeded.id}`, authed()), params(seeded.id));
    assert.equal(res.status, 200);
    assert.equal(await getProfilerProfile(seeded.id), null);
    // "Foreign" from the 403 test intentionally survives — only it remains.
    const left = await listProfilerProfiles();
    assert.equal(left.length, 1);
    assert.equal(left[0].candidateName, "Foreign");
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
