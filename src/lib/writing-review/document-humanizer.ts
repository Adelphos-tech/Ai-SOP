// ============================================================
// AI Writing Studio — server-side full-document humanization
// Humanizes the AUTHORIZED saved version of a document (never
// client-supplied text) through Ryne's documented humanizer endpoint.
// Headings pass through unchanged; body text is sent as ordered
// sections within documented size limits and reassembled in order.
// One operation id = one ledger reservation for the whole document;
// duplicate submissions are never re-billed. Nothing is written to
// the document — the result is a draft until the user saves it.
// ============================================================

import { createHash } from "crypto";
import { paidCallsEnabled } from "./detection";
import {
  callRyneHumanizer, FATAL_HUMANIZER_CODES, neutralizeExclamations, regionalStyleForCountry, type RewriteMode,
} from "./rewrite";
import {
  canonicalUnitsKey, getOperation, markUnknown, priceSpec, refundSpend, reserveSpend, settleSpend,
  type OperationRecord,
} from "./spend-ledger";
import {
  alignRewrite, countWords, DEFAULT_SECTION_LIMITS, MAX_SECTION_WORDS, missingDetails, planSections, splitParagraphs,
  type PlannedSection, type SectionLimits,
} from "./document-structure";
import { proofreadBlocks, type ProofreadPatch, type ProofreadPatchSource, type ProofreadStatus } from "./post-humanize-proofread";
import { currentDateString } from "../ai/date-tense";
import {
  LENGTH_LOCK_RYNE, LENGTH_LOCK_TRIM_SHARE, STRENGTH_CREATIVITY, writingDnaSnippet,
  type HumanizerFineTune,
} from "./fine-tune";
import { severeCorruption } from "./fix-batch";
import { normalizeRyneModel, ryneModelPricePer1k } from "./ryne-models";
import { collapseHorizontalWhitespace, stripInlineLatexMath } from "../ai/plain-text";

const SECTION_TIMEOUT_MS = 120_000; // Titan retries flagged drafts internally
const SECTION_CONCURRENCY = 3;      // keeps multi-section documents inside the proxy timeout

export interface HumanizedSection {
  index: number;
  kind: "HEADING" | "BODY";
  original: string[];
  /** Rewritten paragraphs (HEADING: unchanged original). */
  rewritten: string[];
  /** Provider returned a different paragraph count — shown as one block. */
  structureChanged: boolean;
  aiScore?: number;
}

export type SectionIssueKind = "corruption" | "shrinkage" | "missing_facts" | "expansion";
/** A section whose rewrite still shows a problem (after one retry, when it could be booked). */
export interface CorruptionWarning { sectionIndex: number; kind: SectionIssueKind; reason: string; retried: boolean }

/** A rewrite may shrink a section by at most 25%. */
export const SECTION_SHRINK_MAX_SHARE = 0.25;
/** A rewrite may grow a section by at most 12% — beyond that the
 *  expanded draft could blow a word limit (observed +32% before Ryne
 *  length controls were sent). Sections below 40 words are exempt:
 *  a few added words on a tiny fragment never break a word limit. */
export const SECTION_GROWTH_MAX_SHARE = 0.12;
export const SECTION_EXPANSION_MIN_WORDS = 40;
/** Dropping this many numbers / proper terms from a section counts as lost facts. */
export const SECTION_MISSING_FACTS_MIN = 2;

