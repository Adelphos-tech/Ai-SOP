"use client";

// ============================================================
// Shared Humanizer Fine-Tune controls — used by both the
// application HumanizerPanel and the standalone /humanizer studio.
// Pre-humanize: a collapsed-by-default preset bar (strength /
// region / word lock / Writing DNA). Post-humanize: per-paragraph
// polish chips + compare + revert — OpenAI only, zero Ryne spend.
// ============================================================

import { useMemo, useState } from "react";
import { countWords } from "@/lib/writing-review/document-structure";

export interface FineTuneState {
  strength: "conservative" | "standard" | "strong";
  lengthLock: "strict" | "standard" | "flexible";
  country: string;   // "" = auto/inherit
  useWritingDna: boolean;
}

export const defaultFineTune = (): FineTuneState => ({
  strength: "standard", lengthLock: "standard", country: "", useWritingDna: false,
});

const STRENGTHS = [
  { id: "conservative", label: "Conservative" },
  { id: "standard", label: "Standard" },
  { id: "strong", label: "Strong" },
] as const;
const LOCKS = [
  { id: "strict", label: "Strict ±5%" },
  { id: "standard", label: "Standard" },
  { id: "flexible", label: "Flexible" },
] as const;
const COUNTRIES = [
  { id: "", label: "Auto" },
  { id: "US", label: "United States" },
  { id: "UK", label: "United Kingdom" },
  { id: "Canada", label: "Canada" },
  { id: "Australia", label: "Australia" },
  { id: "General", label: "General" },
] as const;

const seg = (active: boolean) =>
  `px-2.5 py-1 text-xs font-medium rounded-button border transition-colors ${
    active ? "border-dvivid-primary/50 bg-dvivid-primary-light text-dvivid-primary" : "border-dvivid-border-light text-dvivid-text-secondary hover:bg-gray-50"}`;
const segWrap = "inline-flex items-center gap-1";

