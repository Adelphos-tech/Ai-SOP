"use client";

import { ChevronDown, ChevronUp, Pencil, Trash2 } from "lucide-react";

const SOURCE_LABEL: Record<string, string> = { ai: "AI suggested", default: "Core SOP", counselor: "Counselor" };

/**
 * Compact view-first question row — collapsed shows the question,
 * hint, category/source pills, required toggle and edit/delete icons;
 * expanded shows the inline prompt textarea + helper-text input.
 */
export default function QuestionCard({ q, index, total, answer, editing, onToggleEdit, onChange, onMove, onDelete }: {
  q: any;
  index: number;
  total: number;
  answer?: string;
  editing: boolean;
  onToggleEdit: () => void;
  onChange: (field: string, v: any) => void;
  onMove: (dir: -1 | 1) => void;
  onDelete: () => void;
}) {
  const iconBtn = "rounded p-1 text-dvivid-text-muted hover:text-dvivid-primary hover:bg-dvivid-surface-alt disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-dvivid-text-muted";
  return (
    <div className="flex items-start gap-2 bg-white border border-dvivid-border rounded-card px-3.5 py-3">
      <div className="flex flex-col items-center gap-0.5 pt-0.5">
        <span className="inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-dvivid-surface-alt px-1 text-[11px] font-semibold text-dvivid-text-secondary">
          Q{index + 1}
        </span>
        <button type="button" onClick={() => onMove(-1)} disabled={index === 0} className={iconBtn} aria-label="Move up">
          <ChevronUp className="h-3.5 w-3.5" />
        </button>
        <button type="button" onClick={() => onMove(1)} disabled={index === total - 1} className={iconBtn} aria-label="Move down">
          <ChevronDown className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="min-w-0 flex-1">
        {editing ? (
          <div className="space-y-1.5">
            <textarea value={q.prompt} rows={2} autoFocus
              onChange={e => onChange("prompt", e.target.value)}
              className="w-full px-2 py-1.5 border border-dvivid-border-light rounded text-sm focus:outline-none focus:shadow-focus" />
            <input value={q.helperText ?? ""} placeholder="Helper text (optional)"
              onChange={e => onChange("helperText", e.target.value)}
              className="w-full px-2 py-1 border border-dvivid-border-light rounded text-xs text-dvivid-text-secondary focus:outline-none" />
          </div>
        ) : (
          <button type="button" onClick={onToggleEdit} className="block w-full text-left focus-visible:outline-none">
            <p className="text-sm text-dvivid-text-primary">{q.prompt || <span className="text-dvivid-text-muted">(empty question — click to edit)</span>}</p>
            {q.helperText && <p className="mt-0.5 text-xs text-dvivid-text-muted">{q.helperText}</p>}
          </button>
        )}

        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="px-1.5 py-0.5 bg-dvivid-surface-alt rounded text-dvivid-text-secondary">{q.category}</span>
          <span className="text-dvivid-text-muted">{SOURCE_LABEL[q.source] ?? "Counselor"}</span>
          <button type="button" aria-pressed={!!q.required} onClick={() => onChange("required", !q.required)}
            className={`px-2 py-0.5 rounded-full border font-medium transition-colors ${q.required
              ? "border-dvivid-primary/50 bg-dvivid-primary-light text-dvivid-primary"
              : "border-dvivid-border text-dvivid-text-muted hover:border-dvivid-primary/50 hover:text-dvivid-primary"}`}>
            {q.required ? "Required for SOP" : "Required"}
          </button>
        </div>

        {answer != null && (
          <div className="mt-2 border-l-2 border-dvivid-primary/40 bg-dvivid-primary-light/20 rounded-r px-3 py-2">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-dvivid-primary mb-0.5">Student&apos;s answer</p>
            <p className="text-sm text-dvivid-text-secondary whitespace-pre-wrap">{answer}</p>
          </div>
        )}
      </div>

      <div className="flex flex-col items-center gap-1 pt-0.5">
        <button type="button" onClick={onToggleEdit} className={iconBtn} aria-label={editing ? "Done editing" : "Edit question"}>
          <Pencil className="h-3.5 w-3.5" />
        </button>
        <button type="button" onClick={onDelete} className={`${iconBtn} hover:text-dvivid-error`} aria-label="Delete question">
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
