"use client";

// ============================================================
// Shared interactive paragraph workspace — used by both the
// application HumanizerPanel and the standalone /humanizer studio.
// Each paragraph card carries detector-flag highlights, QA advisor
// issue pills, and a compact action strip: Re-humanize (Ryne ONLY —
// OpenAI never rewrites text), manual inline edit ($0), Lock
// (skipped by batch re-humanize), Compare and Revert.
// ============================================================

import { useEffect, useMemo, useRef, useState } from "react";
import { countWords } from "@/lib/writing-review/document-structure";
import type { FineTuneState } from "./fine-tune";

export interface ParaFlaggedSentence { text: string; detectors: string[] }

/** Client-facing subset of the QA advisor's paragraph findings. */
export interface ParaFinding {
  paragraphIndex: number;
  severity: "high" | "medium" | "low" | "ignore";
  category: string;
  issue: string;
  evidenceQuote?: string;
  counselorAdvice: string;
  quickHint?: string;
  recommendedAction: string;
}

export interface RyneModeChoice { id: string; label: string; pricePer1kUsd: number }

const CATEGORY_LABEL: Record<string, string> = {
  fact_fidelity: "Fact Drift",
  date_tense: "Date/Tense",
  university_fit: "Irrelevant",
  grammar_clarity: "Fragment",
  spelling: "Spelling",
  detector_triage: "Detector",
};

const SEVERITY_CLS: Record<string, string> = {
  high: "bg-red-50 text-red-700 border-red-200",
  medium: "bg-amber-50 text-amber-700 border-amber-200",
  low: "bg-gray-50 text-dvivid-text-secondary border-dvivid-border-light",
  ignore: "bg-gray-50 text-dvivid-text-muted border-dvivid-border-light",
};

/** Mark flagged sentences inside a paragraph. Matches are
 *  whitespace-tolerant: each flagged sentence's first ~40 chars is
 *  normalized before an indexOf scan. */
