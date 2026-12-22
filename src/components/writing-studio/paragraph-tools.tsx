"use client";

// ============================================================
// Shared interactive paragraph workspace — used by both the
// application HumanizerPanel and the standalone /humanizer studio.
// Each paragraph card carries detector-flag highlights, QA advisor
// issue pills, a checkbox for multi-select, and an always-visible
// action strip: Re-humanize (Ryne ONLY — OpenAI never rewrites
// text), manual inline edit ($0), Lock (skipped by batches),
// Compare and Revert. Highlighting text inside a paragraph opens
// the selection popover for span-level Ryne humanize with Undo.
// ============================================================

import { useEffect, useMemo, useRef, useState } from "react";
import { countWords } from "@/lib/writing-review/document-structure";
import {
  flaggedParagraphIndexes, planSelectiveHumanize, spliceRange, SELECTION_HINT_WORDS,
} from "@/lib/writing-review/selective-humanize";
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
      <mark key={i} title={`Flagged by ${r.detectors.join(", ")} — highlight to re-humanize`}
        className="bg-red-100/80 text-red-900 rounded-sm cursor-text">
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
  /** Paragraph content before the last splice (Undo token). */
  preSplice?: string;
  busy: boolean;
  error: string | null;
}

const blank: ParaState = { menuOpen: false, editing: false, editDraft: "", compare: false, reverted: false, busy: false, error: null };

/** A live text selection inside one paragraph, in character offsets. */
interface SelState {
  start: number;
  end: number;
  /** Popover anchor, px relative to the paragraph card. */
  x: number;
  y: number;
  busy: boolean;
  error: string | null;
}

/** Map a DOM Selection inside `el` to [start,end) offsets in
 *  el.textContent. Returns null when the selection isn't inside el
 *  or is a caret. */
function domSelectionOffsets(el: HTMLElement): { start: number; end: number } | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const r = sel.getRangeAt(0);
  if (!el.contains(r.startContainer) || !el.contains(r.endContainer)) return null;
  const a = document.createRange();
  a.selectNodeContents(el);
  a.setEnd(r.startContainer, r.startOffset);
  const start = a.toString().length;
  const b = document.createRange();
  b.selectNodeContents(el);
  b.setEnd(r.endContainer, r.endOffset);
  const end = b.toString().length;
  return end > start ? { start, end } : null;
}

