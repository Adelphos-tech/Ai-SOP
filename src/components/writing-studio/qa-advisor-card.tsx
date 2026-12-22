"use client";

// ============================================================
// OpenAI Unbiased QA & Ryne Advisor card — READ-ONLY. Shows the
// verdict banner, readiness score, 5 check pills, honest summary
// and clickable findings (jump to the paragraph). The batch action
// re-humanizes recommended paragraphs through Ryne — OpenAI never
// rewrites the draft.
// ============================================================

import { fmtUsd } from "./shared";
import type { ParaFinding } from "./paragraph-tools";

export interface QaAudit {
  verdict: "ready" | "minor_manual_fixes" | "rehumanize_recommended";
  readinessScore: number;
  unbiasedSummary: string;
  checks: Record<string, { state: "pass" | "warn" | "fail"; note: string }>;
  paragraphFindings: ParaFinding[];
  recommendedRyneParagraphs: number[];
}

const CHECK_LABEL: Record<string, string> = {
  facts: "Facts",
  dateTense: "Date/Tense",
  universityFit: "University Fit",
  grammarClarity: "Grammar",
  spelling: "Spelling",
};

const CHECK_CLS: Record<string, string> = {
  pass: "bg-dvivid-success-light text-dvivid-success border-dvivid-success/30",
  warn: "bg-amber-50 text-amber-700 border-amber-200",
  fail: "bg-red-50 text-red-700 border-red-200",
};

const VERDICT_META: Record<QaAudit["verdict"], { label: string; cls: string }> = {
  ready: { label: "Ready to use", cls: "border-dvivid-success/40 bg-dvivid-success-light text-dvivid-success" },
  minor_manual_fixes: { label: "Minor manual fixes suggested", cls: "border-amber-300 bg-amber-50 text-amber-800" },
  rehumanize_recommended: { label: "Re-humanize recommended", cls: "border-red-300 bg-red-50 text-red-800" },
};

export function QaAdvisorCard({
  audit, busy, stale, error,
  onRun, onJumpToParagraph, onRehumanizeRecommended,
  batchWords, batchCostUsd, batchBusy,
}: {
  audit: QaAudit | null;
  busy: boolean;
  /** Text changed since the last audit — findings may not match. */
  stale: boolean;
  error?: string | null;
  onRun: () => void;
  onJumpToParagraph: (index: number) => void;
  onRehumanizeRecommended: () => void;
  /** Total words + estimated Ryne cost of the recommended batch. */
  batchWords: number;
  batchCostUsd: number;
  batchBusy: boolean;
}) {
  return (
    <div className="border border-dvivid-border rounded-card bg-white p-4 space-y-3">
      <div className="flex items-center gap-2 flex-wrap">
        <p className="text-sm font-semibold text-dvivid-text-primary">OpenAI QA &amp; Ryne Advisor</p>
        <span className="px-1.5 py-0.5 rounded-sm bg-dvivid-surface-alt border border-dvivid-border-light text-[10px] font-semibold text-dvivid-text-secondary">
          Read-Only Audit · Does Not Rewrite Text
        </span>
        {stale && audit && (
          <span className="px-1.5 py-0.5 rounded-sm bg-amber-50 border border-amber-200 text-[10px] font-semibold text-amber-700">
            Stale — re-check
          </span>
        )}
      </div>

      <button type="button" onClick={onRun} disabled={busy}
        className="w-full px-3 py-2 text-xs font-semibold rounded-button border border-dvivid-primary/50 bg-dvivid-primary-light text-dvivid-primary hover:bg-dvivid-primary hover:text-white transition-colors disabled:opacity-50">
        {busy ? "Auditing…" : audit ? "Re-run Unbiased QA Check" : "Run Unbiased QA Check"}
      </button>
      {error && <p className="text-[11px] text-dvivid-error">{error}</p>}

      {audit && (
        <div className="space-y-3">
          <div className={`flex items-center justify-between gap-2 rounded-input border px-3 py-2 ${VERDICT_META[audit.verdict].cls}`}>
            <span className="text-xs font-semibold">{VERDICT_META[audit.verdict].label}</span>
            <span className="text-xs font-bold">{audit.readinessScore}/100</span>
          </div>
          <div className="flex flex-wrap gap-1">
            {Object.entries(audit.checks).map(([k, c]) => (
              <span key={k} title={c.note}
                className={`px-1.5 py-0.5 rounded-sm border text-[10px] font-semibold cursor-help ${CHECK_CLS[c.state] ?? CHECK_CLS.pass}`}>
                {CHECK_LABEL[k] ?? k} {c.state === "pass" ? "✓" : c.state === "warn" ? "!" : "✕"}
              </span>
            ))}
          </div>
          {audit.unbiasedSummary && (
            <p className="text-xs text-dvivid-text-secondary leading-relaxed">{audit.unbiasedSummary}</p>
          )}

          {audit.recommendedRyneParagraphs.length > 0 && (
            <button type="button" onClick={onRehumanizeRecommended} disabled={batchBusy}
              className="w-full px-3 py-2 text-xs font-semibold rounded-button bg-dvivid-primary text-white hover:bg-dvivid-primary-hover disabled:opacity-50">
              {batchBusy
                ? "Re-humanizing…"
                : `Re-humanize ${audit.recommendedRyneParagraphs.length} recommended paragraph${audit.recommendedRyneParagraphs.length === 1 ? "" : "s"} in Ryne · ${batchWords.toLocaleString()} words · ~${fmtUsd(batchCostUsd)}`}
            </button>
          )}

          {audit.paragraphFindings.length > 0 && (
            <div className="space-y-1 max-h-[280px] overflow-y-auto">
              {audit.paragraphFindings.map((f, i) => (
                <button key={i} type="button" onClick={() => onJumpToParagraph(f.paragraphIndex)}
                  className="w-full text-left rounded-input border border-dvivid-border-light px-2.5 py-1.5 hover:border-dvivid-primary hover:bg-dvivid-primary-light/40 transition-colors">
                  <p className="text-[11px] font-semibold text-dvivid-text-primary">
                    ¶{f.paragraphIndex + 1} · {f.issue}
                  </p>
                  <p className="text-[11px] text-dvivid-text-secondary mt-0.5 leading-snug">
                    {f.counselorAdvice}
                    {f.quickHint ? <span className="text-dvivid-primary"> · {f.quickHint}</span> : null}
                  </p>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
