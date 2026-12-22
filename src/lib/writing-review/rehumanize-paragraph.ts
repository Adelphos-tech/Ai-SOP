// ============================================================
// Single-paragraph Ryne re-humanize — the ONLY AI that may rewrite
// humanized SOP text. One paragraph in, one Ryne-rewritten
// paragraph out, billed through the shared spend ledger via
// runRewrite (same reservation/dedup/settlement as every humanizer
// call). OpenAI is never invoked here. On balanced, the counselor's
// fine-tune presets plus fact tokens extracted from the original
// paragraph ride Ryne's settings so numbers/names survive.
// ============================================================

import { runRewrite, regionalStyleForCountry, type RewriteOutcome } from "./rewrite";
import { normalizeRyneModel } from "./ryne-models";
import { normalizeFineTune, LENGTH_LOCK_RYNE, STRENGTH_CREATIVITY } from "./fine-tune";
import { extractFactTokens } from "./fact-tokens";
import { countWords } from "./document-structure";
import { checkRewrite, type RewriteCheck } from "./fix-batch";
import { PASSAGE_MIN_WORDS } from "./selective-humanize";

export const PARAGRAPH_MAX_CHARS = 4_000;
export const ORIGINAL_PARAGRAPH_MAX_CHARS = 4_000;

export class RehumanizeInputError extends Error {
  constructor(message: string) { super(message); this.name = "RehumanizeInputError"; }
}

export interface RehumanizeInput {
  paragraphText: string;
  originalParagraph?: string;
  mode: string;
  fineTune: ReturnType<typeof normalizeFineTune>;
  country?: string;
  operationId: string;
  actorId?: string | null;
  ids?: { studentId?: string; applicationId?: string; documentId?: string; versionId?: string };
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}

const REHUMANIZE_MODES = new Set(["balanced", "titan", "apex"]);

/** Validate + normalize the request body; throws RehumanizeInputError. */
export function validateRehumanizeInput(body: any, ctx: { actorId?: string | null; ids?: RehumanizeInput["ids"]; signal?: AbortSignal; fetcher?: typeof fetch } = {}): RehumanizeInput {
  if (!body || typeof body !== "object") throw new RehumanizeInputError("Request body must be a JSON object");
  const { paragraphText, mode, fineTune, country, operationId } = body;
  // `originalContext` is the selection-era alias of `originalParagraph`
  // — same role: source-of-truth paragraph for preserveKeywords.
  const originalContext = body.originalContext ?? body.originalParagraph;
  if (typeof paragraphText !== "string" || !paragraphText.trim()) {
    throw new RehumanizeInputError("paragraphText is required");
  }
  if (paragraphText.length > PARAGRAPH_MAX_CHARS) {
    throw new RehumanizeInputError(`paragraphText exceeds the ${PARAGRAPH_MAX_CHARS} character limit`);
  }
  if (countWords(paragraphText) < PASSAGE_MIN_WORDS) {
    throw new RehumanizeInputError(`paragraphText needs at least ${PASSAGE_MIN_WORDS} words — select a longer passage or the whole paragraph`);
  }
  if (originalContext != null && typeof originalContext !== "string") {
    throw new RehumanizeInputError("originalContext must be a string");
  }
  if (typeof originalContext === "string" && originalContext.length > ORIGINAL_PARAGRAPH_MAX_CHARS) {
    throw new RehumanizeInputError(`originalContext exceeds the ${ORIGINAL_PARAGRAPH_MAX_CHARS} character limit`);
  }
  const m = typeof mode === "string" ? normalizeRyneModel(mode.trim().toLowerCase(), "") : "";
  if (!REHUMANIZE_MODES.has(m)) {
    throw new RehumanizeInputError('mode must be "balanced", "titan" or "apex"');
  }
  if (typeof operationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(operationId)) {
    throw new RehumanizeInputError("A valid operationId (UUID) is required.");
  }
  return {
    paragraphText: paragraphText.trim(),
    originalParagraph: typeof originalContext === "string" ? originalContext : undefined,
    mode: m,
    fineTune: normalizeFineTune(fineTune, { country: typeof country === "string" ? country : undefined }),
    country: typeof country === "string" && country.trim() ? country.trim().slice(0, 64) : undefined,
    operationId,
    actorId: ctx.actorId,
    ids: ctx.ids,
    signal: ctx.signal,
    fetcher: ctx.fetcher,
  };
}

export interface RehumanizeParagraphResult {
  /** The Ryne rewrite of the submitted text (paragraph OR selection).
   *  `rewrittenText` is the selection-era name; `rewrittenParagraph`
   *  is the same value kept for existing callers. */
  rewrittenText: string;
  rewrittenParagraph: string;
  wordCountDelta: number;
  /** Reserved (internal estimate — never a provider-confirmed charge). */
  costUsd: number;
  mode: string;
  aiScore?: number;
  /** Deterministic safety verdict on what was sent vs what returned. */
  safety: RewriteCheck;
}

/**
 * Re-humanize ONE paragraph through Ryne — logged in the spend ledger
 * like every other humanizer call. `fetcher` injects the transport in
 * tests so no paid call is ever made from a test.
 */
export async function rehumanizeParagraph(input: RehumanizeInput): Promise<
  | { kind: "OK"; result: RehumanizeParagraphResult }
  | { kind: Exclude<RewriteOutcome["kind"], "OK">; notice: string; retryable?: boolean }
> {
  const ft = input.fineTune;
  const lock = LENGTH_LOCK_RYNE[ft.lengthLock];
  const region = ft.country ?? input.country;
  // Fact anchors: tokens from the ORIGINAL paragraph (pre-humanized
  // source of truth); the current paragraph is the fallback when no
  // original exists (e.g. pasted external drafts).
  const preserveKeywords = extractFactTokens(input.originalParagraph ?? input.paragraphText);
  const out = await runRewrite({
    text: input.paragraphText,
    mode: input.mode,
    confirmPaid: true,
    operationId: input.operationId,
    actorId: input.actorId,
    ids: input.ids,
    regionalStyle: region ? regionalStyleForCountry(region) : undefined,
    // Balanced only — titan/apex ignore settings entirely.
    creativityLevel: STRENGTH_CREATIVITY[ft.strength],
    lengthRatio: lock.lengthRatio,
    maxLengthVariation: lock.maxLengthVariation,
    preserveKeywords,
    writingDna: ft.useWritingDna ? (input.originalParagraph ?? input.paragraphText).slice(0, 3_000) : undefined,
    signal: input.signal,
    fetcher: input.fetcher,
  });
  if (out.kind !== "OK") {
    const notice = "notice" in out ? out.notice : "message" in out ? out.message : "Re-humanize cancelled.";
    return { kind: out.kind, notice, retryable: "retryable" in out ? out.retryable : undefined };
  }
  const rewritten = out.suggestion.content;
  return {
    kind: "OK",
    result: {
      rewrittenText: rewritten,
      rewrittenParagraph: rewritten,
      wordCountDelta: countWords(rewritten) - countWords(input.paragraphText),
      costUsd: out.suggestion.estimatedCostUsd,
      mode: out.suggestion.mode,
      aiScore: out.suggestion.aiScore,
      safety: checkRewrite(input.paragraphText, rewritten),
    },
  };
}
