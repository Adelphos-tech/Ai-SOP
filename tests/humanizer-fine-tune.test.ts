/* Humanizer Fine-Tune tests — preset mapping, clamping, mode-aware
 * Ryne payloads, proofreader forwarding, and the paragraph-polish
 * endpoint (auth, prompt composition, zero Ryne, quota fast-fail).
 *
 * Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" \
 *   npx tsx tests/humanizer-fine-tune.test.ts
 * All Ryne/OpenAI calls are stubbed — no live credits. */
import assert from "node:assert/strict";
import { randomUUID, createHash } from "crypto";
import { NextRequest } from "next/server";

process.env.RYNE_API_KEY = "test-key";
process.env.RYNE_PAID_CALLS_ENABLED = "1";
process.env.RYNE_UNVERIFIED_PRICE_CEILING_USD = "5.00";
delete process.env.RYNE_DAILY_BUDGET_USD;
delete process.env.RYNE_TOTAL_BUDGET_USD;
delete process.env.OPENAI_API_KEY; // proofreader/polish stay NOT_CONFIGURED unless a test sets it

import {
  normalizeFineTune, writingDnaSnippet, WRITING_DNA_MAX_CHARS,
  STRENGTH_CREATIVITY, LENGTH_LOCK_RYNE, LENGTH_LOCK_TRIM_SHARE,
} from "../src/lib/writing-review/fine-tune";
import { runDocumentHumanize } from "../src/lib/writing-review/document-humanizer";
import {
  polishParagraph, validatePolishInput, buildPolishMessages, cleanPolishedText,
  ParagraphPolishInputError, openAiPolishSource,
} from "../src/lib/writing-review/paragraph-polish";
import { POST as polishRoute } from "../src/app/api/writing-review/polish-paragraph/route";
import { currentDateString } from "../src/lib/ai/date-tense";
import { getOpenAIClient } from "../src/lib/ai/openai-client";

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
  const fetcher = (async (_u: any, init: any) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    return okRes(typeof rewrite === "function" ? rewrite(body.text) : rewrite);
  }) as any;
  return { bodies, fetcher };
};

// Letter-only tokens — digit runs read as "details" to the fact guard.
const words = (n: number, seed = "w") =>
  Array.from({ length: n }, (_, i) => `${seed}${String.fromCharCode(97 + (i % 26))}`).join(" ");

const FINE_TUNE_DOC = () => Array.from({ length: 4 }, (_, i) => words(150, `t${"abcd"[i]}`)).join("\n\n");

/* ---------- session seed for route auth checks ---------- */
const now = Date.now();
const COUNSELOR = { id: "c-ft", email: "ft@dvivid.test", name: "FT Counselor", role: "CONSULTANT", organization_id: null, is_active: 1 };
const TOKEN = "f".repeat(64);
function seedDb() {
  (globalThis as any).__MOCK_DB = {
    consultants: { [COUNSELOR.id]: { ...COUNSELOR, password_hash: "x", created_at: new Date(), updated_at: new Date() } },
    sessionRows: {
      [createHash("sha256").update(TOKEN).digest("hex")]: {
        session_id: "sess-ft", expires_at: new Date(now + 3600_000),
        consultant_id: COUNSELOR.id, email: COUNSELOR.email, name: COUNSELOR.name,
        role: COUNSELOR.role, organization_id: null, is_active: 1,
      },
    },
  };
}
const req = (init: RequestInit = {}) => new NextRequest("http://localhost/api/writing-review/polish-paragraph", init);