function SegRow<T extends string>({ label, options, value, onChange, disabled, title }: {
  label: string; options: readonly { id: T; label: string }[]; value: T;
  onChange: (v: T) => void; disabled?: boolean; title?: string;
}) {
  return (
    <div className="flex items-center gap-2" title={title}>
      <span className="text-xs font-medium text-dvivid-text-secondary whitespace-nowrap">{label}</span>
      <div className={segWrap}>
        {options.map(o => (
          <button key={o.id} type="button" disabled={disabled} onClick={() => onChange(o.id)}
            className={`${seg(value === o.id)} disabled:opacity-40 disabled:cursor-not-allowed`}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Collapsed-by-default preset bar above the Humanize action. */
export function FineTuneBar({ value, onChange, mode, autoCountry, writingDnaAvailable }: {
  value: FineTuneState;
  onChange: (v: FineTuneState) => void;
  /** Selected Ryne mode — balanced-only controls disable on titan/apex. */
  mode: string;
  /** Country label for the "Auto" option — e.g. the application's target. */
  autoCountry?: string | null;
  /** Authentic student writing exists (Application context). */
  writingDnaAvailable?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const balanced = mode === "balanced";
  const premiumTip = "Titan & Apex use Ryne's fixed style — post-humanize cleanup handles polish, spelling & length.";
  const regionLabel = value.country || (autoCountry ? `Auto (${autoCountry})` : "Auto");
  const summary = `${STRENGTHS.find(s => s.id === value.strength)?.label} · ${regionLabel} · ${LOCKS.find(l => l.id === value.lengthLock)?.label}`;

  return (
    <div className="border border-dvivid-border-light rounded-card bg-dvivid-surface-alt/60">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}
        className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-dvivid-surface-alt rounded-card">
        <span className="text-xs font-semibold text-dvivid-text-primary">Fine-Tune Settings</span>
        <span className="text-[11px] text-dvivid-text-muted truncate">{summary}</span>
        <span className={`ml-auto text-dvivid-text-muted text-xs transition-transform ${open ? "rotate-180" : ""}`}>▾</span>
      </button>
      {open && (
        <div className="px-3 pb-3 pt-1 space-y-2.5 border-t border-dvivid-border-light">
          <SegRow label="Rewrite Strength" options={STRENGTHS} value={value.strength}
            onChange={strength => onChange({ ...value, strength })}
            disabled={!balanced} title={balanced ? "How far Ryne may rephrase (Balanced only)" : premiumTip} />
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-dvivid-text-secondary whitespace-nowrap">Target Region</span>
            <select value={value.country} onChange={e => onChange({ ...value, country: e.target.value })}
              className="border border-dvivid-border-light rounded-input px-2 py-1 text-xs bg-white focus:outline-none focus-visible:shadow-focus">
              {COUNTRIES.map(c => (
                <option key={c.id} value={c.id}>
                  {c.id === "" ? (autoCountry ? `Auto (${autoCountry})` : "Auto") : c.label}
                </option>
              ))}
            </select>
          </div>
          <SegRow label="Word Limit" options={LOCKS} value={value.lengthLock}
            onChange={lengthLock => onChange({ ...value, lengthLock })}
            title="How closely the rewrite must match the original word count (enforced by post-polish on every model)" />
          {writingDnaAvailable && (
            <label className={`flex items-center gap-2 ${balanced ? "" : "opacity-40 cursor-not-allowed"}`}
              title={balanced ? "Match the student's own writing style (Balanced only)" : premiumTip}>
              <input type="checkbox" className="accent-dvivid-primary" disabled={!balanced}
                checked={value.useWritingDna && balanced}
                onChange={e => onChange({ ...value, useWritingDna: e.target.checked })} />
              <span className="text-xs font-medium text-dvivid-text-secondary">Match Student Style (Writing DNA)</span>
            </label>
          )}
          <p className="text-[11px] text-dvivid-text-muted">
            Balanced = cleanest control &amp; phrasing · Titan/Apex = strongest AI bypass + automatic post-polish.
          </p>
        </div>
      )}
    </div>
  );
}

// ---------- Per-paragraph polish ----------

const PRESETS = [
  { id: "fix_clarity", label: "Fix Clarity" },
  { id: "fix_tense_facts", label: "Fix Tense & Facts" },
  { id: "more_formal", label: "More Formal" },
  { id: "trim_words", label: "Trim Words" },
] as const;

interface ParaState { open: boolean; compare: boolean; reverted: boolean; busy: boolean; error: string | null; instruction: string; preRevert?: string }

const blank: ParaState = { open: false, compare: false, reverted: false, busy: false, error: null, instruction: "" };

/** Humanized draft rendered as interactive paragraph blocks. Each
 *  block can be polished via the OpenAI endpoint, compared against
 *  the same-index original paragraph, or reverted in one click. */
export function ParagraphPolisher({ text, originalText, onChange, country, disabled }: {
  text: string;
  originalText: string;
  onChange: (next: string) => void;
  country?: string;
  disabled?: boolean;
}) {
  const paras = useMemo(() => text.split(/\n{2,}/), [text]);
  const originals = useMemo(() => originalText.split(/\n{2,}/), [originalText]);
  const [st, setSt] = useState<Record<number, ParaState>>({});
  const patch = (i: number, p: Partial<ParaState>) => setSt(s => ({ ...s, [i]: { ...blank, ...s[i], ...p } }));

  const apply = async (i: number, preset: string, instruction?: string) => {
    patch(i, { busy: true, error: null });
    try {
      const res = await fetch("/api/writing-review/polish-paragraph", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          originalParagraph: originals[i],
          currentParagraph: paras[i],
          preset,
          instruction,
          country: country || undefined,
          targetWords: originals[i] ? countWords(originals[i]) : undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        patch(i, { busy: false, error: data.error || "Polish failed — try again." });
        return;
      }
      const next = [...paras];
      next[i] = data.revisedText;
      patch(i, { busy: false, error: null, reverted: false });
      onChange(next.join("\n\n"));
    } catch {
      patch(i, { busy: false, error: "Network error — your text is unchanged." });
    }
  };

  const revert = (i: number) => {
    const p = { ...blank, ...st[i] };
    const next = [...paras];
    if (p.reverted) {                 // Undo Revert → restore what was there
      next[i] = p.preRevert ?? paras[i];
      patch(i, { reverted: false });
    } else {
      if (!originals[i]) return;
      setSt(s => ({ ...s, [i]: { ...blank, ...s[i], reverted: true, preRevert: paras[i] } }));
      next[i] = originals[i];
    }
    onChange(next.join("\n\n"));
  };

  return (
    <div className="space-y-3 text-[15px] leading-relaxed text-dvivid-text-primary">
      {paras.map((p, i) => {
        const s = { ...blank, ...st[i] };
        const orig = originals[i];
        return (
          <div key={i} className="group relative">
            <p className="whitespace-pre-wrap">{p}</p>
            {s.compare && orig && orig !== p && (
              <p className="mt-1.5 whitespace-pre-wrap rounded-input border border-dvivid-border-light bg-dvivid-surface-alt/70 px-3 py-2 text-[13px] text-dvivid-text-secondary">
                <span className="block text-[10px] font-semibold uppercase tracking-wide text-dvivid-text-muted mb-0.5">Original</span>
                {orig}
              </p>
            )}
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              {!s.open ? (
                <button type="button" disabled={disabled} onClick={() => patch(i, { open: true })}
                  className="text-[11px] font-medium text-dvivid-text-muted opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity hover:text-dvivid-primary disabled:opacity-40">
                  ✦ Fine-tune
                </button>
              ) : (
                <div className="w-full space-y-1.5 rounded-input border border-dvivid-border-light bg-white px-2.5 py-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {PRESETS.map(pr => (
                      <button key={pr.id} type="button" disabled={s.busy || disabled}
                        onClick={() => apply(i, pr.id)}
                        className="px-2 py-0.5 text-[11px] font-medium rounded-button border border-dvivid-border-light text-dvivid-text-secondary hover:border-dvivid-primary hover:text-dvivid-primary disabled:opacity-40">
                        {s.busy ? "…" : pr.label}
                      </button>
                    ))}
                    <button type="button" disabled={!orig || disabled} onClick={() => patch(i, { compare: !s.compare })}
                      className={`px-2 py-0.5 text-[11px] font-medium rounded-button border ${s.compare ? "border-dvivid-primary/50 bg-dvivid-primary-light text-dvivid-primary" : "border-dvivid-border-light text-dvivid-text-secondary hover:text-dvivid-primary"} disabled:opacity-40`}>
                      Compare
                    </button>
                    {orig && (
                      <button type="button" disabled={disabled} onClick={() => revert(i)}
                        className="px-2 py-0.5 text-[11px] font-medium rounded-button border border-dvivid-border-light text-dvivid-text-secondary hover:text-dvivid-warning disabled:opacity-40">
                        {s.reverted ? "Undo Revert" : "Revert"}
                      </button>
                    )}
                    <button type="button" onClick={() => patch(i, { open: false, error: null })}
                      className="ml-auto text-[11px] text-dvivid-text-muted hover:text-dvivid-text-primary">Close</button>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <input
                      value={s.instruction}
                      onChange={e => patch(i, { instruction: e.target.value })}
                      onKeyDown={e => { if (e.key === "Enter" && s.instruction.trim() && !s.busy) apply(i, "custom", s.instruction.trim()); }}
                      maxLength={300}
                      placeholder="e.g. Already graduated in June 2026 — make past tense"
                      className="flex-1 border border-dvivid-border-light rounded-input px-2 py-1 text-xs focus:outline-none focus-visible:shadow-focus"
                    />
                    <button type="button" disabled={s.busy || disabled || !s.instruction.trim()}
                      onClick={() => apply(i, "custom", s.instruction.trim())}
                      className="px-2.5 py-1 text-[11px] font-medium rounded-button bg-dvivid-primary text-white hover:bg-dvivid-primary-hover disabled:opacity-40">
                      {s.busy ? "…" : "Apply"}
                    </button>
                  </div>
                  {s.error && <p className="text-[11px] text-dvivid-error">{s.error}</p>}
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
