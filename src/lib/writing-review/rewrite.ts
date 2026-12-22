// ============================================================
// AI Writing Review — server-side sentence refinement (Brick 3)
// Calls Ryne's documented POST /api/humanizer/models/supernova for
// the single selected passage. Consent + per-call cost estimate +
// shared daily spend ledger + timeout + in-flight dedup; no
// automatic retries (a duplicate call may be billable). Key stays
// server-side; provider errors are sanitized before returning.
// ============================================================

import {
  paidCallsEnabled,
  ryneBaseUrl,
  sanitizeMessage,
} from "./detection";
import { createHash, randomUUID } from "crypto";
import { normalizeRyneModel, ryneModelPricePer1k } from "./ryne-models";
import {
  canonicalUnitsKey,
  getOperation,
  markUnknown,
  refundSpend as refundLedgerEvent,
  reserveSpend,
  settleSpend,
  type OperationRecord,
} from "./spend-ledger";

const TIMEOUT_MS = 45_000; // rewrites are slower than scoring
const MAX_CHARS = 20_000;  // single-passage guard; well under Ryne limits

/** Model ids come from the Ryne model registry (ryne-models.ts) —
 *  verified defaults + docs auto-discovery + RYNE_EXTRA_MODELS.
 *  Callers validate with normalizeRyneModel/isRyneModel. */
export type RewriteMode = string;

export function rewriteCostUsd(text: string, mode: RewriteMode): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return (words / 1000) * ryneModelPricePer1k(mode);
}

/** Documented Ryne `settings` object — honored by `balanced` ONLY.
 *  Per https://ryne.ai/api-docs, titan and apex ignore `tone`,
 *  `purpose`, `settings` and `writingDna` entirely and use their own
 *  fixed rewrite style — they are never sent `settings` (word-count
 *  issues surface as warnings; the read-only QA advisor flags tense,
 *  regional and clarity problems for the counselor). */
export interface RyneHumanizerSettings {
  creativityLevel: number;
  contextualAwareness: number;
  idiomFrequency: number;
  academicLevel: string;
  formalityLevel: number;
  lengthRatio: number;
  maxLengthVariation: number;
  regionalStyle: string;
  /** Tokens Ryne must keep verbatim (facts, names, dates) — sent only
   *  when non-empty. */
  preserveKeywords?: string[];
}

/** Per-call overrides — Step 2's UI sliders plug in here without
 *  another backend refactor. */
export interface RyneSettingsOptions {
  creativityLevel?: number;
  regionalStyle?: string;
  lengthRatio?: number;
  maxLengthVariation?: number;
  writingDna?: string;
  /** Fact tokens to protect from rephrasing (balanced only). */
  preserveKeywords?: string[];
}

/** Tuned for meaning fidelity + graduate-SOP register: lower
 *  creativity than Ryne's 70 default so facts and tense survive,
 *  higher contextual awareness than the 80 default so cross-sentence
 *  references don't break, low idiom frequency against casual filler,
 *  and a tight length band (~±5–8%) around the input word count. */
export function humanizerSettings(mode: RewriteMode, opts: RyneSettingsOptions = {}): RyneHumanizerSettings | null {
  if (normalizeRyneModel(mode) !== "balanced") return null;
  return {
    creativityLevel: opts.creativityLevel ?? 45,
    contextualAwareness: 95,
    idiomFrequency: 15,
    academicLevel: "Graduate",
    formalityLevel: 75,
    lengthRatio: opts.lengthRatio ?? 0.98,
    maxLengthVariation: opts.maxLengthVariation ?? 5,
    regionalStyle: opts.regionalStyle?.trim() || "General",
    ...(opts.preserveKeywords?.length ? { preserveKeywords: opts.preserveKeywords } : {}),
  };
}

/** regionalStyle for a target country — Ryne-valid enum values only:
 *  "US", "UK", "AU", "General". Canada and anything unmapped fall back
 *  to "General" (the exact country still reaches our proofreader for
 *  regional spelling enforcement). */
