/* Humanizer Fine-Tune tests — preset mapping, clamping, mode-aware
 * Ryne payloads, and the guarantee that document humanization never
 * calls OpenAI to rewrite text (the QA advisor is strictly
 * read-only advice).
 *
 * Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" \
 *   npx tsx tests/humanizer-fine-tune.test.ts
 * All Ryne calls are stubbed — no live credits. */
import assert from "node:assert/strict";
import { randomUUID } from "crypto";

process.env.RYNE_API_KEY = "test-key";
process.env.RYNE_PAID_CALLS_ENABLED = "1";
process.env.RYNE_UNVERIFIED_PRICE_CEILING_USD = "5.00";
delete process.env.RYNE_DAILY_BUDGET_USD;
delete process.env.RYNE_TOTAL_BUDGET_USD;
delete process.env.OPENAI_API_KEY; // no OpenAI path may exist in humanization

import {
  normalizeFineTune, writingDnaSnippet, WRITING_DNA_MAX_CHARS,
  STRENGTH_CREATIVITY, LENGTH_LOCK_RYNE,
} from "../src/lib/writing-review/fine-tune";
import { runDocumentHumanize } from "../src/lib/writing-review/document-humanizer";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.message ?? e}`); }
}

const okRes = (text: string) => ({
  ok: true, status: 200,
  json: async () => ({ content: text, aiScore: 12 }),
}) as any;

const capture = (rewrite: string | ((submitted: string) => string)) => {
  const bodies: any[] = [];
  const urls: string[] = [];
  const fetcher = (async (u: any, init: any) => {
    urls.push(String(u));
    const body = JSON.parse(init.body);
    bodies.push(body);
    return okRes(typeof rewrite === "function" ? rewrite(body.text) : rewrite);
  }) as any;
  return { bodies, urls, fetcher };
};

// Letter-only tokens — digit runs read as "details" to the fact guard.
const words = (n: number, seed = "w") =>
  Array.from({ length: n }, (_, i) => `${seed}${String.fromCharCode(97 + (i % 26))}`).join(" ");

const FINE_TUNE_DOC = () => Array.from({ length: 4 }, (_, i) => words(150, `t${"abcd"[i]}`)).join("\n\n");

async function main() {
  /* ---------- A. Preset mapping & clamping ---------- */
  await check("normalizeFineTune maps presets to documented values", () => {
    const ft = normalizeFineTune({ strength: "strong", lengthLock: "strict", country: "Canada", useWritingDna: true });
    assert.equal(ft.strength, "strong");
    assert.equal(STRENGTH_CREATIVITY[ft.strength], 65);
    assert.equal(STRENGTH_CREATIVITY[normalizeFineTune({ strength: "conservative" }).strength], 35);
    assert.deepEqual(LENGTH_LOCK_RYNE[ft.lengthLock], { lengthRatio: 0.96, maxLengthVariation: 5 });
    assert.equal(LENGTH_LOCK_RYNE.flexible.maxLengthVariation, 15);
    assert.equal(ft.country, "Canada");
    assert.equal(ft.useWritingDna, true);
  });
  await check("normalizeFineTune clamps unknown input to defaults", () => {
    assert.deepEqual(normalizeFineTune(null), { strength: "standard", lengthLock: "standard", country: undefined, useWritingDna: false });
    assert.deepEqual(normalizeFineTune({ strength: "turbo", lengthLock: "loose", country: 42, useWritingDna: "yes" }),
      { strength: "standard", lengthLock: "standard", country: undefined, useWritingDna: false });
    assert.equal(normalizeFineTune({}, { country: "US" }).country, "US");
    assert.equal(normalizeFineTune({ country: "UK" }, { country: "US" }).country, "UK");
  });
  await check("writingDnaSnippet caps and sanitizes; empty input omits", () => {
    assert.equal(writingDnaSnippet("a\n\nb   c").length > 0 && !/\n/.test(writingDnaSnippet("a\n\nb")!), true);
    assert.equal(writingDnaSnippet("x".repeat(5_000))!.length, WRITING_DNA_MAX_CHARS);
    assert.equal(writingDnaSnippet("   "), undefined);
    assert.equal(writingDnaSnippet(null), undefined);
  });

  /* ---------- B. Mode-aware payloads ---------- */
  await check("balanced receives mapped settings + writingDna; titan omits settings entirely", async () => {
    (globalThis as any).__MOCK_DB = {};
    const { bodies, fetcher } = capture((submitted) => submitted);
    const out = await runDocumentHumanize({
      content: FINE_TUNE_DOC(), versionId: "v1", mode: "balanced", confirmPaid: true,
      operationId: randomUUID(), actorId: "c-1", ids: { documentId: "doc" },
      fetcher,
      fineTune: normalizeFineTune({ strength: "conservative", lengthLock: "strict", country: "UK", useWritingDna: true }),
    });
    assert.equal(out.kind, "OK");
    for (const b of bodies) {
      assert.equal(b.settings.creativityLevel, 35);
      assert.equal(b.settings.lengthRatio, 0.96);
      assert.equal(b.settings.maxLengthVariation, 5);
      assert.equal(b.settings.regionalStyle, "UK");
      assert.ok(b.writingDna?.length > 0, "writingDna present on balanced");
    }

    (globalThis as any).__MOCK_DB = {};
    const cap2 = capture((s) => s);
    const out2 = await runDocumentHumanize({
      content: FINE_TUNE_DOC(), versionId: "v1", mode: "titan", confirmPaid: true,
      operationId: randomUUID(), actorId: "c-1", ids: { documentId: "doc" },
      fetcher: cap2.fetcher,
      fineTune: normalizeFineTune({ strength: "strong", lengthLock: "flexible", country: "Canada", useWritingDna: true }),
    });
    assert.equal(out2.kind, "OK");
    for (const b of cap2.bodies) {
      assert.equal(b.settings, undefined, "titan must send no settings");
      assert.equal(b.writingDna, undefined, "titan must send no writingDna");
    }
  });

  /* ---------- C. OpenAI never rewrites humanized text ---------- */
  await check("runDocumentHumanize returns pure Ryne output — zero OpenAI calls, deterministic cleanup only", async () => {
    (globalThis as any).__MOCK_DB = {};
    const cap = capture((submitted) => `${submitted} !`);
    const out = await runDocumentHumanize({
      content: FINE_TUNE_DOC(), versionId: "v1", mode: "apex", confirmPaid: true,
      operationId: randomUUID(), actorId: "c-1", ids: { documentId: "doc" },
      fetcher: cap.fetcher,
    });
    assert.equal(out.kind, "OK");
    if (out.kind !== "OK") return;
    // Every dispatched call went to Ryne's humanizer endpoint — there
    // is no second-model pass at all.
    assert.ok(cap.urls.length > 0);
    assert.ok(cap.urls.every(u => /ryne|humanizer|supernova/i.test(u)), cap.urls.join(", "));
    // Content = exactly what Ryne returned, minus deterministic
    // punctuation/whitespace cleanup (the appended "!" is neutralized).
    assert.ok(!out.result.content.includes("!"), out.result.content.slice(0, 120));
    // No proofread fields — OpenAI has no post-humanize rewrite path.
    assert.ok(!("proofreadStatus" in out.result));
    assert.ok(!("proofreadSkipped" in out.result));
    assert.ok(!("proofreadPatchesApplied" in out.result));
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
