"use client";

import { ChevronDown, Trash2 } from "lucide-react";

/**
 * Collapsible editable profile card — collapsed shows a scannable
 * 1–2 line summary (title / subtitle / source hint); expanded shows
 * the full edit fields plus a remove icon.
 */
export default function ProfileSectionCard({ title, subtitle, source, open, onToggle, onRemove, children }: {
  title: string;
  subtitle?: string;
  source?: string;
  open: boolean;
  onToggle: () => void;
  onRemove: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="border border-dvivid-border rounded-card bg-white">
      <button type="button" onClick={onToggle} aria-expanded={open}
        className="flex w-full items-start justify-between gap-3 px-3.5 py-3 text-left rounded-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-dvivid-primary/40">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-dvivid-text-primary">{title}</p>
          {subtitle && <p className="mt-0.5 truncate text-xs text-dvivid-text-secondary">{subtitle}</p>}
          {source && <p className="mt-0.5 text-[11px] text-dvivid-text-muted">Source: {source}</p>}
        </div>
        <ChevronDown className={`mt-0.5 h-4 w-4 shrink-0 text-dvivid-text-muted transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div className="border-t border-dvivid-border-light px-3.5 pb-3.5 pt-3">
          <div className="grid sm:grid-cols-2 gap-2.5">{children}</div>
          <div className="mt-3 flex justify-end">
            <button type="button" onClick={onRemove}
              className="inline-flex items-center gap-1 text-xs text-dvivid-error hover:underline">
              <Trash2 className="h-3.5 w-3.5" /> Remove
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