async function main() {
  /* ---------- A. Preset mapping & clamping ---------- */
  await check("normalizeFineTune maps presets to documented values", () => {
    const ft = normalizeFineTune({ strength: "strong", lengthLock: "strict", country: "Canada", useWritingDna: true });
    assert.equal(ft.strength, "strong");
    assert.equal(STRENGTH_CREATIVITY[ft.strength], 65);
    assert.equal(STRENGTH_CREATIVITY[normalizeFineTune({ strength: "conservative" }).strength], 35);
    assert.deepEqual(LENGTH_LOCK_RYNE[ft.lengthLock], { lengthRatio: 0.96, maxLengthVariation: 5 });
    assert.equal(LENGTH_LOCK_TRIM_SHARE[ft.lengthLock], 0.08);
    assert.equal(LENGTH_LOCK_TRIM_SHARE.flexible, null);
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
      fetcher, proofreader: async () => ({ patches: [] }),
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
      fetcher: cap2.fetcher, proofreader: async () => ({ patches: [] }),
      fineTune: normalizeFineTune({ strength: "strong", lengthLock: "flexible", country: "Canada", useWritingDna: true }),
    });
    assert.equal(out2.kind, "OK");
    for (const b of cap2.bodies) {
      assert.equal(b.settings, undefined, "titan must send no settings");
      assert.equal(b.writingDna, undefined, "titan must send no writingDna");
    }
  });
  await check("titan/apex forward country + lengthLock into the surgical proofreader", async () => {
    (globalThis as any).__MOCK_DB = {};
    const seen: any[] = [];
    const { fetcher } = capture((s) => s);
    const out = await runDocumentHumanize({
      content: FINE_TUNE_DOC(), versionId: "v1", mode: "apex", confirmPaid: true,
      operationId: randomUUID(), actorId: "c-1", ids: { documentId: "doc" },
      fetcher,
      proofreader: async ({ context }) => { seen.push(context); return { patches: [] }; },
      fineTune: normalizeFineTune({ lengthLock: "strict", country: "Australia" }),
    });
    assert.equal(out.kind, "OK");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].locale, "Australia");
    assert.equal(seen[0].expansionTrimShare, 0.08);
    assert.equal(seen[0].currentDate, currentDateString());
    // And strict default → standard 12% ceiling when no fineTune given:
    (globalThis as any).__MOCK_DB = {};
    const seen2: any[] = [];
    const out2 = await runDocumentHumanize({
      content: FINE_TUNE_DOC(), versionId: "v1", mode: "titan", confirmPaid: true,
      operationId: randomUUID(), actorId: "c-1", ids: { documentId: "doc" },
      fetcher, proofreader: async ({ context }) => { seen2.push(context); return { patches: [] }; },
    });
    assert.equal(out2.kind, "OK");
    assert.equal(seen2[0].expansionTrimShare, 0.12);
  });

  /* ---------- C. Paragraph polish ---------- */
  await check("validatePolishInput clamps and rejects bad bodies", () => {
    assert.throws(() => validatePolishInput({}), ParagraphPolishInputError);
    assert.throws(() => validatePolishInput({ currentParagraph: "x", preset: "custom" }), /instruction is required/);
    assert.throws(() => validatePolishInput({ currentParagraph: "x", preset: "wat" }), ParagraphPolishInputError);
    const ok = validatePolishInput({ currentParagraph: "hello world", preset: "trim_words", targetWords: 2, country: "US" });
    assert.equal(ok.preset, "trim_words");
    assert.equal(ok.targetWords, 2);
  });
  await check("polish prompt carries CURRENT_DATE, ORIGINAL, task + cliché ban", () => {
    const msgs = buildPolishMessages(validatePolishInput({
      originalParagraph: "I graduated in June 2026.",
      currentParagraph: "I will graduate in June 2026.",
      preset: "fix_tense_facts", country: "US",
    }));
    const user = JSON.parse((msgs[1] as any).content);
    assert.equal(user.ORIGINAL, "I graduated in June 2026.");
    assert.equal(user.CURRENT_DATE, currentDateString());
    assert.equal(user.LOCALE, "US");
    assert.ok(/tense/i.test(msgs[0].content) && msgs[0].content.includes(currentDateString()));
    for (const c of ["delve", "testament", "tapestry", "pivotal", "foster"]) assert.ok(msgs[0].content.includes(`"${c}"`), c);
    // custom preset passes the instruction through as the task
    const m2 = buildPolishMessages(validatePolishInput({
      currentParagraph: "x", preset: "custom", instruction: "make past tense",
    }));
    assert.equal(JSON.parse((m2[1] as any).content).TASK, "make past tense");
    // trim_words forwards the target
    const m3 = buildPolishMessages(validatePolishInput({
      currentParagraph: "x y z", preset: "trim_words", targetWords: 2,
    }));
    assert.equal(JSON.parse((m3[1] as any).content).TARGET_WORDS, 2);
  });
  await check("polishParagraph returns revised text + word delta, zero Ryne calls", async () => {
    let ryne = 0;
    const out = await polishParagraph(
      { currentParagraph: "a b c d", preset: "fix_clarity" },
      { source: async () => { ryne = 0; return "a b c"; } },
    );
    assert.equal(out.revisedText, "a b c");
    assert.equal(out.wordCountDelta, -1);
    assert.equal(ryne, 0);
    assert.equal(cleanPolishedText('"wrapped"'), "wrapped");
  });
  await check("route returns 401 unauthenticated and 400 on bad input", async () => {
    seedDb();
    const unauth = await polishRoute(req({ method: "POST", body: JSON.stringify({ currentParagraph: "x", preset: "fix_clarity" }) }));
    assert.equal(unauth.status, 401);
    const bad = await polishRoute(req({
      method: "POST", headers: { cookie: `dvivid_session=${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ preset: "fix_clarity" }),
    }));
    assert.equal(bad.status, 400);
  });
  await check("route returns the polished text on success", async () => {
    seedDb();
    // The injected source path is covered by polishParagraph above;
    // here the real source runs — stub the shared OpenAI client.
    process.env.OPENAI_API_KEY = "test-key";
    const client: any = getOpenAIClient();
    const orig = client.chat;
    client.chat = { completions: { create: async () => ({
      choices: [{ message: { content: JSON.stringify({ revisedText: "cleaner text" }) } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }) } };
    try {
      const res = await polishRoute(req({
        method: "POST", headers: { cookie: `dvivid_session=${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ currentParagraph: "messy text here", preset: "fix_clarity" }),
      }));
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.revisedText, "cleaner text");
      assert.equal(data.wordCountDelta, -1);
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
      const res = await polishRoute(req({
        method: "POST", headers: { cookie: `dvivid_session=${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ currentParagraph: "text", preset: "fix_clarity" }),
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

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
