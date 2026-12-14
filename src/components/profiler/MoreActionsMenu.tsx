"use client";

import { useEffect, useRef, useState } from "react";
import { MoreHorizontal, Trash2, UploadCloud } from "lucide-react";

/**
 * Compact "⋯ More Actions" dropdown for the profiler detail header.
 * Lightweight (no Radix) — closes on outside click / Escape.
 */
export default function MoreActionsMenu({ onUploadDocs, onDelete }: {
  onUploadDocs: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDocClick); document.removeEventListener("keydown", onKey); };
  }, [open]);

  const itemCls = "flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-dvivid-surface-alt";

  return (
    <div ref={rootRef} className="relative">
      <button type="button" onClick={() => setOpen(v => !v)} aria-haspopup="menu" aria-expanded={open} aria-label="More actions"
        className="inline-flex h-9 w-9 items-center justify-center rounded-button border border-dvivid-border text-dvivid-text-secondary hover:border-dvivid-primary hover:text-dvivid-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-dvivid-primary/40">
        <MoreHorizontal className="h-4 w-4" />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-30 mt-1 w-56 overflow-hidden rounded-card border border-dvivid-border bg-white py-1 shadow-card">
          <button type="button" role="menuitem" className={`${itemCls} text-dvivid-text-primary`}
            onClick={() => { setOpen(false); onUploadDocs(); }}>
            <UploadCloud className="h-4 w-4 text-dvivid-primary" /> Upload More Documents
          </button>
          <button type="button" role="menuitem" className={`${itemCls} text-dvivid-error`}
            onClick={() => { setOpen(false); onDelete(); }}>
            <Trash2 className="h-4 w-4" /> Delete Profile
          </button>
        </div>
      )}
    </div>
  );
}
