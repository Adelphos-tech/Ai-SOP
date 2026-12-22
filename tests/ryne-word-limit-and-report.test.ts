/* Ryne word-count containment + detection-report card dedupe tests.
 *
 * Run with the mysql2 mock preload (no database, no network):
 *   NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" \
 *     npx tsx tests/ryne-word-limit-and-report.test.ts
 *
 * All Ryne calls go through the injected fetcher — no live credits. */
import assert from "node:assert/strict";
import { randomUUID } from "crypto";

process.env.RYNE_API_KEY = "test-key";
process.env.RYNE_PAID_CALLS_ENABLED = "1";
process.env.RYNE_UNVERIFIED_PRICE_CEILING_USD = "5.00";
delete process.env.RYNE_DAILY_BUDGET_USD;
delete process.env.RYNE_TOTAL_BUDGET_USD;
delete process.env.OPENAI_API_KEY; // no OpenAI path exists in document humanization

import {
  callRyneHumanizer, humanizerSettings, neutralizeExclamations, regionalStyleForCountry,
} from "../src/lib/writing-review/rewrite";
import {
  runDocumentHumanize, sectionIssues, SECTION_GROWTH_MAX_SHARE,
} from "../src/lib/writing-review/document-humanizer";
import { dedupeDetectorCards, detectorCardStatusLabel } from "../src/lib/writing-review/report-pdf";
import { detectorErrorLabel, detectorTileVisible } from "../src/lib/writing-review/detectors";
import { missingDetails } from "../src/lib/writing-review/document-structure";
import { checkRewrite } from "../src/lib/writing-review/fix-batch";
import { currentDateString, dateTenseRule } from "../src/lib/ai/date-tense";
import { buildSystemPrompt } from "../src/lib/profiler/sop-generation";
import type { DetectorScore } from "../src/lib/writing-review/types";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.message ?? e}`); }
}

const okRes = (text: string) => ({
  ok: true, status: 200,
  json: async () => ({ content: text, aiScore: 12 }),
}) as any;

/** Captures request bodies, returns a fixed rewrite — or, when a
 *  function is given, a rewrite derived from each submitted text. */
const capture = (rewrite: string | ((submitted: string) => string)) => {
  const bodies: any[] = [];
  const fetcher = (async (_u: any, init: any) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    return okRes(typeof rewrite === "function" ? rewrite(body.text) : rewrite);
  }) as any;
  return { bodies, fetcher };
};

// Letter-only tokens — digit runs would count as "details" for the
// missing-facts guard and pollute these expansion assertions.
const words = (n: number, seed = "w") =>
  Array.from({ length: n }, (_, i) => `${seed}${String.fromCharCode(97 + (i % 26))}`).join(" ");

const score = (detector: DetectorScore["detector"], status: DetectorScore["status"], scorePercent?: number): DetectorScore =>
  ({ detector, status, scorePercent }) as DetectorScore;

async function main() {
  /* ---------- A. Ryne request settings (mode-aware per Ryne api-docs) ---------- */
  await check("titan payload OMITS settings — Ryne ignores them on premium modes", async () => {
    const { bodies, fetcher } = capture("rewritten text");
    await callRyneHumanizer({ text: "some text", mode: "titan", key: "k", regionalStyle: "US", fetcher });
    assert.equal(bodies[0].settings, undefined);
    assert.equal(bodies[0].humanizerMode, "titan");
  });
  await check("apex payload OMITS settings — titan/apex use their own fixed style", async () => {
    const { bodies, fetcher } = capture("rewritten text");
    await callRyneHumanizer({ text: "some text", mode: "apex", key: "k", regionalStyle: "US", fetcher });
    assert.equal(bodies[0].settings, undefined);
  });
  await check("balanced payload sends the tuned fidelity settings + valid regionalStyle enum", async () => {
    const { bodies, fetcher } = capture("rewritten text");
    await callRyneHumanizer({ text: "some text", mode: "balanced", key: "k", fetcher });
    const s = bodies[0].settings;
    assert.equal(s.creativityLevel, 45);
    assert.equal(s.contextualAwareness, 95);
    assert.equal(s.idiomFrequency, 15);
    assert.equal(s.academicLevel, "Graduate");
    assert.equal(s.formalityLevel, 75);
    assert.equal(s.lengthRatio, 0.98);
    assert.equal(s.maxLengthVariation, 5);
    assert.ok(["US", "UK", "AU", "General"].includes(s.regionalStyle));
    assert.equal(s.regionalStyle, "General"); // no country supplied
  });
  await check("balanced honors Step-2-style overrides (creativityLevel / lengthRatio / regionalStyle / writingDna)", async () => {
    const { bodies, fetcher } = capture("rewritten text");
    await callRyneHumanizer({
      text: "some text", mode: "balanced", key: "k",
      creativityLevel: 60, lengthRatio: 0.9, regionalStyle: "UK", writingDna: "dna-blob", fetcher,
    });
    const s = bodies[0].settings;
    assert.equal(s.creativityLevel, 60);
    assert.equal(s.lengthRatio, 0.9);
    assert.equal(s.regionalStyle, "UK");
    assert.equal(s.maxLengthVariation, 5); // the containment bound stays fixed
    assert.equal(bodies[0].writingDna, "dna-blob");
  });
  await check("humanizerSettings — null for premium modes, tuned set for balanced + pipeline fallback", () => {
    assert.equal(humanizerSettings("titan"), null);
    assert.equal(humanizerSettings("apex"), null);
    assert.equal(humanizerSettings("balanced").lengthRatio, 0.98);
    // normalizeRyneModel falls back to the default (balanced) for
    // unregistered ids — same fallback the rest of the pipeline applies.
    assert.equal(humanizerSettings("nova-x").lengthRatio, 0.98);
  });
  await check("regionalStyleForCountry — Ryne enum only: US/UK/AU/General", () => {
    for (const c of ["US", "USA", "United States", "United States of America"]) {
      assert.equal(regionalStyleForCountry(c), "US", c);
    }
    for (const c of ["UK", "United Kingdom", "England"]) {
      assert.equal(regionalStyleForCountry(c), "UK", c);
    }
    assert.equal(regionalStyleForCountry("Australia"), "AU");
    for (const c of ["Germany", "Canada", "", null, undefined]) {
      assert.equal(regionalStyleForCountry(c), "General", String(c));
    }
  });

  /* ---------- B. Word-count enforcement ---------- */
  await check("sectionIssues flags >12% expansion, tolerates ≤12%", () => {
    const section = { text: words(400, "a"), paragraphs: [words(400, "a")], words: 400 };
    const over = sectionIssues(section, words(460, "b"));           // +15%
    assert.ok(over.some(i => i.kind === "expansion"), JSON.stringify(over));
    const at = sectionIssues({ text: "", paragraphs: ["x"], words: 400 }, words(448, "b")); // +12% → allowed
    assert.ok(!at.some(i => i.kind === "expansion"), JSON.stringify(at));
    assert.equal(SECTION_GROWTH_MAX_SHARE, 0.12);
  });
  await check("a +32% document expansion surfaces a word-count notice and expansion warnings — with no extra paid retry", async () => {
    (globalThis as any).__MOCK_DB = {};
    const original = Array.from({ length: 5 }, (_, i) => words(200, `p${"abcde"[i]}`)).join("\n\n"); // 1,000 words
    // +32% on whatever section Ryne is asked to rewrite → ~1,320 total.
    // Original tokens are kept so only the expansion guard fires.
    const { bodies, fetcher } = capture((submitted) =>
      `${submitted} ${words(Math.ceil(submitted.trim().split(/\s+/).filter(Boolean).length * 0.32), "r")}`);
    const out = await runDocumentHumanize({
      content: original, versionId: "v1", mode: "titan", confirmPaid: true,
      operationId: randomUUID(), actorId: "cons-1", ids: { documentId: "doc" },
      fetcher,
    });
    assert.equal(out.kind, "OK");
    if (out.kind !== "OK") return;
    assert.ok(out.result.wordCountNotice, "expected wordCountNotice on +32% expansion");
    assert.match(out.result.wordCountNotice!, /over the 1,000-word original/);
    assert.ok(out.result.rewrittenWords > out.result.originalWords * (1 + SECTION_GROWTH_MAX_SHARE));
    assert.ok(
      out.result.corruptionWarnings.some(w => w.kind === "expansion"),
      "expected per-section expansion warnings",
    );
    const bodySections = out.result.sections.filter(s => s.kind === "BODY").length;
    assert.equal(bodies.length, bodySections, "expansion must not trigger a paid retry call");
    // titan carries no settings — containment on premium modes is the
    // section guard + notice, not a Ryne parameter.
    assert.ok(bodies.every(b => b.settings === undefined));
    // OpenAI never rewrites the draft — the result has no proofread fields.
    assert.ok(!("proofreadSkipped" in out.result) && !("proofreadStatus" in out.result));
  });
  await check("an in-budget expansion produces no notice", async () => {
    (globalThis as any).__MOCK_DB = {};
    const original = Array.from({ length: 5 }, (_, i) => words(200, `p${"abcde"[i]}`)).join("\n\n");
    const { fetcher } = capture((submitted) =>
      `${submitted} ${words(Math.ceil(submitted.trim().split(/\s+/).filter(Boolean).length * 0.025), "r")}`);
    const out = await runDocumentHumanize({
      content: original, versionId: "v1", mode: "balanced", confirmPaid: true,
      operationId: randomUUID(), actorId: "cons-1", ids: { documentId: "doc" },
      fetcher,
    });
    assert.equal(out.kind, "OK");
    if (out.kind !== "OK") return;
    assert.equal(out.result.wordCountNotice, undefined);
    assert.ok(!out.result.corruptionWarnings.some(w => w.kind === "expansion"));
  });

  /* ---------- C. Titan "!" artifacts ---------- */
  await check("neutralizeExclamations converts stray ! outside quotes, preserves quoted text", () => {
    assert.equal(
      neutralizeExclamations('Great result! Amazing!! She said "Wow!" and left.'),
      'Great result. Amazing. She said "Wow!" and left.',
    );
    assert.equal(neutralizeExclamations('He wrote “Brilliant!” in the margin.'), 'He wrote “Brilliant!” in the margin.');
    assert.equal(neutralizeExclamations("No marks."), "No marks.");
    // Never doubles punctuation — "!" after terminal ., ?, … drops
    // instead of leaving "..". Quoted "!" is untouched.
    assert.equal(neutralizeExclamations("Done.! Next?! Really…!"), "Done. Next? Really…");
    assert.ok(!neutralizeExclamations("A! B.! C?!! D!").includes(".."));
  });
  await check("document humanize sanitizes ! in body paragraphs", async () => {
    (globalThis as any).__MOCK_DB = {};
    const original = words(200, "p");
    const { fetcher } = capture(words(199, "r") + " Wow!");
    const out = await runDocumentHumanize({
      content: original, versionId: "v1", mode: "titan", confirmPaid: true,
      operationId: randomUUID(), actorId: "cons-1", ids: { documentId: "doc" },
      fetcher,
    });
    assert.equal(out.kind, "OK");
    if (out.kind !== "OK") return;
    assert.ok(!out.result.content.includes("!"), out.result.content.slice(0, 120));
  });

  /* ---------- D. Detection report card dedupe ---------- */
  await check("Ryne AI renders once — scored Beast Mode entry beats an unavailable Reilaa tile", () => {
    const cards = dedupeDetectorCards([
      score("RYNE_AI", "SCORED", 0),
      score("REILAA", "UNAVAILABLE"),
      score("GPTZERO", "SCORED", 22),
    ]);
    assert.equal(cards.filter(s => s.detector === "RYNE_AI" || s.detector === "REILAA").length, 1);
    assert.equal(cards.find(s => s.detector === "RYNE_AI" || s.detector === "REILAA")?.detector, "RYNE_AI");
    assert.equal(cards.length, 2);
  });
  await check("two scored Ryne-family entries collapse to Reilaa's dedicated check", () => {
    const cards = dedupeDetectorCards([score("RYNE_AI", "SCORED", 0), score("REILAA", "SCORED", 41)]);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].detector, "REILAA");
    assert.equal(cards[0].scorePercent, 41);
  });
  await check("unavailable Reilaa is kept when it is the only Ryne-family entry", () => {
    const cards = dedupeDetectorCards([score("REILAA", "UNAVAILABLE"), score("TURNITIN", "UNAVAILABLE")]);
    assert.equal(cards.length, 2); // Turnitin is a different label — never merged
  });
  await check("only real outcomes on working detectors render — no 'Not checked' pill/card anywhere", () => {
    const scores = [
      score("GPTZERO", "SCORED", 12),
      score("REILAA", "ERROR"),          // requested check failed — stays visible
      score("RYNE_AI", "PENDING"),       // "Ryne AI (Beast Mode) · Not checked" — hidden
      score("SURFER", "PENDING"),        // "Surfer · Not checked" — hidden
      score("TURNITIN", "PENDING"),
      score("QUILLBOT", "UNAVAILABLE"),
      score("ORIGINALITY", "NOT_CONNECTED"),
      { detector: "ZEROGPT", status: "NOT_CHECKED" } as any, // legacy stored status
    ];
    assert.deepEqual(scores.filter(detectorTileVisible).map(s => s.detector), ["GPTZERO", "REILAA"]);
    // PDF path: dedupe then filter — no "Not checked" rows beneath real cards.
    const pdfCards = dedupeDetectorCards(scores).filter(detectorTileVisible);
    assert.equal(pdfCards.length, 2);
    assert.ok(pdfCards.every(s => s.status === "SCORED" || s.status === "ERROR"));
  });
  await check("legacy saved reports with non-working detectors filter cleanly — even stored SCORED entries", () => {
    const legacy = [
      score("TURNITIN", "SCORED", 63),      // no API path — never render
      score("ORIGINALITY", "SCORED", 88),   // verified broken upstream
      score("QUILLBOT", "SCORED", 45),
      score("GPTZERO", "SCORED", 22),
      { detector: "PLAGSCAN", status: "SCORED", scorePercent: 10 } as any, // unknown legacy key
    ];
    assert.deepEqual(legacy.filter(detectorTileVisible).map(s => s.detector), ["GPTZERO"]);
    assert.deepEqual(dedupeDetectorCards(legacy).filter(detectorTileVisible).map(s => s.detector), ["GPTZERO"]);
  });
  await check("a checked-and-run Surfer (SCORED/ERROR) still renders — opt-in only, never when unrun", () => {
    assert.ok(detectorTileVisible(score("SURFER", "SCORED", 37)));
    assert.ok(detectorTileVisible(score("SURFER", "ERROR")));
    assert.ok(!detectorTileVisible(score("SURFER", "PENDING")));
    assert.ok(!detectorTileVisible(score("SURFER", "NOT_CONNECTED")));
  });
  await check("an error on a requested working detector stays visible", () => {
    const errored = {
      detector: "GPTZERO", status: "ERROR",
      error: { code: "INSUFFICIENT_CREDITS", message: "x" },
    } as any;
    assert.ok(detectorTileVisible(errored));
    assert.equal(detectorErrorLabel(errored), "Credits exhausted — contact admin");
  });

  /* ---------- D2. Fact-drop warnings ignore generic words ---------- */
  await check("missingDetails ignores generic nouns, casing and abbrev expansions; still catches real facts", () => {
    const orig = "I completed my UG in Business Marketing at a University in 2021 and joined Sigma Corp.";
    const rw = "I finished my undergraduate studies in business marketing at a university in 2021 and joined Sigma Corp.";
    assert.deepEqual(missingDetails(orig, rw), [], JSON.stringify(missingDetails(orig, rw)));
    assert.deepEqual(checkRewrite(orig, rw), { ok: true });
    const lost = missingDetails("I scored 8.96 with 132 credits at Sigma College in 2026.", "I did well across my program.");
    for (const t of ["8.96", "132", "Sigma", "2026"]) assert.ok(lost.includes(t), `${t} in ${JSON.stringify(lost)}`);
    assert.equal(checkRewrite("I scored 8.96 at Sigma College in 2026.", "I did well at college recently.").ok, false);
  });

  /* ---------- E. Detector error labels: counselor UI vs student PDF ---------- */
  await check("UI labels map error codes to actionable text; PDF stays neutral", () => {
    const withErr = (code: string): DetectorScore =>
      ({ detector: "GPTZERO", status: "ERROR", error: { code, message: "provider detail" } }) as any;
    assert.equal(detectorErrorLabel(withErr("INSUFFICIENT_CREDITS")), "Credits exhausted — contact admin");
    assert.equal(detectorErrorLabel(withErr("UPGRADE_REQUIRED")), "Plan upgrade required");
    assert.equal(detectorErrorLabel(withErr("FORBIDDEN")), "Provider access issue — contact admin");
    assert.equal(detectorErrorLabel(withErr("PROVIDER_ERROR")), "Provider error — retry");
    assert.equal(detectorErrorLabel(score("GPTZERO", "UNAVAILABLE")), "Not checked");
    assert.equal(detectorErrorLabel(score("GPTZERO", "SCORED", 12)), null);
    // Student-facing PDF: neutral copy, zero billing/internal wording.
    assert.equal(detectorCardStatusLabel(withErr("INSUFFICIENT_CREDITS")), "Temporarily unavailable");
    assert.equal(detectorCardStatusLabel(withErr("PROVIDER_ERROR")), "Temporarily unavailable");
    assert.equal(detectorCardStatusLabel(score("TURNITIN", "UNAVAILABLE")), "Not checked");
    for (const c of ["INSUFFICIENT_CREDITS", "UPGRADE_REQUIRED", "PROVIDER_ERROR"]) {
      assert.ok(!/credit|billing|plan|upgrade|ryne/i.test(detectorCardStatusLabel(withErr(c))), c);
    }
  });

  /* ---------- F. No post-humanize OpenAI rewrite ---------- */
  await check("document humanize returns Ryne output untouched — no OpenAI pass, no proofread fields", async () => {
    (globalThis as any).__MOCK_DB = {};
    const original = Array.from({ length: 5 }, (_, i) => words(200, `q${"abcde"[i]}`)).join("\n\n");
    const { fetcher, bodies } = capture((submitted) => `${submitted} cleanly`);
    const out = await runDocumentHumanize({
      content: original, versionId: "v1", mode: "apex", confirmPaid: true,
      operationId: randomUUID(), actorId: "cons-1", ids: { documentId: "doc" },
      fetcher,
    });
    assert.equal(out.kind, "OK");
    if (out.kind !== "OK") return;
    // The paid Ryne output is returned as-is (deterministic cleanup only).
    assert.ok(out.result.content.includes("cleanly"));
    assert.ok(!("proofreadStatus" in out.result));
    assert.ok(!("proofreadSkipped" in out.result));
    assert.ok(!("proofreadPatchesApplied" in out.result));
    assert.ok(bodies.length > 0); // every billed call hit Ryne — there is no second model
  });
  await check("balanced still carries fine-tune settings to the wire without any OpenAI pass", async () => {
    (globalThis as any).__MOCK_DB = {};
    const original = Array.from({ length: 5 }, (_, i) => words(200, `s${"abcde"[i]}`)).join("\n\n");
    const { fetcher, bodies } = capture((submitted) => submitted);
    const out = await runDocumentHumanize({
      content: original, versionId: "v1", mode: "balanced", confirmPaid: true,
      operationId: randomUUID(), actorId: "cons-1", ids: { documentId: "doc" },
      fetcher,
      fineTune: { strength: "standard", lengthLock: "standard", country: "US", useWritingDna: false },
    });
    assert.equal(out.kind, "OK");
    if (out.kind !== "OK") return;
    assert.ok(bodies.every(b => b.settings?.regionalStyle === "US"));
  });

  /* ---------- G. Date & tense lock ---------- */
  await check("dateTenseRule anchors on today and forbids past-end-date future tense", () => {
    const today = currentDateString();
    assert.match(today, /^\w+ \d{1,2}, \d{4}$/);
    const rule = dateTenseRule(today);
    assert.ok(rule.includes(`today is ${today}`));
    assert.ok(/past tense/i.test(rule));
    assert.ok(/NEVER future tense/i.test(rule));
    assert.ok(/awarded/i.test(rule));
  });
  await check("profiler SOP system prompt injects the live date + tense lock", () => {
    const sys = buildSystemPrompt(null, null, null);
    assert.ok(sys.includes("DATE & TENSE LOCK"));
    assert.ok(sys.includes(currentDateString()));
    assert.ok(/NEVER future tense/i.test(sys));
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main();