function FlaggedText({ text, flagged }: { text: string; flagged: ParaFlaggedSentence[] }) {
  const ranges: Array<{ start: number; end: number; detectors: string[] }> = [];
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  for (const f of flagged) {
    const needle = norm(f.text);
    if (!needle) continue;
    // Try verbatim, then normalized-paragraph match.
    let from = text.indexOf(f.text);
    if (from === -1) from = norm(text).indexOf(needle) === -1 ? -1 : text.indexOf(needle.slice(0, 30));
    if (from === -1) continue;
    const end = Math.min(text.length, from + f.text.length);
    const hit = ranges.find(r => from < r.end && end > r.start);
    if (hit) {
      hit.detectors = [...new Set([...hit.detectors, ...f.detectors])];
    } else {
      ranges.push({ start: from, end, detectors: [...f.detectors] });
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  if (!ranges.length) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  ranges.forEach((r, i) => {
    if (r.start > cursor) parts.push(text.slice(cursor, r.start));
    parts.push(
      <mark key={i} title={`Flagged by ${r.detectors.join(", ")}`}
        className="bg-red-100/80 text-red-900 rounded-sm cursor-help">
        {text.slice(r.start, r.end)}
      </mark>,
    );
    cursor = r.end;
  });
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts}</>;
}

interface ParaState {
  menuOpen: boolean;
  editing: boolean;
  editDraft: string;
  compare: boolean;
  reverted: boolean;
  preRevert?: string;
  busy: boolean;
  error: string | null;
}

const blank: ParaState = { menuOpen: false, editing: false, editDraft: "", compare: false, reverted: false, busy: false, error: null };

export function ParagraphTools({
  text, originalText, onChange,
  flaggedSentences = [], findings = [],
  locked, onToggleLock,
  highlightIndex,
  models, country, fineTune,
  extraBody,
  disabled,
}: {
  text: string;
  originalText: string;
  onChange: (next: string) => void;
  /** Detector-flagged sentences mapped onto paragraph text. */
  flaggedSentences?: ParaFlaggedSentence[];
  /** QA advisor findings — rendered as issue pills per paragraph. */
  findings?: ParaFinding[];
  /** Paragraphs the counselor approved — batch re-humanize skips them. */
  locked: Set<number>;
  onToggleLock: (index: number) => void;
  /** Set briefly to scroll+flash a paragraph (from a QA finding click). */
  highlightIndex?: number | null;
  /** Ryne modes offered in the Re-humanize menu, with 1K pricing. */
  models: RyneModeChoice[];
  country?: string;
  fineTune?: FineTuneState;
  /** Extra JSON fields merged into the rehumanize request (e.g. documentId). */
  extraBody?: Record<string, unknown>;
  disabled?: boolean;
}) {
  const paras = useMemo(() => text.split(/\n{2,}/), [text]);
  const originals = useMemo(() => originalText.split(/\n{2,}/), [originalText]);
  const [st, setSt] = useState<Record<number, ParaState>>({});
  const patch = (i: number, p: Partial<ParaState>) => setSt(s => ({ ...s, [i]: { ...blank, ...s[i], ...p } }));
  const refs = useRef(new Map<number, HTMLElement>());
  const [flash, setFlash] = useState<number | null>(null);

  useEffect(() => {
    if (highlightIndex == null) return;
    refs.current.get(highlightIndex)?.scrollIntoView({ block: "center", behavior: "smooth" });
    setFlash(highlightIndex);
    const t = setTimeout(() => setFlash(null), 2400);
    return () => clearTimeout(t);
  }, [highlightIndex]);

  const rehumanize = async (i: number, mode: string) => {
    patch(i, { busy: true, error: null, menuOpen: false });
    try {
      const res = await fetch("/api/writing-review/rehumanize-paragraph", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          paragraphText: paras[i],
          originalParagraph: originals[i],
          mode,
          fineTune: fineTune ?? undefined,
          country: country || undefined,
          operationId: crypto.randomUUID(),
          ...extraBody,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        patch(i, { busy: false, error: data.error || "Re-humanize failed — try again." });
        return;
      }
      const next = [...paras];
      next[i] = data.rewrittenParagraph;
      patch(i, { busy: false, error: null, reverted: false });
      onChange(next.join("\n\n"));
    } catch {
      patch(i, { busy: false, error: "Network error — your text is unchanged." });
    }
  };

  const saveEdit = (i: number) => {
    const draft = st[i]?.editDraft ?? "";
    if (!draft.trim()) { patch(i, { editing: false }); return; }
    const next = [...paras];
    next[i] = draft.trim();
    patch(i, { editing: false, reverted: false });
    onChange(next.join("\n\n"));
  };

  const revert = (i: number) => {
    const p = { ...blank, ...st[i] };
    const next = [...paras];
    if (p.reverted) {                       // Undo Revert → restore what was there
      next[i] = p.preRevert ?? paras[i];
      patch(i, { reverted: false });
    } else {
      if (!originals[i]) return;
      setSt(s => ({ ...s, [i]: { ...blank, ...s[i], reverted: true, preRevert: paras[i] } }));
      next[i] = originals[i];
    }
    onChange(next.join("\n\n"));
  };

  const pill = "px-2 py-0.5 text-[11px] font-medium rounded-button border disabled:opacity-40";

  return (
    <div className="space-y-3 text-[15px] leading-relaxed text-dvivid-text-primary">
      {paras.map((p, i) => {
        const s = { ...blank, ...st[i] };
        const orig = originals[i];
        const isLocked = locked.has(i);
        const pills = findings.filter(f => f.paragraphIndex === i);
        const words = countWords(p);
        return (
          <div key={i}
            ref={el => { if (el) refs.current.set(i, el); else refs.current.delete(i); }}
            className={`group relative rounded-input px-2 -mx-2 py-1 transition-shadow ${flash === i ? "ring-2 ring-dvivid-primary/60 bg-dvivid-primary-light/50" : ""}`}>
            {s.editing ? (
              <div className="space-y-1.5">
                <textarea
                  value={s.editDraft}
                  onChange={e => patch(i, { editDraft: e.target.value })}
                  autoFocus
                  className="w-full min-h-[100px] text-[15px] leading-relaxed border border-dvivid-border rounded-input p-2.5 focus:outline-none focus-visible:shadow-focus resize-y"
                />
                <div className="flex items-center gap-1.5">
                  <button type="button" onClick={() => saveEdit(i)}
                    className={`${pill} bg-dvivid-primary text-white border-dvivid-primary hover:bg-dvivid-primary-hover`}>
                    Save
                  </button>
                  <button type="button" onClick={() => patch(i, { editing: false })}
                    className={`${pill} border-dvivid-border-light text-dvivid-text-secondary hover:text-dvivid-primary`}>
                    Cancel
                  </button>
                  <span className="text-[11px] text-dvivid-text-muted">{countWords(s.editDraft)} words · manual edits are free and never touch AI detection</span>
                </div>
              </div>
            ) : (
              <p className="whitespace-pre-wrap">
                <FlaggedText text={p} flagged={flaggedSentences} />
              </p>
            )}
            {s.compare && orig && orig !== p && (
              <p className="mt-1.5 whitespace-pre-wrap rounded-input border border-dvivid-border-light bg-dvivid-surface-alt/70 px-3 py-2 text-[13px] text-dvivid-text-secondary">
                <span className="block text-[10px] font-semibold uppercase tracking-wide text-dvivid-text-muted mb-0.5">Original</span>
                {orig}
              </p>
            )}
            {(pills.length > 0 || isLocked) && (
              <div className="mt-1 flex flex-wrap items-center gap-1">
                {isLocked && (
                  <span className="px-1.5 py-0.5 rounded-sm border border-dvivid-border-light bg-dvivid-surface-alt text-[10px] font-semibold text-dvivid-text-secondary">
                    Locked — skipped by batch re-humanize
                  </span>
                )}
                {pills.map((f, j) => (
                  <span key={j}
                    title={`${f.issue}${f.evidenceQuote ? `\n“${f.evidenceQuote}”` : ""}${f.quickHint ? `\nHint: ${f.quickHint}` : ""}\n${f.counselorAdvice}`}
                    className={`px-1.5 py-0.5 rounded-sm border text-[10px] font-semibold cursor-help ${SEVERITY_CLS[f.severity] ?? SEVERITY_CLS.low}`}>
                    {CATEGORY_LABEL[f.category] ?? f.category}
                    {f.quickHint ? ` · ${f.quickHint}` : ""}
                  </span>
                ))}
              </div>
            )}
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <div className="relative">
                <button type="button" disabled={disabled || s.busy}
                  onClick={() => patch(i, { menuOpen: !s.menuOpen })}
                  className="text-[11px] font-medium text-dvivid-text-muted opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity hover:text-dvivid-primary disabled:opacity-40">
                  {s.busy ? "Re-humanizing…" : "Re-humanize (Ryne) ▾"}
                </button>
                {s.menuOpen && (
                  <div className="absolute z-10 mt-1 w-56 rounded-input border border-dvivid-border-light bg-white shadow-card py-1">
                    {models.map(m => (
                      <button key={m.id} type="button"
                        onClick={() => rehumanize(i, m.id)}
                        className="w-full px-3 py-1.5 text-left text-xs text-dvivid-text-primary hover:bg-dvivid-surface-alt flex items-center justify-between gap-2">
                        <span>{m.label}</span>
                        <span className="text-[11px] text-dvivid-text-muted">${m.pricePer1kUsd.toFixed(2)}/1K · ~${((words / 1000) * m.pricePer1kUsd).toFixed(3)}</span>
                      </button>
                    ))}
                    <p className="px-3 py-1 text-[10px] text-dvivid-text-muted border-t border-dvivid-border-light mt-1">
                      {words} words · Ryne rewrites this paragraph only — OpenAI never touches the text.
                    </p>
                  </div>
                )}
              </div>
              <button type="button" disabled={disabled || s.busy}
                onClick={() => patch(i, { editing: true, editDraft: p, menuOpen: false })}
                className="text-[11px] font-medium text-dvivid-text-muted opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity hover:text-dvivid-primary disabled:opacity-40">
                Edit manually
              </button>
              <button type="button" disabled={disabled}
                onClick={() => onToggleLock(i)}
                className={`text-[11px] font-medium transition-opacity hover:text-dvivid-primary disabled:opacity-40 ${isLocked ? "text-dvivid-primary" : "text-dvivid-text-muted opacity-0 group-hover:opacity-100 focus:opacity-100"}`}>
                {isLocked ? "Unlock" : "Lock"}
              </button>
              <button type="button" disabled={!orig || disabled}
                onClick={() => patch(i, { compare: !s.compare })}
                className="text-[11px] font-medium text-dvivid-text-muted opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity hover:text-dvivid-primary disabled:opacity-40">
                Compare
              </button>
              {orig && (
                <button type="button" disabled={disabled}
                  onClick={() => revert(i)}
                  className="text-[11px] font-medium text-dvivid-text-muted opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity hover:text-dvivid-warning disabled:opacity-40">
                  {s.reverted ? "Undo Revert" : "Revert"}
                </button>
              )}
            </div>
            {s.error && <p className="text-[11px] text-dvivid-error mt-0.5">{s.error}</p>}
          </div>
        );
      })}
    </div>
  );
}