export function regionalStyleForCountry(country?: string | null): string {
  const c = (country ?? "").trim();
  if (/united states|america|^u\.?s\.?a?\.?$/i.test(c)) return "US";
  if (/united kingdom|britain|england|scotland|wales|northern ireland|^u\.?k\.?$/i.test(c)) return "UK";
  if (/australia/i.test(c)) return "AU";
  return "General";
}

/** Titan/Apex occasionally emit shorthand "!" artifacts — out of
 *  register for an academic SOP. "!" runs outside quoted spans become
 *  "."; quoted speech is left untouched. */
export function neutralizeExclamations(text: string): string {
  // "!"/"!!" outside quoted spans collapse to "." — except right after
  // existing terminal punctuation (".!", "?!"), where they drop so the
  // sentence never ends in "..".
  return text.replace(/“[^”\n]*”|"[^"\n]*"|!+/g, (m, offset: number) =>
    m[0] !== "!" ? m : /[.?!…]/.test(text[offset - 1] ?? "") ? "" : ".");
}

export interface RewriteRequestOptions {
  /** Exact passage text, verified against the authorized version. */
  text: string;
  mode: RewriteMode;
  /** Required — consent to send the passage to Ryne. */
  confirmPaid: boolean;
  /** Stable id for retries of ONE logical user action — a new
   *  deliberate rewrite must pass a fresh id. Generated when absent. */
  operationId?: string;
  /** Authenticated consultant id — recorded on the ledger event. */
  actorId?: string | null;
  /** Authorization context recorded on the ledger event. */
  ids?: { studentId?: string; applicationId?: string; documentId?: string; versionId?: string };
  /** Target-country English variant for Ryne settings (balanced only). */
  regionalStyle?: string;
  /** Optional documented writingDna profile (balanced only). */
  writingDna?: string;
  /** Balanced-only tuning overrides (creativity, length bounds) and
   *  fact tokens Ryne must keep verbatim. */
  creativityLevel?: number;
  lengthRatio?: number;
  maxLengthVariation?: number;
  preserveKeywords?: string[];
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}

export interface RewriteSuggestion {
  content: string;
  mode: RewriteMode;
  /** Beast Mode detector score when Ryne returns one. Never billed
   *  separately; may be absent (aiScoreUnavailable). */
  aiScore?: number;
  aiScoreUnavailable?: boolean;
  estimatedCostUsd: number;
}

export type RewriteOutcome =
  | { kind: "NOT_CONFIGURED"; notice: string }
  | { kind: "CONSENT_REQUIRED"; notice: string }
  | { kind: "OVER_BUDGET"; notice: string }
  | { kind: "TOO_LONG"; notice: string }
  | { kind: "CANCELLED" }
  /** Same operationId already recorded — identical retry or a
   *  rejected id reuse with different parameters. Never re-billed. */
  | { kind: "DUPLICATE"; notice: string }
  | { kind: "ERROR"; message: string; retryable: boolean }
  | { kind: "OK"; suggestion: RewriteSuggestion };

const inFlight = new Map<string, Promise<RewriteOutcome>>();

function ryneKey(): string | null {
  const k = process.env.RYNE_API_KEY?.trim();
  return k || null;
}

/**
 * Rewrite one selected passage. `text` must already be verified by the
 * caller against the authorized document version — this function never
 * fabricates content around it.
 */
