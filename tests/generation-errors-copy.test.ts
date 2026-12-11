/* generation-errors-copy.test.ts — guarantees every normalized error
 * shown to a consultant follows the copy standard: plain language, no
 * technical tokens, a concrete next action.
 *
 * Run: npx tsx tests/generation-errors-copy.test.ts
 */
import assert from "node:assert/strict";
import { classifyGenerationError } from "../src/lib/application/generation-errors";

let pass = 0, fail = 0;
function check(name: string, fn: () => void) {
  try { fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e.message}`); }
}

// Every raw internal error string the pipeline can produce.
const RAW_ERRORS = [
  "STAGE_TIMEOUT:writer",
  "STAGE_TIMEOUT:languageCalibrator",
  "GENERATION_TIME_LIMIT",
  "GENERATION_STATE_PERSISTENCE_FAILED",
  "GENERATION_CHECKPOINT_PERSISTENCE_FAILED",
  "SCHEMA_MIGRATION_REQUIRED",
  "RUN_SUPERSEDED",
  "GENERATION_SUPERSEDED",
  "GENERATION_NOT_RESUMABLE",
  "PROVIDER_INVALID_REQUEST",
  "PROVIDER_QUOTA",
  "PROVIDER_RATE_LIMIT",
  "PROVIDER_429",
  "PROVIDER_FAILED",
  "PROVIDER_POLL_FAILED",
  "PROVIDER_EMPTY_OUTPUT",
  "PROVIDER_SERVER_ERROR",
  "PROVIDER_NETWORK_ERROR",
  "PROVIDER_503",
  "PROVIDER_MAX_OUTPUT_TOKENS",
  "PROVIDER_INCOMPLETE",
  "PROVIDER_CONTENT_FILTER",
  "CONTENT_JSON_INVALID",
  "CONTENT_SCHEMA_INVALID",
  "AI_STAGE_SCHEMA_INVALID",
  "EMPTY_CONTENT",
  "FINALIZER_METADATA_INCOMPLETE",
  "STAGE_ORDER_VIOLATION",
  "CHECKPOINT_INTEGRITY_FAILED",
  "STALE_CHECKPOINT_REJECTED",
  "TECHNICAL_RETRY_LIMIT",
  "RUN_NOT_ACTIVE",
  "ATTEMPT_LOCKED",
  "USAGE_RECORD_MISMATCH",
  "INVALID_USAGE_RECORD",
  "MULTIPLE_USAGE_RECORDS",
  "LATE_USAGE_CALLBACK",
  "INCOMPLETE_STAGE_CHAIN",
  "MISSING_REQUIRED_STUDENT_INFORMATION",
  "GENERATION_BLOCKED",
  "GENERATION_CONTRACT_REQUIRED",
  "GENERATION_ALREADY_IN_PROGRESS",
  "FACT_REVIEWER_OUTPUT_INVALID",
  "GENERATION_CANCELLED",
  // unpredictable inputs must still produce friendly copy
  "",
  null as any,
  undefined as any,
  "TypeError: Cannot read properties of undefined (reading 'map')",
  "ER_LOCK_DEADLOCK: Deadlock found when trying to get lock",
  "{\"error\":{\"message\":\"rate limit reached\",\"type\":\"tokens\"}}",
];

// Tokens that must NEVER appear in consultant-facing copy.
const FORBIDDEN = [
  /STAGE_/, /CHECKPOINT/, /PROVIDER_/, /SCHEMA/, /TOKEN/i, /DEADLOCK/i,
  /TypeError/, /Error:/, /undefined/, /null\b/, /SQL/i, /mysql/i,
  /planner|writer|calibrator|finalizer|reviewer/i, /resp_[a-z0-9]+/,
  /gpt-\d/i, /hash/i, /uuid/i, /\{\s*"/,
];

const VALID_ACTIONS = ["retry", "complete_fields", "contact_admin", "none"];

check("all raw errors produce a friendly message + valid action", () => {
  for (const raw of RAW_ERRORS) {
    const n = classifyGenerationError(raw);
    assert.ok(n.userMessage.length > 20, `message too short for ${JSON.stringify(raw)}`);
    assert.ok(VALID_ACTIONS.includes(n.action), `bad action for ${JSON.stringify(raw)}: ${n.action}`);
    for (const re of FORBIDDEN) {
      assert.ok(!re.test(n.userMessage), `technical token ${re} leaked for ${JSON.stringify(raw)} → "${n.userMessage}"`);
    }
  }
});

check("copy standard: every message ends with direction or is informational", () => {
  for (const raw of RAW_ERRORS) {
    const n = classifyGenerationError(raw);
    if (n.action === "none") continue;
    // Actionable messages must point somewhere.
    assert.match(n.userMessage, /try again|complete|contact|wait|refresh/i,
      `no direction for ${JSON.stringify(raw)} → "${n.userMessage}"`);
  }
});

check("known mappings stay stable", () => {
  const t = classifyGenerationError("STAGE_TIMEOUT:writer");
  assert.equal(t.code, "GENERATION_PROVIDER_DELAY");
  assert.equal(t.resumable, true);
  assert.equal(t.action, "retry");

  const stale = classifyGenerationError("STALE_CHECKPOINT_REJECTED");
  assert.equal(stale.code, "GENERATION_INTERNAL_ERROR");
  assert.match(stale.userMessage, /something went wrong on our side/i);

  const quota = classifyGenerationError("PROVIDER_QUOTA");
  assert.equal(quota.action, "contact_admin");

  const missing = classifyGenerationError("GENERATION_BLOCKED");
  assert.equal(missing.action, "complete_fields");
});

check("default fallback is friendly and retryable", () => {
  const n = classifyGenerationError("some-totally-new-error-never-seen-before");
  assert.equal(n.code, "GENERATION_INTERNAL_ERROR");
  assert.equal(n.recoverable, true);
  assert.equal(n.action, "retry");
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