export function ParagraphTools({
  text, originalText, onChange, onRyneApply,
  flaggedSentences = [], findings = [],
  locked, onToggleLock,
  highlightIndex,
  models, country, fineTune,
  extraBody,
  editable = true,
  disabled,
}: {
  text: string;
  originalText: string;
  /** Text edits (manual edit / revert / in-place splice when
   *  onRyneApply is not set) — receives the full re-joined text. */
  onChange: (next: string) => void;
  /** Ryne results routed here when the displayed text is not the
   *  write target (e.g. the Original view — the result splices into
   *  the humanized draft / a fresh draft instead). Overrides the
   *  default splice-into-onChange path for Ryne results only. */
  onRyneApply?: (index: number, newParagraph: string) => void;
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
  /** When false, manual editing + compare/revert stay hidden —
   *  the Original view is a selection source, not an edit target. */
  editable?: boolean;
  disabled?: boolean;
}) {
  const paras = useMemo(() => text.split(/\n{2,}/), [text]);
  const originals = useMemo(() => originalText.split(/\n{2,}/), [originalText]);
  const [st, setSt] = useState<Record<number, ParaState>>({});
  const patch = (i: number, p: Partial<ParaState>) => setSt(s => ({ ...s, [i]: { ...blank, ...s[i], ...p } }));
  const refs = useRef(new Map<number, HTMLElement>());
  const [flash, setFlash] = useState<number | null>(null);

  // ---------- highlight-to-humanize selection ----------
  const [sel, setSel] = useState<Record<number, SelState>>({});
  const [selMode, setSelMode] = useState<string>(models[0]?.id ?? "balanced");

  // ---------- multi-select ----------
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const [batchMode, setBatchMode] = useState<string>(models[0]?.id ?? "balanced");
  const [batch, setBatch] = useState<{ running: boolean; done: number; total: number } | null>(null);
  const flaggedIdx = useMemo(() => flaggedParagraphIndexes(paras, flaggedSentences), [paras, flaggedSentences]);
  const batchTargets = useMemo(() => planSelectiveHumanize(paras, checked, locked), [paras, checked, locked]);
  const batchWords = batchTargets.reduce((n, i) => n + countWords(paras[i] ?? ""), 0);
  const batchCostModel = models.find(m => m.id === batchMode);
  const batchCost = (batchWords / 1000) * (batchCostModel?.pricePer1kUsd ?? 0.5);

  useEffect(() => {
    if (highlightIndex == null) return;
    refs.current.get(highlightIndex)?.scrollIntoView({ block: "center", behavior: "smooth" });
    setFlash(highlightIndex);
    const t = setTimeout(() => setFlash(null), 2400);
    return () => clearTimeout(t);
  }, [highlightIndex]);

  const postRehumanize = async (payload: Record<string, unknown>) => {
    const res = await fetch("/api/writing-review/rehumanize-paragraph", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fineTune: fineTune ?? undefined,
        country: country || undefined,
        operationId: crypto.randomUUID(),
        ...extraBody,
        ...payload,
      }),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, data };
  };

  /** Where a Ryne result lands: the host's override (Original view →
   *  humanized draft) or the default splice into this text. */
  const applyRyne = (i: number, newPara: string) => {
    if (onRyneApply) { onRyneApply(i, newPara); return; }
    const next = [...paras];
    next[i] = newPara;
    onChange(next.join("\n\n"));
  };

  const rehumanize = async (i: number, mode: string) => {
    patch(i, { busy: true, error: null, menuOpen: false });
    try {
      const { ok, data } = await postRehumanize({
        paragraphText: paras[i],
        originalParagraph: originals[i],
        mode,
      });
      if (!ok) {
        patch(i, { busy: false, error: data.error || "Re-humanize failed — try again." });
        return;
      }
      patch(i, { busy: false, error: null, reverted: false, preSplice: paras[i] });
      applyRyne(i, data.rewrittenText ?? data.rewrittenParagraph);
    } catch {
      patch(i, { busy: false, error: "Network error — your text is unchanged." });
    }
  };

  const undoSplice = (i: number) => {
    const prev = st[i]?.preSplice;
    if (prev == null) return;
    applyRyne(i, prev);
    patch(i, { preSplice: undefined });
  };

  // ---------- selection popover ----------
  const captureSelection = (i: number) => {
    const card = refs.current.get(i);
    const textEl = card?.querySelector<HTMLElement>("[data-para-text]");
    if (!card || !textEl) return;
    const off = domSelectionOffsets(textEl);
    if (!off || off.end - off.start < 3) { return; }
    const r = window.getSelection()!.getRangeAt(0);
    const rect = r.getBoundingClientRect();
    const host = card.getBoundingClientRect();
    setSel(v => ({
      ...v,
      [i]: {
        ...off,
        x: Math.max(60, Math.min(rect.left - host.left + rect.width / 2, host.width - 60)),
        y: Math.max(0, rect.top - host.top - 6),
        busy: false, error: null,
      },
    }));
  };

  const dismissSel = (i: number) => {
    setSel(v => { const n = { ...v }; delete n[i]; return n; });
    window.getSelection()?.removeAllRanges();
  };

  const humanizeSelection = async (i: number, mode: string) => {
    const s = sel[i];
    if (!s || s.busy) return;
    const span = paras[i].slice(s.start, s.end);
    if (!span.trim()) { dismissSel(i); return; }
    setSel(v => ({ ...v, [i]: { ...v[i], busy: true, error: null } }));
    try {
      const { ok, data } = await postRehumanize({
        paragraphText: span,
        originalContext: originals[i],
        mode,
      });
      if (!ok) {
        setSel(v => ({ ...v, [i]: { ...v[i], busy: false, error: data.error || "Re-humanize failed — try again." } }));
        return;
      }
      const spliced = spliceRange(paras[i], s.start, s.end, data.rewrittenText ?? data.rewrittenParagraph);
      if (spliced == null) {
        setSel(v => ({ ...v, [i]: { ...v[i], busy: false, error: "The selection moved — select it again." } }));
        return;
      }
      patch(i, { preSplice: paras[i], reverted: false });
      applyRyne(i, spliced);
      dismissSel(i);
    } catch {
      setSel(v => ({ ...v, [i]: { ...v[i], busy: false, error: "Network error — your text is unchanged." } }));
    }
  };

  // ---------- multi-select batch ----------
  const toggleChecked = (i: number) =>
    setChecked(s => { const n = new Set(s); n.has(i) ? n.delete(i) : n.add(i); return n; });

  const runBatch = async () => {
    const targets = batchTargets;
    if (!targets.length || batch?.running) return;
    setBatch({ running: true, done: 0, total: targets.length });
    const next = [...paras]; // accumulates on the default path
    let done = 0;
    for (const i of targets) {
      try {
        const { ok, data } = await postRehumanize({
          paragraphText: next[i] ?? paras[i],
          originalParagraph: originals[i],
          mode: batchMode,
        });
        const rw = data.rewrittenText ?? data.rewrittenParagraph;
        if (ok && rw) {
          if (onRyneApply) onRyneApply(i, rw);
          else { next[i] = rw; onChange(next.join("\n\n")); }
          patch(i, { reverted: false });
        } else {
          patch(i, { error: data.error || "Re-humanize failed — try again." });
        }
      } catch {
        patch(i, { error: "Network error — text unchanged." });
      }
      done++;
      setBatch({ running: true, done, total: targets.length });
    }
    setBatch(null);
    setChecked(new Set());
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
  const stripBtn = "text-[11px] font-medium text-dvivid-text-secondary hover:text-dvivid-primary disabled:opacity-40";

  const allChecked = paras.length > 0 && paras.every((_, i) => checked.has(i));

  return (
    <div className="space-y-1.5 text-[15px] leading-relaxed text-dvivid-text-primary">
      {/* ---------- quick-select bar ---------- */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
        <span className="text-dvivid-text-muted font-medium">Select:</span>
        {flaggedIdx.size > 0 && (
          <button type="button"
            onClick={() => setChecked(s => { const n = new Set(s); flaggedIdx.forEach(i => { if (!locked.has(i)) n.add(i); }); return n; })}
            className="font-medium text-red-600 hover:text-red-700">
            Flagged ({flaggedIdx.size})
          </button>
        )}
        <button type="button" onClick={() => setChecked(new Set(paras.map((_, i) => i)))}
          className="font-medium text-dvivid-text-secondary hover:text-dvivid-primary">
          All
        </button>
        <button type="button" onClick={() => setChecked(new Set())} disabled={!checked.size}
          className="font-medium text-dvivid-text-secondary hover:text-dvivid-primary disabled:opacity-40">
          Clear
        </button>
        <span className="ml-auto text-dvivid-text-muted">highlight text in a paragraph to re-humanize just that part</span>
      </div>

      {/* ---------- sticky batch action bar ---------- */}
      {checked.size > 0 && (
        <div className="sticky top-0 z-20 flex flex-wrap items-center gap-2 rounded-input border border-dvivid-primary/30 bg-dvivid-primary-light/95 backdrop-blur px-3 py-2 shadow-card">
          <select value={batchMode} onChange={e => setBatchMode(e.target.value)} disabled={!!batch?.running}
            className="px-2 py-1 text-xs border border-dvivid-border-light rounded-input bg-white text-dvivid-text-primary">
            {models.map(m => <option key={m.id} value={m.id}>{m.label} · ${m.pricePer1kUsd.toFixed(2)}/1K</option>)}
          </select>
          <button type="button" onClick={runBatch} disabled={disabled || !batchTargets.length || !!batch?.running}
            className="px-3 py-1 text-xs font-semibold rounded-button bg-dvivid-primary text-white hover:bg-dvivid-primary-hover disabled:opacity-50">
            {batch?.running
              ? `Humanizing ${batch.done + 1} of ${batch.total}…`
              : `Humanize ${batchTargets.length} Selected Paragraph${batchTargets.length === 1 ? "" : "s"} (${batchWords.toLocaleString()} words · est. $${batchCost.toFixed(3)})`}
          </button>
          <button type="button" onClick={() => setChecked(new Set())} disabled={!!batch?.running}
            className="px-2 py-1 text-xs font-medium text-dvivid-text-secondary hover:text-dvivid-primary disabled:opacity-40">
            Cancel
          </button>
          {checked.size > batchTargets.length && (
            <span className="text-[10px] text-dvivid-text-muted">{checked.size - batchTargets.length} locked skipped</span>
          )}
        </div>
      )}

      <div className="space-y-3">
      {paras.map((p, i) => {
        const s = { ...blank, ...st[i] };
        const orig = originals[i];
        const isLocked = locked.has(i);
        const pills = findings.filter(f => f.paragraphIndex === i);
        const words = countWords(p);
        const sv = sel[i];
        const selSpan = sv ? p.slice(sv.start, sv.end) : "";
        const selWords = sv ? countWords(selSpan) : 0;
        return (
          <div key={i}
            ref={el => { if (el) refs.current.set(i, el); else refs.current.delete(i); }}
            onMouseUp={() => captureSelection(i)}
            className={`group relative rounded-input px-2 -mx-2 py-1 transition-shadow ${checked.has(i) ? "bg-dvivid-primary-light/40" : ""} ${flash === i ? "ring-2 ring-dvivid-primary/60 bg-dvivid-primary-light/50" : ""}`}>

            {/* ---------- highlight-to-humanize popover ---------- */}
            {sv && (
              <div
                className="absolute z-30 -translate-x-1/2 -translate-y-full rounded-input border border-dvivid-border bg-white shadow-card px-2.5 py-2 w-64"
                style={{ left: sv.x, top: sv.y }}
                onMouseDown={e => e.stopPropagation()}>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-dvivid-text-primary">{selWords} words selected</span>
                  <button type="button" onClick={() => dismissSel(i)}
                    className="text-[11px] text-dvivid-text-muted hover:text-dvivid-primary" aria-label="Dismiss">✕</button>
                </div>
                {selWords < SELECTION_HINT_WORDS && (
                  <button type="button"
                    onClick={() => setSel(v => ({ ...v, [i]: { ...v[i], start: 0, end: p.length } }))}
                    className="mt-1 text-[10px] font-medium text-dvivid-primary hover:underline">
                    Short spans rewrite better with context — select full paragraph ({words} words)
                  </button>
                )}
                <div className="mt-1.5 flex items-center gap-1">
                  <select value={selMode} onChange={e => setSelMode(e.target.value)} disabled={sv.busy}
                    className="flex-1 px-1.5 py-1 text-[11px] border border-dvivid-border-light rounded-input bg-white">
                    {models.map(m => <option key={m.id} value={m.id}>{m.label} · ${m.pricePer1kUsd.toFixed(2)}/1K</option>)}
                  </select>
                  <button type="button" onClick={() => humanizeSelection(i, selMode)} disabled={sv.busy || disabled}
                    className="px-2.5 py-1 text-[11px] font-semibold rounded-button bg-dvivid-primary text-white hover:bg-dvivid-primary-hover disabled:opacity-50 whitespace-nowrap">
                    {sv.busy ? "Humanizing…" : "Humanize Selection"}
                  </button>
                </div>
                {sv.error && <p className="mt-1 text-[10px] text-dvivid-error">{sv.error}</p>}
              </div>
            )}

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
              <div className="flex items-start gap-2">
                <input type="checkbox" checked={checked.has(i)} onChange={() => toggleChecked(i)}
                  disabled={!!batch?.running}
                  aria-label={`Select paragraph ${i + 1}`}
                  className="mt-1.5 accent-dvivid-primary shrink-0" />
                <p data-para-text className="whitespace-pre-wrap flex-1 min-w-0">
                  <FlaggedText text={p} flagged={flaggedSentences} />
                </p>
              </div>
            )}
            {s.compare && orig && orig !== p && (
              <p className="mt-1.5 whitespace-pre-wrap rounded-input border border-dvivid-border-light bg-dvivid-surface-alt/70 px-3 py-2 text-[13px] text-dvivid-text-secondary">
                <span className="block text-[10px] font-semibold uppercase tracking-wide text-dvivid-text-muted mb-0.5">Original</span>
                {orig}
              </p>
            )}
            {(pills.length > 0 || isLocked || s.preSplice != null) && (
              <div className="mt-1 flex flex-wrap items-center gap-1">
                {isLocked && (
                  <span className="px-1.5 py-0.5 rounded-sm border border-dvivid-border-light bg-dvivid-surface-alt text-[10px] font-semibold text-dvivid-text-secondary">
                    Locked — skipped by batch re-humanize
                  </span>
                )}
                {s.preSplice != null && (
                  <button type="button" onClick={() => undoSplice(i)}
                    className="px-1.5 py-0.5 rounded-sm border border-amber-300 bg-amber-50 text-[10px] font-semibold text-amber-700 hover:bg-amber-100">
                    ↩ Undo last change
                  </button>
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
            {/* ---------- always-visible action strip ---------- */}
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
              <div className="relative">
                <button type="button" disabled={disabled || s.busy}
                  onClick={() => patch(i, { menuOpen: !s.menuOpen })}
                  className={stripBtn}>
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
              {editable && (
                <button type="button" disabled={disabled || s.busy}
                  onClick={() => patch(i, { editing: true, editDraft: p, menuOpen: false })}
                  className={stripBtn}>
                  Edit
                </button>
              )}
              <button type="button" disabled={disabled}
                onClick={() => onToggleLock(i)}
                className={`${stripBtn} ${isLocked ? "!text-dvivid-primary" : ""}`}>
                {isLocked ? "Unlock" : "Lock"}
              </button>
              {editable && orig && (
                <>
                  <button type="button" disabled={disabled}
                    onClick={() => patch(i, { compare: !s.compare })}
                    className={stripBtn}>
                    Compare
                  </button>
                  <button type="button" disabled={disabled}
                    onClick={() => revert(i)}
                    className="text-[11px] font-medium text-dvivid-text-secondary hover:text-dvivid-warning disabled:opacity-40">
                    {s.reverted ? "Undo Revert" : "Revert"}
                  </button>
                </>
              )}
            </div>
            {s.error && <p className="text-[11px] text-dvivid-error mt-0.5">{s.error}</p>}
          </div>
        );
      })}
      </div>
    </div>
  );
}