export async function runRewrite(opts: RewriteRequestOptions): Promise<RewriteOutcome> {
  if (opts.signal?.aborted) return { kind: "CANCELLED" };

  const key = ryneKey();
  if (!key) {
    return {
      kind: "NOT_CONFIGURED",
      notice: "Ryne is not configured — set RYNE_API_KEY on the server to enable rewrites. No charges were made.",
    };
  }
  // Brick 4A kill switch — hard OFF before consent, spend reservation
  // or any network call.
  if (!paidCallsEnabled()) {
    return {
      kind: "NOT_CONFIGURED",
      notice: "Ryne paid calls are disabled — set RYNE_PAID_CALLS_ENABLED=1 on the server to enable rewrites. No text was sent and no charges were made.",
    };
  }
  const mode = normalizeRyneModel(opts.mode);
  const text = opts.text.trim();
  if (!opts.confirmPaid || !text) {
    return {
      kind: "CONSENT_REQUIRED",
      notice: "Explicit consent is required before passage text is sent to Ryne.",
    };
  }
  if (text.length > MAX_CHARS) {
    return { kind: "TOO_LONG", notice: `Passage is ${text.length} chars; limit is ${MAX_CHARS}.` };
  }

  const words = text.trim().split(/\s+/).filter(Boolean).length;
  // Dedup BEFORE reserving spend: a concurrent retry of the SAME
  // logical operation shares the leader's paid call and must not
  // create a second reservation. The key is scoped to the operation id,
  // the authenticated actor/document/version AND the mode + passage —
  // identical text from a different consultant, document, version or
  // deliberate new operation is a separate billable run, and an
  // operation id reused for another passage or mode falls through to
  // the ledger's identity check instead of sharing this result.
  // The run promise is registered synchronously so the dedup window
  // covers the awaited identity claim and reservation too.
  const operationId = opts.operationId ?? randomUUID();
  const fk = [
    operationId,
    opts.actorId ?? "",
    opts.ids?.documentId ?? "",
    opts.ids?.versionId ?? "",
    mode,
    createHash("sha256").update(text).digest("hex"),
  ].join("|");
  const existing = inFlight.get(fk);
  if (existing) return existing;

  const run = (async (): Promise<RewriteOutcome> => {
    // Brick 4B-C2: durable per-word reservation BEFORE any provider call,
    // claimed atomically with the operation identity — the same ledger
    // and counters detection uses, so both features share one budget.
    const wantUnitsKey = canonicalUnitsKey([{ unit: mode, quantity: words }]);
    const opIdentityMatches = (op: OperationRecord | null) =>
      !!op &&
      op.requestKind === "HUMANIZER" &&
      op.actorId === (opts.actorId ?? null) &&
      op.studentId === (opts.ids?.studentId ?? null) &&
      op.applicationId === (opts.ids?.applicationId ?? null) &&
      op.documentId === (opts.ids?.documentId ?? null) &&
      op.versionId === (opts.ids?.versionId ?? null) &&
      op.unitsKey === wantUnitsKey;
    let prior: OperationRecord | null;
    try {
      prior = await getOperation(operationId);
    } catch {
      return {
        kind: "NOT_CONFIGURED",
        notice: "Paid rewriting is blocked — spend ledger unavailable: no connection. No text was sent and no charges were made.",
      };
    }
    if (prior) {
      return {
        kind: "DUPLICATE",
        notice: opIdentityMatches(prior)
          ? "This rewrite is already recorded — a duplicate submission was ignored and no additional charge was made."
          : "This rewrite identifier was already used for a different request — it cannot be reused. Start a new rewrite.",
      };
    }

    const reservation = await reserveSpend({
      operationId,
      kind: "HUMANIZER",
      units: [{ unit: mode, quantity: words }],
      actorId: opts.actorId ?? null,
      ids: {
        studentId: opts.ids?.studentId,
        applicationId: opts.ids?.applicationId,
        documentId: opts.ids?.documentId,
        versionId: opts.ids?.versionId,
      },
    });
    switch (reservation.kind) {
      case "UNAVAILABLE":
        return { kind: "NOT_CONFIGURED", notice: `Paid rewriting is blocked — ${reservation.message}. No text was sent and no charges were made.` };
      case "UNPRICED":
        return { kind: "NOT_CONFIGURED", notice: `Paid rewriting is blocked — ${reservation.reason}. No text was sent and no charges were made.` };
      case "OVER_BUDGET":
        return {
          kind: "OVER_BUDGET",
          notice: `Ryne ${reservation.scope === "total" ? "overall" : "daily"} spend cap (~$${reservation.limitUsd.toFixed(2)}) reached. Estimated reservation blocked: ~$${reservation.attemptedUsd.toFixed(4)} (unverified estimate — quoted per-word prices are not provider-confirmed).`,
        };
      case "FOLLOWER":
        return {
          kind: "DUPLICATE",
          notice: opIdentityMatches(reservation.operation)
            ? "This rewrite is already recorded — a duplicate submission was ignored and no additional charge was made."
            : "This rewrite identifier was already used for a different request — it cannot be reused. Start a new rewrite.",
        };
    }
    const event = reservation.events[0];

    // Cancellation after the reservation but before dispatch: provably
    // unbilled → release the event as REFUNDED.
    if (opts.signal?.aborted) {
      await refundLedgerEvent(event.id, "CANCELLED_PRE_SEND").catch(() => false);
      return { kind: "CANCELLED" };
    }

    const call = await callRyneHumanizer({
      text, mode, key,
      regionalStyle: opts.regionalStyle, writingDna: opts.writingDna,
      creativityLevel: opts.creativityLevel, lengthRatio: opts.lengthRatio,
      maxLengthVariation: opts.maxLengthVariation, preserveKeywords: opts.preserveKeywords,
      signal: opts.signal, fetcher: opts.fetcher,
    });
    if (!call.ok) {
      // Ambiguous — the request may have been billed; keep the
      // reservation as UNKNOWN, never silently released.
      await markUnknown(event.id, call.code).catch(() => {});
      return call.code === "CANCELLED"
        ? { kind: "CANCELLED" }
        : { kind: "ERROR", message: call.message, retryable: call.retryable };
    }
    const settled = await settleSpend(event.id, { outcome: "OK" }).catch(() => false);
    if (!settled) await markUnknown(event.id, "SETTLEMENT_FAILED").catch(() => {});
    return {
      kind: "OK",
      suggestion: {
        content: neutralizeExclamations(call.content),
        mode,
        aiScore: call.aiScore,
        aiScoreUnavailable: call.aiScoreUnavailable,
        // Reserved amount — internal estimate only, never a
        // provider-confirmed charge.
        estimatedCostUsd: reservation.totalUsd,
      },
    };
  })().finally(() => inFlight.delete(fk));
  inFlight.set(fk, run);
  return run;
}



