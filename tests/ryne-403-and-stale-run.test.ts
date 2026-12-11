/* Stale-run reaper + Ryne 401/403 classification & partial-billing tests.
 *
 * Run with the mysql2 mock preload (no database, no network):
 *   NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" \
 *     npx tsx tests/ryne-403-and-stale-run.test.ts
 *
 * Ryne calls go through the injected fetcher — no live credits spent. */
import assert from "node:assert/strict";
import { randomUUID } from "crypto";

process.env.RYNE_API_KEY = "test-key";
process.env.RYNE_PAID_CALLS_ENABLED = "1";
process.env.RYNE_UNVERIFIED_PRICE_CEILING_USD = "5.00";
delete process.env.RYNE_DAILY_BUDGET_USD;
delete process.env.RYNE_TOTAL_BUDGET_USD;

import { shouldReapStaleRun, STALE_RUN_REAP_MS } from "../src/lib/application/generation-recovery";
import { MAX_RUN_RECOVERIES, type GenerationRun } from "../src/lib/application/generation-lifecycle";
import { callRyneHumanizer, classifyRyneHttpError, FATAL_HUMANIZER_CODES } from "../src/lib/writing-review/rewrite";
import { runDocumentHumanize } from "../src/lib/writing-review/document-humanizer";
import { getOperationEvents, priceSpec } from "../src/lib/writing-review/spend-ledger";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.message ?? e}`); }
}

const run = (over: Partial<GenerationRun>): GenerationRun => ({
  id: randomUUID(), documentId: "doc-1", applicationId: "app-1", studentId: "stu-1",
  status: "RUNNING", currentStage: "writer", currentStageStartedAt: null,
  completedStages: 3, totalStages: 6,
  generationStartedAt: new Date(Date.now() - 30 * 60_000).toISOString(),
  lastHeartbeatAt: new Date(Date.now() - 30 * 60_000).toISOString(),
  cancelRequestedAt: null, cancelledAt: null, completedAt: null, failedAt: null,
  failureMessage: null, attemptSeq: 5, createdAt: new Date().toISOString(),
  providerResponseId: null, providerResponseStatus: null, providerStage: null,
  providerStartedAt: null, providerLastCheckedAt: null, providerModel: null,
  providerInputTokens: null, providerOutputTokens: null, providerReasoningTokens: null,
  providerCachedInputTokens: null, providerUsageStatus: null,
  providerErrorCode: null, providerIncompleteReason: null,
  stageFingerprint: null, recoveryCount: 0,
  ...over,
} as GenerationRun);

const okRes = (text: string) => ({
  ok: true, status: 200,
  json: async () => ({ content: text, aiScore: 80 }),
}) as any;
const errRes = (status: number, body: any) => ({
  ok: false, status,
  json: async () => body,
}) as any;

const paragraph = (seed: number, words = 120) =>
  Array.from({ length: words }, (_, i) => `w${seed}${i}`).join(" ");
const multiSectionDoc = (sections: number) =>
  Array.from({ length: sections * 2 }, (_, i) => paragraph(i, 210)).join("\n\n");

async function main() {
  /* ---------- A. stale-run reaper ---------- */
  await check("stale RUNNING run with exhausted recovery budget is reaped", () => {
    assert.equal(shouldReapStaleRun(run({ recoveryCount: MAX_RUN_RECOVERIES })), true);
  });
  await check("stale run under the recovery budget is NOT reaped (resumed instead)", () => {
    assert.equal(shouldReapStaleRun(run({ recoveryCount: MAX_RUN_RECOVERIES - 1 })), false);
  });
  await check("run stale < 15min is NOT reaped even when budget is spent", () => {
    assert.equal(shouldReapStaleRun(run({
      recoveryCount: 99,
      lastHeartbeatAt: new Date(Date.now() - 60_000).toISOString(),
    })), false);
  });
  await check("non-RUNNING statuses are never reaped", () => {
    for (const status of ["QUEUED", "RECOVERING", "COMPLETED", "FAILED", "CANCELLED", "CANCEL_REQUESTED"] as const) {
      assert.equal(shouldReapStaleRun(run({ status, recoveryCount: 99 })), false, status);
    }
  });

  /* ---------- B. Ryne error classification ---------- */
  await check("403 + coins message → INSUFFICIENT_CREDITS, not retryable", () => {
    const c = classifyRyneHttpError(403, { error_msg: "not enough API coins, please top up" });
    assert.equal(c.code, "INSUFFICIENT_CREDITS");
    assert.equal(c.retryable, false);
    assert.match(c.message, /prepaid API credits/i);
    assert.ok(FATAL_HUMANIZER_CODES.has(c.code));
  });
  await check("403 + REQUIRES_UPGRADE → UPGRADE_REQUIRED", () => {
    const c = classifyRyneHttpError(403, { error: true, code: "REQUIRES_UPGRADE" });
    assert.equal(c.code, "UPGRADE_REQUIRED");
    assert.equal(c.retryable, false);
  });
  await check("401 → AUTH_ERROR", () => {
    const c = classifyRyneHttpError(401, { error_msg: "invalid user" });
    assert.equal(c.code, "AUTH_ERROR");
    assert.equal(c.retryable, false);
  });
  await check("unrecognized 403 → FORBIDDEN, fatal, not retryable", () => {
    const c = classifyRyneHttpError(403, { error_msg: "access denied for this endpoint" });
    assert.equal(c.code, "FORBIDDEN");
    assert.equal(c.retryable, false);
    assert.ok(FATAL_HUMANIZER_CODES.has(c.code));
  });
  await check("500 → PROVIDER_ERROR, retryable", () => {
    const c = classifyRyneHttpError(500, { error_msg: "oops" });
    assert.equal(c.code, "PROVIDER_ERROR");
    assert.equal(c.retryable, true);
  });
  await check("callRyneHumanizer surfaces INSUFFICIENT_CREDITS from a 403 body", async () => {
    const call = await callRyneHumanizer({
      text: "hello world", mode: "balanced", key: "k",
      fetcher: async () => errRes(403, { error: true, error_msg: "insufficient api coins" }),
    });
    assert.equal(call.ok, false);
    if (!call.ok) assert.equal(call.code, "INSUFFICIENT_CREDITS");
  });

  /* ---------- B2. partial billing + abort-on-fatal ---------- */
  await check("403 on first section: refunded as PROVIDER_REJECTED, error message kept", async () => {
    const opId = randomUUID();
    let calls = 0;
    const out = await runDocumentHumanize({
      content: multiSectionDoc(2), versionId: randomUUID(), mode: "balanced",
      confirmPaid: true, operationId: opId, fetcher: async () => { calls++; return errRes(403, { error_msg: "insufficient api coins" }); },
      proofreader: async () => ({ blocks: [] } as any),
    });
    assert.equal(out.kind, "ERROR");
    if (out.kind === "ERROR") assert.match(out.message, /prepaid API credits/i);
    const evs = await getOperationEvents(opId);
    assert.equal(evs.length, 1);
    assert.equal(evs[0].status, "REFUNDED");
    assert.equal(evs[0].outcome, "PROVIDER_REJECTED");
  });

  await check("403 mid-document: settles partial spend for billed sections only", async () => {
    const opId = randomUUID();
    let calls = 0;
    const out = await runDocumentHumanize({
      content: multiSectionDoc(5), versionId: randomUUID(), mode: "titan",
      confirmPaid: true, operationId: opId,
      fetcher: async (_u: any, init: any) => {
        calls++;
        const sent = JSON.parse(init.body).text as string;
        return calls === 1 ? okRes(sent) : errRes(403, { error_msg: "insufficient api coins" });
      },
      proofreader: async () => ({ blocks: [] } as any),
    });
    assert.equal(out.kind, "ERROR");
    if (out.kind === "ERROR") {
      assert.match(out.message, /prepaid API credits/i);
      assert.match(out.message, /Stopped at section \d+ of \d+/);
      assert.match(out.message, /billed/i);
    }
    const evs = await getOperationEvents(opId);
    assert.equal(evs.length, 1);
    assert.equal(evs[0].status, "SETTLED");
    assert.match(evs[0].outcome ?? "", /^PARTIAL_INSUFFICIENT_CREDITS/);
    // One ~210-word section billed at titan's $0.0005/word.
    const spec = priceSpec("titan")!;
    assert.ok(Math.abs((evs[0].providerCostUsd ?? 0) - 210 * spec.unitPriceUsd!) < 1e-6,
      `providerCostUsd ${evs[0].providerCostUsd}`);
    // Abort-on-fatal: 5 sections, concurrency 3 — the first window plus
    // at most one raced dispatch; the tail is never sent.
    assert.ok(calls <= 4, `expected ≤4 calls, got ${calls}`);
  });

  await check("fatal failure aborts queued sibling sections (call count stays low)", async () => {
    const opId = randomUUID();
    let calls = 0;
    await runDocumentHumanize({
      content: multiSectionDoc(5), versionId: randomUUID(), mode: "balanced",
      confirmPaid: true, operationId: opId,
      fetcher: async (_u: any, init: any) => {
        calls++;
        const sent = JSON.parse(init.body).text as string;
        return calls === 1 ? okRes(sent) : errRes(401, { error_msg: "invalid key" });
      },
      proofreader: async () => ({ blocks: [] } as any),
    });
    assert.ok(calls <= 4, `expected ≤4 calls, got ${calls}`);
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
