/* Humanizer QA Advisor + Ryne Re-humanize tests —
 * (1) document humanization never calls OpenAI to rewrite text;
 * (2) the read-only QA advisor prompt/schema/validation/quota
 *     fast-fail + route auth;
 * (3) single-paragraph Ryne re-humanize — ledgered, balanced-only
 *     settings + preserveKeywords, zero OpenAI calls.
 *
 * Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" \
 *   npx tsx tests/humanizer-qa-advisor.test.ts
 * All Ryne/OpenAI calls are stubbed — no live credits. */
import assert from "node:assert/strict";
import { randomUUID, createHash } from "crypto";
import { NextRequest } from "next/server";

process.env.RYNE_API_KEY = "test-key";
process.env.RYNE_PAID_CALLS_ENABLED = "1";
process.env.RYNE_UNVERIFIED_PRICE_CEILING_USD = "5.00";
delete process.env.RYNE_DAILY_BUDGET_USD;
delete process.env.RYNE_TOTAL_BUDGET_USD;
delete process.env.OPENAI_API_KEY; // tests opt back in per-check

import { runDocumentHumanize } from "../src/lib/writing-review/document-humanizer";
import {
  validateQaInput, qaSystemPrompt, buildQaMessages, clampQaResult, runQaAudit,
  QaAdvisorInputError, qaParagraphs,
} from "../src/lib/writing-review/qa-advisor";
import { POST as qaAuditRoute } from "../src/app/api/writing-review/qa-audit/route";
import {
  validateRehumanizeInput, rehumanizeParagraph, RehumanizeInputError,
} from "../src/lib/writing-review/rehumanize-paragraph";
import { POST as rehumanizeRoute } from "../src/app/api/writing-review/rehumanize-paragraph/route";
import { extractFactTokens } from "../src/lib/writing-review/fact-tokens";
import { currentDateString } from "../src/lib/ai/date-tense";
import { getOpenAIClient } from "../src/lib/ai/openai-client";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.message ?? e}`); }
}

/* ---------- session seed for route auth checks ---------- */
const now = Date.now();
const COUNSELOR = { id: "c-qa", email: "qa@dvivid.test", name: "QA Counselor", role: "CONSULTANT", organization_id: null, is_active: 1 };
const TOKEN = "e".repeat(64);
function seedDb() {
  (globalThis as any).__MOCK_DB = {
    consultants: { [COUNSELOR.id]: { ...COUNSELOR, password_hash: "x", created_at: new Date(), updated_at: new Date() } },
    sessionRows: {
      [createHash("sha256").update(TOKEN).digest("hex")]: {
        session_id: "sess-qa", expires_at: new Date(now + 3600_000),
        consultant_id: COUNSELOR.id, email: COUNSELOR.email, name: COUNSELOR.name,
        role: COUNSELOR.role, organization_id: null, is_active: 1,
      },
    },
  };
}
const authed = { cookie: `dvivid_session=${TOKEN}`, "Content-Type": "application/json" };
const qaReq = (init: RequestInit = {}) => new NextRequest("http://localhost/api/writing-review/qa-audit", init);
const rhReq = (init: RequestInit = {}) => new NextRequest("http://localhost/api/writing-review/rehumanize-paragraph", init);

const words = (n: number, seed = "w") =>
  Array.from({ length: n }, (_, i) => `${seed}${String.fromCharCode(97 + (i % 26))}`).join(" ");
const DOC = () => Array.from({ length: 3 }, (_, i) => words(150, `d${"abc"[i]}`)).join("\n\n");

const okRes = (text: string) => ({ ok: true, status: 200, json: async () => ({ content: text, aiScore: 9 }) }) as any;

/** Capture every outgoing request url+body through a fetch stub. */
const spyFetch = (rewrite: (body: any) => any) => {
  const calls: Array<{ url: string; body: any }> = [];
  const f = (async (u: any, init: any) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(u), body });
    return okRes(rewrite(body));
  }) as any;
  return { calls, f };
};

const ORIGINAL = "I graduated with a CGPA of 9.3/10 from IIT Bombay in June 2026 and joined Google in 2021.";
const HUMANIZED = "I will graduate with a CGPA of 9.3/10 from IIT Bombay in June 2026.\n\nI joined Google in 2021.";

async function main() {
  /* ---------- A. OpenAI never rewrites humanized text ---------- */
  await check("runDocumentHumanize dispatches Ryne calls only — content is deterministic-cleaned Ryne output", async () => {
    (globalThis as any).__MOCK_DB = {};
    const spy = spyFetch(b => `${b.text}   padded`);
    const out = await runDocumentHumanize({
      content: DOC(), versionId: "v1", mode: "balanced", confirmPaid: true,
      operationId: randomUUID(), actorId: "c-1", ids: { documentId: "doc" },
      fetcher: spy.f,
    });
    assert.equal(out.kind, "OK");
    if (out.kind !== "OK") return;
    assert.ok(spy.calls.every(c => /supernova/i.test(c.url)), spy.calls.map(c => c.url).join(","));
    assert.ok(out.result.content.includes("padded")); // Ryne text survives
    assert.ok(!("proofreadStatus" in out.result) && !("proofreadSkipped" in out.result));
  });

  /* ---------- B. QA advisor — input validation ---------- */
  await check("validateQaInput rejects bad bodies, caps fields, clamps flagged sentences", () => {
    assert.throws(() => validateQaInput({}), QaAdvisorInputError);
    assert.throws(() => validateQaInput({ humanizedText: "   " }), QaAdvisorInputError);
    assert.throws(() => validateQaInput({ humanizedText: "x".repeat(31_000) }), /character limit/);
    const ok = validateQaInput({
      humanizedText: HUMANIZED,
      originalText: ORIGINAL,
      context: { targetUniversity: " MIT ", program: "MS CS", country: "US", junk: 42 },
      detectionFlags: {
        flaggedSentences: Array.from({ length: 60 }, (_, i) => ({ text: `s${i}`, detector: "GPTZERO" })),
      },
    });
    assert.equal(ok.context.targetUniversity, "MIT");
    assert.equal(ok.detectionFlags.flaggedSentences.length, 40); // capped
    assert.equal((ok.context as any).junk, undefined);
  });
  await check("qaParagraphs matches the UI split — findings index the same paragraphs", () => {
    const ps = qaParagraphs(HUMANIZED);
    assert.equal(ps.length, 2);
    assert.equal(ps[0].includes("will graduate"), true);
  });

  /* ---------- C. QA advisor — prompt contract ---------- */
  await check("QA system prompt is dated, read-only and audits all 5 dimensions", () => {
    const p = qaSystemPrompt();
    assert.ok(p.includes(currentDateString()), "CURRENT_DATE missing");
    assert.ok(/READ-ONLY|read-only/i.test(p) && /NEVER rewrite|never rewrite/i.test(p));
    for (const kw of ["fact fidelity", "tense", "relevance", "fragments", "FLAGGED_SENTENCES"]) {
      assert.ok(new RegExp(kw, "i").test(p), kw);
    }
    // Explicitly bans returning rewrites.
    assert.ok(/NEVER rewrite, paraphrase or return replacement/i.test(p));
    assert.ok(/will graduate in June 2026/i.test(p)); // the incident example
  });
  await check("QA user message carries paragraphs, original, context + detector flags", () => {
    const input = validateQaInput({
      humanizedText: HUMANIZED, originalText: ORIGINAL,
      context: { targetUniversity: "MIT", program: "MS CS", country: "US", studentFacts: "CGPA 9.3" },
      detectionFlags: { flaggedSentences: [{ text: "I will graduate", detector: "GPTZERO" }], scores: [{ detector: "GPTZERO", status: "SCORED", scorePercent: 74 }] },
    });
    const msgs = buildQaMessages(input);
    const user = JSON.parse(msgs[1].content);
    assert.equal(user.PARAGRAPH_COUNT, 2);
    assert.equal(user.PARAGRAPHS[0].index, 0);
    assert.equal(user.ORIGINAL, ORIGINAL);
    assert.equal(user.TARGET_UNIVERSITY, "MIT");
    assert.equal(user.PROGRAM, "MS CS");
    assert.equal(user.COUNTRY, "US");
    assert.equal(user.STUDENT_FACTS, "CGPA 9.3");
    assert.equal(user.FLAGGED_SENTENCES[0].detector, "GPTZERO");
    assert.equal(user.DETECTOR_SCORES[0].scorePercent, 74);
  });

  /* ---------- D. QA advisor — output clamping ---------- */
  await check("clampQaResult drops out-of-range/bad-enum findings and derives recommendedRyneParagraphs", () => {
    const out = clampQaResult({
      verdict: "rehumanize_recommended",
      readinessScore: 42.7,
      unbiasedSummary: "Draft needs work.",
      checks: { facts: { state: "fail", note: "CGPA changed" }, dateTense: { state: "warn", note: "future tense" },
        universityFit: { state: "pass", note: "ok" }, grammarClarity: { state: "pass", note: "ok" }, spelling: { state: "warn", note: "UK/US mix" } },
      paragraphFindings: [
        { paragraphIndex: 0, severity: "high", category: "date_tense", issue: "past date in future tense",
          evidenceQuote: "will graduate", recommendedAction: "manual_fix", counselorAdvice: "Fix tense", quickHint: "will graduate → graduated" },
        { paragraphIndex: 1, severity: "high", category: "detector_triage", issue: "robotic",
          evidenceQuote: "x", recommendedAction: "rehumanize_titan", counselorAdvice: "re-run" },
        { paragraphIndex: 9, severity: "high", category: "spelling", issue: "out of range",
          evidenceQuote: "x", recommendedAction: "manual_fix", counselorAdvice: "dropped" },
        { paragraphIndex: 0, severity: "bogus", category: "spelling", issue: "bad enum",
          evidenceQuote: "x", recommendedAction: "manual_fix", counselorAdvice: "dropped" },
        { paragraphIndex: 1, severity: "low", category: "grammar_clarity", issue: "frag",
          evidenceQuote: "x", recommendedAction: "rehumanize_titan", counselorAdvice: "dup" },
      ],
    }, 2);
    assert.equal(out.verdict, "rehumanize_recommended");
    assert.equal(out.readinessScore, 43);
    assert.equal(out.checks.facts.state, "fail");
    assert.equal(out.paragraphFindings.length, 3); // out-of-range + bad-enum dropped
    assert.deepEqual(out.recommendedRyneParagraphs, [1]); // unique + sorted
    assert.equal(clampQaResult({ verdict: "nonsense" }, 2).verdict, "minor_manual_fixes");
    assert.equal(clampQaResult({ readinessScore: "high" }, 2).readinessScore, 0);
  });

  /* ---------- E. QA advisor — source + route ---------- */
  await check("runQaAudit returns clamped result via injected source — zero Ryne calls", async () => {
    const out = await runQaAudit(
      { humanizedText: HUMANIZED, originalText: ORIGINAL },
      { source: async () => ({
        verdict: "ready", readinessScore: 90, unbiasedSummary: "Looks clean.",
        checks: { facts: { state: "pass", note: "ok" }, dateTense: { state: "pass", note: "ok" },
          universityFit: { state: "pass", note: "ok" }, grammarClarity: { state: "pass", note: "ok" }, spelling: { state: "pass", note: "ok" } },
        paragraphFindings: [],
      }) },
    );
    assert.equal(out.verdict, "ready");
    assert.deepEqual(out.recommendedRyneParagraphs, []);
  });
  await check("qa-audit route: 401 unauthenticated, 400 on bad body", async () => {
    seedDb();
    const unauth = await qaAuditRoute(qaReq({ method: "POST", body: JSON.stringify({ humanizedText: HUMANIZED }) }));
    assert.equal(unauth.status, 401);
    const bad = await qaAuditRoute(qaReq({ method: "POST", headers: authed, body: JSON.stringify({}) }));
    assert.equal(bad.status, 400);
  });
  await check("qa-audit route returns the audit on success (stubbed OpenAI client)", async () => {
    seedDb();
    process.env.OPENAI_API_KEY = "test-key";
    const client: any = getOpenAIClient();
    const orig = client.chat;
    client.chat = { completions: { create: async () => ({
      choices: [{ message: { content: JSON.stringify({
        verdict: "minor_manual_fixes", readinessScore: 71,
        unbiasedSummary: "Two sentences drifted.",
        checks: { facts: { state: "pass", note: "ok" }, dateTense: { state: "warn", note: "tense" },
          universityFit: { state: "pass", note: "ok" }, grammarClarity: { state: "warn", note: "frag" }, spelling: { state: "pass", note: "ok" } },
        paragraphFindings: [{ paragraphIndex: 0, severity: "medium", category: "date_tense", issue: "future tense",
          evidenceQuote: "will graduate", recommendedAction: "manual_fix", counselorAdvice: "Make past tense", quickHint: "will → graduated" }],
      }) } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }) } };
    try {
      const res = await qaAuditRoute(qaReq({
        method: "POST", headers: authed,
        body: JSON.stringify({ humanizedText: HUMANIZED, originalText: ORIGINAL, context: { country: "US" } }),
      }));
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.verdict, "minor_manual_fixes");
      assert.equal(data.readinessScore, 71);
      assert.equal(data.paragraphFindings[0].quickHint, "will → graduated");
    } finally {
      client.chat = orig;
      delete process.env.OPENAI_API_KEY;
    }
  });
  await check("quota-exhausted OpenAI error fast-fails as 402 with plain-English message", async () => {
    seedDb();
    process.env.OPENAI_API_KEY = "test-key";
    const client: any = getOpenAIClient();
    const orig = client.chat;
    client.chat = { completions: { create: async () => {
      throw Object.assign(new Error("429 You have no credits remaining"), { status: 429, code: "credit_balance_exhausted" });
    } } };
    try {
      const res = await qaAuditRoute(qaReq({
        method: "POST", headers: authed,
        body: JSON.stringify({ humanizedText: HUMANIZED }),
      }));
      assert.equal(res.status, 402);
      const data = await res.json();
      assert.equal(data.code, "QUOTA_EXHAUSTED");
      assert.match(data.error, /notify an admin/i);
    } finally {
      client.chat = orig;
      delete process.env.OPENAI_API_KEY;
    }
  });

  /* ---------- F. Ryne paragraph re-humanize ---------- */
  await check("extractFactTokens pulls numbers, years, acronyms and proper nouns", () => {
    const toks = extractFactTokens(ORIGINAL);
    assert.ok(toks.includes("9.3/10"), toks.join(", "));
    assert.ok(toks.includes("2026") && toks.includes("2021"));
    assert.ok(toks.includes("CGPA"));
    assert.ok(toks.some(t => /IIT Bombay/.test(t)), toks.join(", "));
    assert.ok(toks.includes("Google"), toks.join(", "));
    assert.ok(toks.length <= 20);
    assert.deepEqual(extractFactTokens(""), []);
  });
  await check("validateRehumanizeInput clamps — bad mode/text/opId rejected", () => {
    assert.throws(() => validateRehumanizeInput({}), RehumanizeInputError);
    assert.throws(() => validateRehumanizeInput({ paragraphText: "a few words here", mode: "turbo", operationId: randomUUID() }), /mode/);
    assert.throws(() => validateRehumanizeInput({ paragraphText: "a few words here", mode: "balanced", operationId: "nope" }), /operationId/);
    assert.throws(() => validateRehumanizeInput({ paragraphText: "y".repeat(4_100), mode: "balanced", operationId: randomUUID() }), /character limit/);
    const ok = validateRehumanizeInput({ paragraphText: " hello world here ", mode: "titan", operationId: randomUUID(), fineTune: { strength: "bogus" } });
    assert.equal(ok.mode, "titan");
    assert.equal(ok.fineTune.strength, "standard");
  });
  await check("balanced re-humanize sends settings + preserveKeywords; titan omits; ledger booked", async () => {
    (globalThis as any).__MOCK_DB = {};
    const spy = spyFetch(() => "The student completed a degree at IIT Bombay in June 2026 with a 9.3/10 CGPA.");
    const out = await rehumanizeParagraph(validateRehumanizeInput({
      paragraphText: HUMANIZED.split("\n\n")[0], originalParagraph: ORIGINAL,
      mode: "balanced", fineTune: { strength: "conservative", lengthLock: "strict", country: "US" },
      operationId: randomUUID(),
    }, { actorId: "c-1", ids: { documentId: "doc" }, fetcher: spy.f }));
    assert.equal(out.kind, "OK");
    const sent = spy.calls[0].body;
    assert.equal(sent.humanizerMode, "balanced");
    assert.equal(sent.settings.creativityLevel, 35);
    assert.equal(sent.settings.lengthRatio, 0.96);
    assert.equal(sent.settings.regionalStyle, "US");
    assert.ok(Array.isArray(sent.settings.preserveKeywords), "preserveKeywords on balanced");
    assert.ok(sent.settings.preserveKeywords.includes("9.3/10"), sent.settings.preserveKeywords.join(","));
    assert.ok(sent.settings.preserveKeywords.some((t: string) => /IIT Bombay/.test(t)));
    // Ledger: exactly one spend event recorded for this call.
    const events = (globalThis as any).__MOCK_DB.spendEvents ?? {};
    assert.equal(Object.keys(events).length, 1, JSON.stringify(Object.keys(events)));

    // Titan: no settings object at all.
    (globalThis as any).__MOCK_DB = {};
    const spy2 = spyFetch(() => "titan rewritten paragraph text");
    const out2 = await rehumanizeParagraph(validateRehumanizeInput({
      paragraphText: "para text here", originalParagraph: "para text 2024", mode: "titan",
      operationId: randomUUID(),
    }, { actorId: "c-1", ids: { documentId: "doc" }, fetcher: spy2.f }));
    assert.equal(out2.kind, "OK");
    assert.equal(spy2.calls[0].body.settings, undefined, "titan must send no settings");
    assert.equal(spy2.calls[0].body.writingDna, undefined);
  });
  await check("rehumanize route: 401 unauthenticated, 400 on bad body, 200 via global fetch stub", async () => {
    seedDb();
    const unauth = await rhReq({ method: "POST", body: JSON.stringify({ paragraphText: "x", mode: "balanced", operationId: randomUUID() }) });
    const res401 = await (await import("../src/app/api/writing-review/rehumanize-paragraph/route")).POST(unauth as any);
    assert.equal(res401.status, 401);
    const bad = await rehumanizeRoute(rhReq({
      method: "POST", headers: authed,
      body: JSON.stringify({ paragraphText: "", mode: "balanced", operationId: randomUUID() }),
    }));
    assert.equal(bad.status, 400);
    // Authenticated OK path — global fetch intercepted, zero OpenAI calls.
    const calls: string[] = [];
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = (async (u: any, init: any) => {
      calls.push(String(u));
      return new Response(JSON.stringify({ content: "rehumanized paragraph" }), { status: 200 });
    }) as any;
    try {
      (globalThis as any).__MOCK_DB = {
        consultants: { [COUNSELOR.id]: { ...COUNSELOR, password_hash: "x", created_at: new Date(), updated_at: new Date() } },
        sessionRows: {
          [createHash("sha256").update(TOKEN).digest("hex")]: {
            session_id: "sess-qa", expires_at: new Date(now + 3600_000),
            consultant_id: COUNSELOR.id, email: COUNSELOR.email, name: COUNSELOR.name,
            role: COUNSELOR.role, organization_id: null, is_active: 1,
          },
        },
      };
      const res = await rehumanizeRoute(rhReq({
        method: "POST", headers: authed,
        body: JSON.stringify({ paragraphText: "robotic paragraph text", originalParagraph: "robotic paragraph 2024", mode: "balanced", operationId: randomUUID() }),
      }));
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.rewrittenParagraph, "rehumanized paragraph");
      assert.equal(data.mode, "balanced");
      assert.ok(calls.every(u => /supernova/i.test(u)), calls.join(","));
      assert.equal(Object.keys((globalThis as any).__MOCK_DB.spendEvents ?? {}).length, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