export type HumanizerCall =
  | { ok: true; content: string; aiScore?: number; aiScoreUnavailable: boolean }
  | { ok: false; code: string; message: string; retryable: boolean };

/** Failure codes that mean "stop everything" — a key/quota rejection
 *  applies to every section, so the caller aborts sibling calls and
 *  never corrupt-retries. */
export const FATAL_HUMANIZER_CODES = new Set([
  "AUTH_ERROR", "INSUFFICIENT_CREDITS", "UPGRADE_REQUIRED", "FORBIDDEN",
]);

/**
 * Map a Ryne HTTP rejection to a stable code + plain-language message.
 * The provider body carries error_msg/code fields that distinguish
 * "no prepaid API coins" (403) from "plan tier too low" (403
 * REQUIRES_UPGRADE) from a bad key (401). A pre-processing 4xx refusal
 * is provably unbilled — retryable stays false either way, since a
 * repeat request would also be billable once coins exist.
 */
export function classifyRyneHttpError(status: number, body: any): { code: string; message: string; retryable: boolean } {
  const detail = [body?.error_msg, body?.code, body?.status, body?.message]
    .filter((s) => typeof s === "string" && s).join(" ");
  if (status === 401 || /unauthor|invalid.*(key|token|user)|bad.*key/i.test(detail)) {
    return {
      code: "AUTH_ERROR",
      message: "Ryne rejected the API key. Check the Ryne API configuration.",
      retryable: false,
    };
  }
  if (status === 403 || detail) {
    if (/coin|credit|balance|insufficient|top.?up|recharge/i.test(detail)) {
      return {
        code: "INSUFFICIENT_CREDITS",
        message: "Insufficient Ryne prepaid API credits (separate from Ryne web plan coins). Top up API credits in Ryne's API dashboard.",
        retryable: false,
      };
    }
    if (/upgrade|plan|tier|subscription|REQUIRES_UPGRADE/i.test(detail)) {
      return {
        code: "UPGRADE_REQUIRED",
        message: "This humanizer model requires a higher Ryne API plan tier. Pick a different model or upgrade the Ryne API plan.",
        retryable: false,
      };
    }
  }
  if (status === 200 || status === 0) {
    return { code: "PROVIDER_ERROR", message: sanitizeMessage(`Ryne rejected the request${detail ? ` — ${detail.slice(0, 300)}` : ""}`), retryable: false };
  }
  if (status === 403) {
    return {
      code: "FORBIDDEN",
      message: "Ryne refused the request (HTTP 403). Check the Ryne account's API credits and plan tier.",
      retryable: false,
    };
  }
  return {
    code: "PROVIDER_ERROR",
    message: sanitizeMessage(`Ryne returned HTTP ${status}${detail ? ` — ${detail.slice(0, 300)}` : ""}`),
    retryable: status >= 500 || status === 429,
  };
}

