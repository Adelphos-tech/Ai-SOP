/* Selective humanization + polish tests —
 * (1) spliceRange: exact offset replacement, punctuation preserved,
 *     undo restores, out-of-range rejected;
 * (2) flagged→paragraph mapping + checked/unlocked batch plan;
 * (3) rehumanize-paragraph accepts selections (min words, original-
 *     Context alias), books the ledger, stays Ryne-only;
 * (4) unchecked "Not checked" detector tiles hidden from pills /
 *     report / PDF while errored detectors stay;
 * (5) missingDetails / checkRewrite no longer false-positive on
 *     generic academic words, casing or abbrev expansions while
 *     still catching real dropped facts.
 *
 * Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" \
 *   npx tsx tests/selective-humanize.test.ts
 * All Ryne/OpenAI calls are stubbed — no live credits. */
import assert from "node:assert/strict";
import { randomUUID, createHash } from "crypto";
import { NextRequest } from "next/server";

process.env.RYNE_API_KEY = "test-key";
process.env.RYNE_PAID_CALLS_ENABLED = "1";
process.env.RYNE_UNVERIFIED_PRICE_CEILING_USD = "5.00";
delete process.env.OPENAI_API_KEY;

import {
  spliceRange, paragraphHasFlag, flaggedParagraphIndexes, planSelectiveHumanize,
  splitUiParagraphs, SELECTION_HINT_WORDS, PASSAGE_MIN_WORDS,
} from "../src/lib/writing-review/selective-humanize";
import { missingDetails } from "../src/lib/writing-review/document-structure";
import { checkRewrite } from "../src/lib/writing-review/fix-batch";
import { detectorTileVisible } from "../src/lib/writing-review/detectors";
import { dedupeDetectorCards } from "../src/lib/writing-review/report-pdf";
import {
  validateRehumanizeInput, rehumanizeParagraph, RehumanizeInputError,
} from "../src/lib/writing-review/rehumanize-paragraph";
import { POST as rehumanizeRoute } from "../src/app/api/writing-review/rehumanize-paragraph/route";
import type { DetectorScore } from "../src/lib/writing-review/types";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.message ?? e}`); }
}

const now = Date.now();
const COUNSELOR = { id: "c-sel", email: "sel@dvivid.test", name: "Sel Counselor", role: "CONSULTANT", organization_id: null, is_active: 1 };
const TOKEN = "f".repeat(64);
function seedDb() {
  (globalThis as any).__MOCK_DB = {
    consultants: { [COUNSELOR.id]: { ...COUNSELOR, password_hash: "x", created_at: new Date(), updated_at: new Date() } },
    sessionRows: {
      [createHash("sha256").update(TOKEN).digest("hex")]: {
        session_id: "sess-sel", expires_at: new Date(now + 3600_000),
        consultant_id: COUNSELOR.id, email: COUNSELOR.email, name: COUNSELOR.name,
        role: COUNSELOR.role, organization_id: null, is_active: 1,
      },
    },
  };
}
const authed = { cookie: `dvivid_session=${TOKEN}`, "Content-Type": "application/json" };
const rhReq = (init: RequestInit = {}) => new NextRequest("http://localhost/api/writing-review/rehumanize-paragraph", init);

const score = (detector: string, status: string, scorePercent?: number): DetectorScore =>
  ({ detector, status, scorePercent } as DetectorScore);

const spyFetch = (rewrite: (body: any) => any) => {
  const calls: Array<{ url: string; body: any }> = [];
  const f = (async (u: any, init: any) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(u), body });
    return { ok: true, status: 200, json: async () => ({ content: rewrite(body), aiScore: 7 }) } as any;
  }) as any;
  return { calls, f };
};

async function main() {
  /* ---------- A. spliceRange — the selection splice helper ---------- */
  await check("spliceRange replaces exact offsets and preserves surrounding punctuation", () => {
    const p = "I completed my UG at UCW, then joined Sigma Corp in 2021. It taught me a lot.";
    const sel = "then joined Sigma Corp in 2021.";
    const start = p.indexOf(sel);
    const out = spliceRange(p, start, start + sel.length, "and went on to work at Sigma Corp in 2021.");
    assert.equal(out, "I completed my UG at UCW, and went on to work at Sigma Corp in 2021. It taught me a lot.");
    // Leading/trailing spaces inside the selection boundary survive.
    const out2 = spliceRange("aa [bb] cc", 4, 6, "XX");
    assert.equal(out2, "aa [XX] cc");
  });
  await check("spliceRange fails closed on out-of-range / inverted / fractional offsets", () => {
    assert.equal(spliceRange("abc", -1, 2, "x"), null);
    assert.equal(spliceRange("abc", 1, 0, "x"), null);
    assert.equal(spliceRange("abc", 0, 4, "x"), null);
    assert.equal(spliceRange("abc", 0.5, 2, "x"), null);
    assert.equal(spliceRange("abc", 0, 3, ""), ""); // whole-range replace is legal
  });
  await check("undo: splicing the prior text back restores the paragraph exactly", () => {
    const p = "First sentence stays. The robotic middle sentence goes. Last stays too.";
    const span = "The robotic middle sentence goes.";
    const s = p.indexOf(span);
    const rw = spliceRange(p, s, s + span.length, "A natural middle appeared.");
    assert.ok(rw && rw.includes("natural middle"));
    const undone = spliceRange(rw!, s, s + "A natural middle appeared.".length, span);
    assert.equal(undone, p);
  });

  /* ---------- B. flagged mapping + selective batch plan ---------- */
  await check("flaggedParagraphIndexes maps detector sentences onto paragraph indices", () => {
    const paras = splitUiParagraphs("Alpha paragraph one.\n\nBeta has a robotic sentence.\n\nGamma clean.");
    const idx = flaggedParagraphIndexes(paras, [
      { text: "Beta has a robotic sentence." },
      { text: "not present anywhere" },
      { text: "Beta  has  a  robotic  sentence." }, // whitespace drift still matches
    ]);
    assert.deepEqual([...idx], [1]);
    assert.equal(paragraphHasFlag(paras[1], "Beta has a robotic sentence."), true);
    assert.equal(paragraphHasFlag(paras[0], "Beta has a robotic sentence."), false);
    assert.equal(paragraphHasFlag(paras[0], ""), false);
  });
  await check("planSelectiveHumanize sends only checked+unlocked paragraphs — starting from Original keeps the rest verbatim", () => {
    const orig = splitUiParagraphs("P0 original\n\nP1 flagged\n\nP2 original\n\nP3 flagged");
    const checked = new Set([1, 2, 3]);
    const locked = new Set([3]);
    const plan = planSelectiveHumanize(orig, checked, locked);
    assert.deepEqual(plan, [1, 2]); // 0 unchecked, 3 locked
    // Applying rewrites only at planned indices leaves others identical.
    const next = [...orig];
    for (const i of plan) next[i] = `RW${i}`;
    assert.equal(next[0], orig[0]);
    assert.equal(next[3], orig[3]);
    assert.equal(next[1], "RW1");
    assert.equal(next[2], "RW2");
    assert.deepEqual(planSelectiveHumanize(orig, [], locked), []);
    assert.deepEqual(planSelectiveHumanize(orig, new Set([9, -1]), locked), []); // out of range dropped
  });
  await check("selection hint threshold exported for the <35-word nudge", () => {
    assert.equal(SELECTION_HINT_WORDS, 35);
    assert.equal(PASSAGE_MIN_WORDS, 3);
  });

  /* ---------- C. rehumanize accepts selections, books ledger ---------- */
  await check("validateRehumanizeInput: selection min-words, originalContext alias, mode strictness", () => {
    assert.throws(() => validateRehumanizeInput({ paragraphText: "two words", mode: "balanced", operationId: randomUUID() }), /at least 3 words/);
    assert.throws(() => validateRehumanizeInput({ paragraphText: "enough words in here", mode: "turbo", operationId: randomUUID() }), /mode/);
    const ok = validateRehumanizeInput({
      paragraphText: " a robotic selected span ",
      originalContext: "the ORIGINAL paragraph with 2026 and Sigma",
      mode: "apex", operationId: randomUUID(),
    });
    assert.equal(ok.mode, "apex");
    assert.equal(ok.originalParagraph, "the ORIGINAL paragraph with 2026 and Sigma");
    // originalParagraph still accepted for back-compat.
    const bc = validateRehumanizeInput({
      paragraphText: "another selected span", originalParagraph: "orig", mode: "titan", operationId: randomUUID(),
    });
    assert.equal(bc.originalParagraph, "orig");
  });
  await check("selection re-humanize: Ryne-only call, balanced settings+preserveKeywords, ledgered, safety included", async () => {
    (globalThis as any).__MOCK_DB = {};
    const openAiCalls: string[] = [];
    const spy = spyFetch(b => {
      if (!/supernova/i.test(String(b.url ?? ""))) openAiCalls.push(String(b.url));
      return "a more natural selected span with Sigma in 2026";
    });
    const out = await rehumanizeParagraph(validateRehumanizeInput({
      paragraphText: "a robotic selected span",
      originalContext: "a robotic selected span about Sigma in 2026",
      mode: "balanced", fineTune: { strength: "strong", country: "Canada" },
      operationId: randomUUID(), applicationId: "app-1",
    }, { actorId: "c-1", ids: { documentId: "doc", applicationId: "app-1" }, fetcher: spy.f }));
    assert.equal(out.kind, "OK");
    if (out.kind !== "OK") return;
    assert.equal(out.result.rewrittenText, "a more natural selected span with Sigma in 2026");
    assert.equal(out.result.rewrittenParagraph, out.result.rewrittenText);
    assert.ok(out.result.safety && typeof out.result.safety.ok === "boolean");
    const sent = spy.calls[0].body;
    assert.equal(sent.humanizerMode, "balanced");
    assert.equal(sent.text, "a robotic selected span");
    assert.equal(sent.settings.creativityLevel, 65);
    assert.ok(sent.settings.preserveKeywords.includes("2026"));
    assert.ok(sent.settings.preserveKeywords.includes("Sigma"));
    assert.ok(spy.calls.every(c => /supernova/i.test(c.url)), "only Ryne endpoints called");
    assert.equal(Object.keys((globalThis as any).__MOCK_DB.spendEvents ?? {}).length, 1, "one ledger event");
  });
  await check("rehumanize route: selection 200 via fetch stub; 401 unauth; 400 on too-short span", async () => {
    seedDb();
    const unauth = await rehumanizeRoute(rhReq({ method: "POST", body: JSON.stringify({ paragraphText: "select these words", mode: "balanced", operationId: randomUUID() }) }));
    assert.equal(unauth.status, 401);
    const short = await rehumanizeRoute(rhReq({
      method: "POST", headers: authed,
      body: JSON.stringify({ paragraphText: "tiny bit", mode: "balanced", operationId: randomUUID() }),
    }));
    assert.equal(short.status, 400);
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = (async () => new Response(JSON.stringify({ content: "rewritten selected span" }), { status: 200 })) as any;
    try {
      const res = await rehumanizeRoute(rhReq({
        method: "POST", headers: authed,
        body: JSON.stringify({
          paragraphText: "select these words", originalContext: "select these words carefully",
          mode: "titan", operationId: randomUUID(), applicationId: "app-1", documentId: "doc-1",
        }),
      }));
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.rewrittenText, "rewritten selected span");
      assert.equal(data.mode, "titan");
      assert.equal(Object.keys((globalThis as any).__MOCK_DB.spendEvents ?? {}).length, 1);
    } finally { globalThis.fetch = origFetch; }
  });

  /* ---------- D. unchecked/non-working detector tiles hidden ---------- */
  await check("only SCORED/ERROR on working detectors render — no 'Not checked' pill/card anywhere", () => {
    const scores = [
      score("GPTZERO", "SCORED", 12),
      score("REILAA", "ERROR"),
      score("RYNE_AI", "PENDING"),       // Beast Mode "Not checked" — hidden
      score("SURFER", "PENDING"),        // unchecked opt-in — hidden
      score("TURNITIN", "PENDING"),
      score("QUILLBOT", "UNAVAILABLE"),
      score("ORIGINALITY", "NOT_CONNECTED"),
      score("SURFER", "NOT_CONNECTED"),
    ];
    assert.deepEqual(scores.filter(detectorTileVisible).map(s => s.detector), ["GPTZERO", "REILAA"]);
    const pdfCards = dedupeDetectorCards(scores).filter(detectorTileVisible);
    assert.equal(pdfCards.length, 2);
    assert.ok(pdfCards.every(s => s.status === "SCORED" || s.status === "ERROR"));
    // Legacy reports: stored SCORED non-working detectors + unknown keys drop cleanly.
    const legacy = [score("TURNITIN", "SCORED", 63), score("ORIGINALITY", "SCORED", 88), score("QUILLBOT", "SCORED", 45)];
    assert.deepEqual(legacy.filter(detectorTileVisible), []);
    // A checked-and-run Surfer or a Beast Mode score still renders.
    assert.ok(detectorTileVisible(score("SURFER", "SCORED", 37)));
    assert.ok(detectorTileVisible(score("RYNE_AI", "SCORED", 4)));
    // Errored requested detectors remain visible — "Credits exhausted" is real signal.
    assert.ok(detectorTileVisible(score("GPTZERO", "ERROR")));
  });

  /* ---------- E. missingDetails / checkRewrite false-positive fix ---------- */
  await check("generic academic words, casing and abbrev expansions no longer flag", () => {
    const orig = "I completed my UG in Business Marketing at a University in 2021 and joined Sigma Corp.";
    const rw = "I finished my undergraduate studies in business marketing at a university in 2021 and joined Sigma Corp.";
    assert.deepEqual(missingDetails(orig, rw), [], JSON.stringify(missingDetails(orig, rw)));
    assert.deepEqual(checkRewrite(orig, rw), { ok: true });
    // Masters → master's is the same fact.
    assert.deepEqual(checkRewrite("I am pursuing my Masters degree.", "I am pursuing my master's degree."), { ok: true });
    // AI → artificial intelligence expansion.
    assert.deepEqual(checkRewrite("I studied AI systems at UCW.", "I studied artificial intelligence systems at UCW."), { ok: true });
  });
  await check("genuinely dropped facts still flag — numbers, years, specific names", () => {
    const orig = "I scored a CGPA of 8.96 with 132 credits at Sigma College in 2026.";
    const rw = "I performed strongly across my programme at college recently.";
    const missing = missingDetails(orig, rw);
    for (const t of ["8.96", "132", "Sigma", "2026"]) assert.ok(missing.includes(t), `${t} missing from ${JSON.stringify(missing)}`);
    const chk = checkRewrite(orig, rw);
    assert.equal(chk.ok, false);
    if (!chk.ok) assert.match(chk.reason, /dropped details/);
    // UCW dropped entirely → still caught.
    assert.ok(!checkRewrite("I studied CS at UCW.", "I studied computer science elsewhere.").ok);
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