/** Every quality problem a section rewrite shows against its original. */
export function sectionIssues(s: Pick<PlannedSection, "text" | "paragraphs" | "words">, rewrite: string):
  Array<{ kind: SectionIssueKind; reason: string }> {
  const issues: Array<{ kind: SectionIssueKind; reason: string }> = [];
  const severe = severeCorruption(s.text, rewrite);
  if (severe) issues.push({ kind: "corruption", reason: severe });
  const words = countWords(rewrite), paragraphs = splitParagraphs(rewrite).length;
  if (s.words >= SECTION_EXPANSION_MIN_WORDS && words > s.words * (1 + SECTION_GROWTH_MAX_SHARE)) {
    issues.push({ kind: "expansion", reason: `the rewrite expanded the section from ${s.words} to ${words} words` });
  }
  if (words < s.words * (1 - SECTION_SHRINK_MAX_SHARE)) {
    issues.push({ kind: "shrinkage", reason: `the rewrite shrank the section from ${s.words} to ${words} words` });
  } else if (s.paragraphs.length >= 2 && paragraphs <= s.paragraphs.length - 2) {
    issues.push({ kind: "shrinkage", reason: `the rewrite dropped ${s.paragraphs.length - paragraphs} of ${s.paragraphs.length} paragraphs` });
  }
  const lost = missingDetails(s.text, rewrite, 50).filter(t => !/^I['’]/.test(t));
  if (lost.length >= SECTION_MISSING_FACTS_MIN) {
    issues.push({ kind: "missing_facts", reason: `the rewrite dropped details (${lost.slice(0, 6).join(", ")})` });
  }
  return issues;
}

export interface DocumentHumanizeResult {
  mode: RewriteMode;
  versionId: string;
  content: string;
  sections: HumanizedSection[];
  originalWords: number;
  rewrittenWords: number;
  billableWords: number;
  /** Documented per-word price × billable words — an estimate, not a provider-confirmed charge. */
  estimatedCostUsd: number;
  structureWarnings: number;
  corruptionWarnings: CorruptionWarning[];
  /** Set when the whole draft grew past the +12% guard — a clear
   *  word-count delta notice so an oversized SOP never slips past. */
  wordCountNotice?: string;
  /** Extra words billed by corruption retries (each booked as its own ledger operation). */
  retryBillableWords: number;
  /** Post-humanizer surgical proofreader — patches applied after the deterministic guards. */
  proofreadStatus: ProofreadStatus;
  proofreadPatchesApplied: number;
  proofreadSummary: ProofreadPatch[];
  /** The proofread pass was skipped by an AI service error or missing
   *  config — the humanized draft is RAW Ryne output; never silent. */
  proofreadSkipped?: boolean;
  proofreadWarning?: string;
}

export type DocumentHumanizeOutcome =
  | { kind: "OK"; result: DocumentHumanizeResult }
  | { kind: "NOT_CONFIGURED" | "CONSENT_REQUIRED" | "TOO_LONG" | "OVER_BUDGET" | "DUPLICATE"; notice: string }
  | { kind: "CANCELLED" }
  | { kind: "ERROR"; message: string; retryable: boolean };

export interface DocumentHumanizeOptions {
  content: string;
  versionId: string;
  mode: RewriteMode;
  confirmPaid: boolean;
  operationId: string;
  actorId?: string | null;
  ids?: { studentId?: string; applicationId?: string; documentId?: string };
  /** Target-country English variant for Ryne settings. */
  regionalStyle?: string;
  /** Raw target country (e.g. "Canada") — reaches the proofreader for
   *  regional spelling even when Ryne's enum can only carry "General". */
  country?: string;
  /** Counselor fine-tune presets — already allow-list clamped by
   *  `normalizeFineTune` upstream; mapped here to Ryne settings
   *  (balanced only) and proofreader behavior (all modes). */
  fineTune?: HumanizerFineTune;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  limits?: SectionLimits;
  /** Proofreader transport override (tests); defaults to the OpenAI patch source. */
  proofreader?: ProofreadPatchSource;
}

export function estimateDocumentCostUsd(words: number, mode: RewriteMode): number {
  return (words / 1000) * ryneModelPricePer1k(mode);
}

const inFlight = new Map<string, Promise<DocumentHumanizeOutcome>>();

/** Deterministic UUID-shaped id derived from an operation id — a retry
 *  of the same section in the same operation maps to the same ledger row. */
function derivedOperationId(base: string, tag: string): string {
  const h = createHash("sha256").update(`${base}:${tag}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Provider output hygiene: collapsed spaces, trimmed lines, numeric inline LaTeX unwrapped. */
const cleanParagraph = (p: string) =>
  stripInlineLatexMath(collapseHorizontalWhitespace(neutralizeExclamations(p))).trim();

export async function runDocumentHumanize(opts: DocumentHumanizeOptions): Promise<DocumentHumanizeOutcome> {
  if (opts.signal?.aborted) return { kind: "CANCELLED" };
  const key = process.env.RYNE_API_KEY?.trim();
  if (!key) return { kind: "NOT_CONFIGURED", notice: "Ryne is not configured — set RYNE_API_KEY on the server. No charges were made." };
  if (!paidCallsEnabled()) {
    return { kind: "NOT_CONFIGURED", notice: "Ryne paid calls are disabled — set RYNE_PAID_CALLS_ENABLED=1 on the server. No text was sent and no charges were made." };
  }
  if (!opts.confirmPaid) {
    return { kind: "CONSENT_REQUIRED", notice: "Explicit consent is required before the document is sent to Ryne." };
  }
  const mode = normalizeRyneModel(opts.mode);
  // ~400-word narrative blocks keep each Ryne call inside one coherent
  // passage; paragraph boundaries and the hard provider caps still apply.
  const plan = planSections(opts.content, opts.limits ?? { ...DEFAULT_SECTION_LIMITS, targetUnits: MAX_SECTION_WORDS });
  if (!plan.ok) return { kind: "TOO_LONG", notice: plan.reason };

  // Concurrent retries of the same submission share one run (and one charge).
  const fk = [opts.operationId, opts.actorId ?? "", opts.ids?.documentId ?? "", opts.versionId, mode,
    createHash("sha256").update(opts.content).digest("hex")].join("|");
  const existing = inFlight.get(fk);
  if (existing) return existing;

  const run = (async (): Promise<DocumentHumanizeOutcome> => {
    const words = plan.bodyWords;
    const wantUnitsKey = canonicalUnitsKey([{ unit: mode, quantity: words }]);
    const sameOp = (op: OperationRecord | null) => !!op && op.requestKind === "HUMANIZER" &&
      op.actorId === (opts.actorId ?? null) && op.documentId === (opts.ids?.documentId ?? null) &&
      op.versionId === opts.versionId && op.unitsKey === wantUnitsKey;
    const dupNotice = (op: OperationRecord | null) => sameOp(op)
      ? "This humanization is already recorded — the duplicate submission was ignored and no additional charge was made."
      : "This request identifier was already used for a different request. Start a new humanization.";

    let prior: OperationRecord | null;
    try { prior = await getOperation(opts.operationId); }
    catch { return { kind: "NOT_CONFIGURED", notice: "Humanizing is blocked — spend ledger unavailable. No text was sent and no charges were made." }; }
    if (prior) return { kind: "DUPLICATE", notice: dupNotice(prior) };

    const reservation = await reserveSpend({
      operationId: opts.operationId, kind: "HUMANIZER",
      units: [{ unit: mode, quantity: words }],
      actorId: opts.actorId ?? null,
      ids: { ...opts.ids, versionId: opts.versionId },
    });
    switch (reservation.kind) {
      case "UNAVAILABLE":
        return { kind: "NOT_CONFIGURED", notice: `Humanizing is blocked — ${reservation.message}. No text was sent and no charges were made.` };
      case "UNPRICED":
        return { kind: "NOT_CONFIGURED", notice: `Humanizing is blocked — ${reservation.reason}. No text was sent and no charges were made.` };
      case "OVER_BUDGET":
        return { kind: "OVER_BUDGET", notice: `Ryne ${reservation.scope === "total" ? "overall" : "daily"} spend cap (~$${reservation.limitUsd.toFixed(2)}) reached — this document needs ~$${reservation.attemptedUsd.toFixed(4)}.` };
      case "FOLLOWER":
        return { kind: "DUPLICATE", notice: dupNotice(reservation.operation) };
    }
    const event = reservation.events[0];
    if (opts.signal?.aborted) {
      await refundSpend(event.id, "CANCELLED_PRE_SEND").catch(() => false);
      return { kind: "CANCELLED" };
    }

    const sections: HumanizedSection[] = plan.sections.map(s => ({
      index: s.index, kind: s.kind, original: s.paragraphs, rewritten: s.kind === "HEADING" ? s.paragraphs : [],
      structureChanged: false,
    }));
    const body = plan.sections.filter(s => s.kind === "BODY");
    let failure: { code: string; message: string; retryable: boolean } | null = null;
    let cursor = 0;
    const corruptionWarnings: CorruptionWarning[] = [];
    let retryBillableWords = 0;
    let billedWords = 0;
    let billedSections = 0;
    // Fatal key/quota/plan rejections apply to every section — abort
    // all sibling calls the moment one lands so no further billable
    // work is dispatched. Outer cancels propagate through too.
    const internalAc = new AbortController();
    const onOuterAbort = () => internalAc.abort();
    opts.signal?.addEventListener("abort", onOuterAbort);
    const callSignal = internalAc.signal;

    // Fine-tune presets → concrete knobs. `settings` only reach the
    // wire on balanced (titan/apex ignore them); country/lengthLock
    // also steer the proofreader on every mode.
    const ft = opts.fineTune;
    const lock = LENGTH_LOCK_RYNE[ft?.lengthLock ?? "standard"];
    const ryneTune = {
      regionalStyle: ft?.country ? regionalStyleForCountry(ft.country) : opts.regionalStyle,
      creativityLevel: STRENGTH_CREATIVITY[ft?.strength ?? "standard"],
      lengthRatio: lock.lengthRatio,
      maxLengthVariation: lock.maxLengthVariation,
      // Writing DNA = the student's own SOP text — balanced only, and
      // silently omitted when no authentic sample exists.
      writingDna: ft?.useWritingDna ? writingDnaSnippet(opts.content) : undefined,
    };
    // One extra paid attempt for a corrupted section, booked as its own
    // ledger operation so budget caps and spend records include it. If it
    // cannot be booked or fails, the first rewrite stays and is flagged.
    const retryOnce = async (s: (typeof body)[number]) => {
      const reservation = await reserveSpend({
        operationId: derivedOperationId(opts.operationId, `retry:${s.index}`), kind: "HUMANIZER",
        units: [{ unit: mode, quantity: s.words }],
        actorId: opts.actorId ?? null,
        ids: { ...opts.ids, versionId: opts.versionId },
      }).catch(() => null);
      if (reservation?.kind !== "RESERVED") return null;
      const ev = reservation.events[0];
      const call = await callRyneHumanizer({
        text: s.text, mode, key, ...ryneTune,
        signal: callSignal, fetcher: opts.fetcher, timeoutMs: SECTION_TIMEOUT_MS,
      });
      if (!call.ok) { await markUnknown(ev.id, `RETRY_${call.code}`).catch(() => {}); return null; }
      if (!(await settleSpend(ev.id, { outcome: "OK_RETRY" }).catch(() => false))) await markUnknown(ev.id, "SETTLEMENT_FAILED").catch(() => {});
      retryBillableWords += s.words;
      return call;
    };
    const worker = async () => {
      while (!failure && cursor < body.length) {
        const s = body[cursor++];
        let call = await callRyneHumanizer({
          text: s.text, mode, key, ...ryneTune,
          signal: callSignal, fetcher: opts.fetcher, timeoutMs: SECTION_TIMEOUT_MS,
        });
        if (!call.ok) {
          failure ??= call;
          if (FATAL_HUMANIZER_CODES.has(call.code)) internalAc.abort();
          return;
        }
        billedWords += s.words;
        billedSections += 1;
        // At most one retry per section; keep whichever attempt has
        // fewer problems. Expansion alone never triggers a paid retry —
        // another same-settings call is likely to expand again.
        let issues = sectionIssues(s, call.content);
        let retried = false;
        if (issues.some(i => i.kind !== "expansion") && !callSignal.aborted) {
          const again = await retryOnce(s);
          if (again) {
            retried = true;
            const againIssues = sectionIssues(s, again.content);
            if (againIssues.length < issues.length) { call = again; issues = againIssues; }
          }
        }
        for (const i of issues) corruptionWarnings.push({ sectionIndex: s.index, ...i, retried });
        const aligned = alignRewrite(s.paragraphs, call.content);
        Object.assign(sections[s.index], { rewritten: aligned.paragraphs.map(cleanParagraph), structureChanged: aligned.structureChanged, aiScore: call.aiScore });
      }
    };
    await Promise.all(Array.from({ length: Math.min(SECTION_CONCURRENCY, body.length) }, worker));

    opts.signal?.removeEventListener("abort", onOuterAbort);

    if (failure) {
      const f = failure as { code: string; message: string; retryable: boolean };
      const billedTotal = billedWords + retryBillableWords;
      const price = priceSpec(mode);
      const billedUsd = billedTotal > 0 && price?.unit === "WORD" && price.unitPriceUsd != null
        ? billedTotal * price.unitPriceUsd
        : null;
      if (billedUsd != null) {
        // Succeeded sections provably consumed credit — settle at the
        // accurate partial amount instead of parking the whole
        // reservation as UNKNOWN.
        const settled = await settleSpend(event.id, {
          outcome: `PARTIAL_${f.code}`,
          providerCostUsd: billedUsd,
        }).catch(() => false);
        if (!settled) await markUnknown(event.id, `PARTIAL_${f.code}`).catch(() => {});
      } else if (billedTotal === 0 && FATAL_HUMANIZER_CODES.has(f.code)) {
        // Explicit pre-processing refusal with zero billed sections —
        // provably unbilled, release the reservation.
        if (!(await refundSpend(event.id, "PROVIDER_REJECTED").catch(() => false))) {
          await markUnknown(event.id, f.code).catch(() => {});
        }
      } else {
        // Mixed/uncertain billing — keep as UNKNOWN for reconciliation.
        await markUnknown(event.id, body.length > 1 ? `PARTIAL_${f.code}` : f.code).catch(() => {});
      }
      if (f.code === "CANCELLED") return { kind: "CANCELLED" };
      return {
        kind: "ERROR", retryable: f.retryable,
        message: body.length > 1
          ? billedTotal > 0
            ? `${f.message} Stopped at section ${Math.min(cursor, body.length)} of ${body.length} — ${billedSections} earlier section${billedSections === 1 ? " was" : "s were"} billed; the document was not humanized.`
            : f.message
          : f.message,
      };
    }
    const settled = await settleSpend(event.id, { outcome: "OK" }).catch(() => false);
    if (!settled) await markUnknown(event.id, "SETTLEMENT_FAILED").catch(() => {});

    // Surgical proofread of the joined, cleaned draft. Fail-open; headings are never editable.
    // The proofreader gets the ORIGINAL text, today's date (tense lock)
    // and the target locale (spelling) — never just the rewrite.
    const slots = sections.flatMap(s => s.rewritten.map((text, p) => ({ s, p, text, editable: s.kind === "BODY" })));
    const proof = await proofreadBlocks({
      originalText: opts.content, blocks: slots,
      context: {
        currentDate: currentDateString(),
        locale: ft?.country ?? opts.country ?? opts.regionalStyle,
        expansionTrimShare: LENGTH_LOCK_TRIM_SHARE[ft?.lengthLock ?? "standard"],
      },
      signal: opts.signal, source: opts.proofreader,
    });
    proof.blocks.forEach((b, i) => { if (b.text !== slots[i].text) slots[i].s.rewritten[slots[i].p] = b.text; });
    const content = sections.map(s => s.rewritten.join("\n\n")).join("\n\n");
    const originalWords = countWords(opts.content);
    const rewrittenWords = countWords(content);
    const wordCountNotice = originalWords > 0 && rewrittenWords > Math.round(originalWords * (1 + SECTION_GROWTH_MAX_SHARE))
      ? `The humanized draft is ${rewrittenWords.toLocaleString()} words — ${Math.round((rewrittenWords / originalWords - 1) * 100)}% over the ${originalWords.toLocaleString()}-word original. Trim it to fit the word limit before using.`
      : undefined;
    return {
      kind: "OK",
      result: {
        mode, versionId: opts.versionId, content, sections,
        originalWords,
        rewrittenWords,
        billableWords: words,
        estimatedCostUsd: estimateDocumentCostUsd(words + retryBillableWords, mode),
        structureWarnings: sections.filter(s => s.structureChanged).length,
        corruptionWarnings: corruptionWarnings.sort((a, b) => a.sectionIndex - b.sectionIndex),
        wordCountNotice,
        retryBillableWords,
        proofreadStatus: proof.status,
        proofreadPatchesApplied: proof.applied.length,
        proofreadSummary: proof.applied,
        // A skipped polish is never silent — the draft is raw Ryne
        // output and the counselor must know to review it carefully.
        proofreadSkipped: proof.status === "FAILED" || proof.status === "NOT_CONFIGURED",
        ...(proof.status === "FAILED" || proof.status === "NOT_CONFIGURED" ? {
          proofreadWarning: "Post-humanize polish was skipped due to an AI service error — review the draft carefully before using it.",
        } : {}),
      },
    };
  })().finally(() => inFlight.delete(fk));
  inFlight.set(fk, run);
  return run;
}