/**
 * One documented POST /api/humanizer/models/supernova call. Never
 * retries (a repeat may be billable). Errors are sanitized; an empty
 * rewrite is an error, never returned as content.
 */
export async function callRyneHumanizer(opts: {
  text: string; mode: RewriteMode; key: string;
  /** Balanced-only tuning — ignored by Ryne on titan/apex, which are
   *  sent no `settings` object at all. */
  regionalStyle?: string; creativityLevel?: number; lengthRatio?: number;
  maxLengthVariation?: number;
  writingDna?: string;
  preserveKeywords?: string[];
  signal?: AbortSignal; fetcher?: typeof fetch; timeoutMs?: number;
}): Promise<HumanizerCall> {
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const onOuter = () => ac.abort();
  opts.signal?.addEventListener("abort", onOuter);
  try {
    const res = await (opts.fetcher ?? fetch)(`${ryneBaseUrl()}/api/humanizer/models/supernova`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: opts.text,
        user_id: opts.key,          // server-side key
        humanizerMode: opts.mode,   // documented mode selector
        shouldStream: false,        // single JSON response
        mode: "normal",             // beast_mode stays on; score not billed separately
        beast_mode: true,
        tone: "academic",           // required by Balanced; ignored by Titan
        purpose: "statement of purpose / admissions essay",
        language: "english",        // Titan is English-only per docs
        // balanced is the only mode that honors settings/writingDna —
        // titan/apex get nothing (they ignore these fields per docs).
        ...(humanizerSettings(opts.mode, opts) ? { settings: humanizerSettings(opts.mode, opts) } : {}),
        ...(opts.writingDna && normalizeRyneModel(opts.mode) === "balanced" ? { writingDna: opts.writingDna } : {}),
      }),
      signal: ac.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || data?.error === true) {
      return { ok: false, ...classifyRyneHttpError(res.status || 0, data) };
    }
    const content = typeof data?.content === "string" ? data.content.trim() : "";
    if (!content) return { ok: false, code: "EMPTY_RESPONSE", message: "Ryne returned an empty rewrite.", retryable: true };
    return {
      ok: true,
      content,
      aiScore: typeof data.aiScore === "number" ? data.aiScore : undefined,
      aiScoreUnavailable: data.aiScoreUnavailable === true,
    };
  } catch (err: any) {
    const cancelled = ac.signal.aborted && !!opts.signal?.aborted;
    return {
      ok: false,
      code: cancelled ? "CANCELLED" : err?.name === "AbortError" ? "TIMEOUT" : "NETWORK",
      message: cancelled
        ? "Cancelled."
        : err?.name === "AbortError"
          ? `No response within ${timeoutMs / 1000}s.`
          : sanitizeMessage(err?.message || "Network error"),
      retryable: true,
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onOuter);
  }
}
