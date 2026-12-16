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
delete process.env.OPENAI_API_KEY; // proofreader must stay NOT_CONFIGURED (fail-open)

import {
  callRyneHumanizer, humanizerSettings, neutralizeExclamations, regionalStyleForCountry,
} from "../src/lib/writing-review/rewrite";
import {
  runDocumentHumanize, sectionIssues, SECTION_GROWTH_MAX_SHARE,
} from "../src/lib/writing-review/document-humanizer";
import { dedupeDetectorCards } from "../src/lib/writing-review/report-pdf";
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
  /* ---------- A. Ryne request settings ---------- */
  await check("titan payload sends lengthRatio 0.92 + academic settings", async () => {
    const { bodies, fetcher } = capture("rewritten text");
    await callRyneHumanizer({ text: "some text", mode: "titan", key: "k", regionalStyle: "US", fetcher });
    const s = bodies[0].settings;
    assert.equal(s.lengthRatio, 0.92);
    assert.ok(s.maxLengthVariation <= 8);
    assert.equal(s.academicLevel, "Graduate");
    assert.equal(s.formalityLevel, 75);
    assert.equal(s.regionalStyle, "US");
  });
  await check("balanced payload sends lengthRatio 0.98, regionalStyle defaults to General", async () => {
    const { bodies, fetcher } = capture("rewritten text");
    await callRyneHumanizer({ text: "some text", mode: "balanced", key: "k", fetcher });
    const s = bodies[0].settings;
    assert.equal(s.lengthRatio, 0.98);
    assert.equal(s.maxLengthVariation, 5);
    assert.equal(s.regionalStyle, "General");
  });
  await check("humanizerSettings — apex behaves like titan; unknown ids fall back like the pipeline", () => {
    assert.equal(humanizerSettings("apex").lengthRatio, 0.92);
    assert.equal(humanizerSettings("balanced").lengthRatio, 0.98);
    // normalizeRyneModel falls back to the default (balanced) for
    // unregistered ids — same fallback the rest of the pipeline applies.
    assert.equal(humanizerSettings("nova-x").lengthRatio, 0.98);
  });
  await check("regionalStyleForCountry — US variants map to US, others General", () => {
    for (const c of ["US", "USA", "United States", "United States of America"]) {
      assert.equal(regionalStyleForCountry(c), "US", c);
    }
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
    assert.ok(bodies.every(b => b.settings?.lengthRatio === 0.92 && b.settings?.maxLengthVariation === 5));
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

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main();
