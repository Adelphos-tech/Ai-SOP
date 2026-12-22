"use client";

// ============================================================
// Shared Humanizer Fine-Tune controls — used by both the
// application HumanizerPanel and the standalone /humanizer studio.
// Pre-humanize: a collapsed-by-default preset bar (strength /
// region / word lock / Writing DNA).
// ============================================================

import { useState } from "react";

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
  const premiumTip = "Titan & Apex use Ryne's fixed style — the read-only QA audit flags any issues after the rewrite.";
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
            title="How closely the rewrite must match the original word count (Balanced honors it in Ryne settings; other modes get word-count warnings)" />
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
            Balanced = cleanest control &amp; phrasing · Titan/Apex = strongest AI bypass.
          </p>
        </div>
      )}
    </div>
  );
}

