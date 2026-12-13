"use client";

// ============================================================
// UniversityCombobox — global university picker backed by
// GET /api/profiler/universities/search (MySQL cache → local ~10k
// index → ROR fallback). Falls back to "+ Add manually" inline
// fields when the institution isn't in any directory.
// ============================================================

import { useEffect, useRef, useState } from "react";
import { inputClass } from "../ui/FormField";

export interface UniversityPick {
  canonicalName: string;
  country: string | null;
  officialDomain: string | null;
  cachedStatus?: string | null;
}

interface Props {
  value: string;
  onPick: (pick: { name: string; domain: string | null; country?: string | null }) => void;
  placeholder?: string;
  disabled?: boolean;
  id?: string;
}

export function UniversityCombobox({ value, onPick, placeholder, disabled, id }: Props) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<UniversityPick[]>([]);
  const [loading, setLoading] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualName, setManualName] = useState("");
  const [manualWebsite, setManualWebsite] = useState("");
  const [manualSaving, setManualSaving] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Debounced search — also populates the dropdown on open with the
  // 15 most recently cached universities (empty q).
  useEffect(() => {
    if (!open) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(async () => {
      setLoading(true);
      try {
        const res = await fetch(`/api/profiler/universities/search?q=${encodeURIComponent(value.trim())}`);
        const data = res.ok ? await res.json() : null;
        setItems(Array.isArray(data?.universities) ? data.universities : []);
      } catch {
        setItems([]);
      } finally {
        setLoading(false);
      }
    }, 200);
    return () => { if (debounceRef.current) clearTimeout(debounceRef.current); };
  }, [open, value]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
        setManualOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  const q = value.trim().toLowerCase();
  const exactMatch = items.some((u) => u.canonicalName.toLowerCase() === q);
  const showManual = q.length > 0 && !exactMatch;

  function select(u: UniversityPick) {
    onPick({ name: u.canonicalName, domain: u.officialDomain, country: u.country });
    setOpen(false);
    setManualOpen(false);
  }

  async function saveManual() {
    const name = manualName.trim();
    if (!name || manualSaving) return;
    setManualSaving(true);
    try {
      const res = await fetch("/api/profiler/universities/manual", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ canonicalName: name, officialWebsite: manualWebsite.trim() || undefined }),
      });
      const data = await res.json();
      if (res.ok && data?.university) {
        onPick({ name: data.university.canonicalName, domain: data.university.officialDomain ?? null, country: data.university.country ?? null });
        setOpen(false);
        setManualOpen(false);
        setManualWebsite("");
      }
    } catch { /* leave the fields for a retry */ }
    finally { setManualSaving(false); }
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (!open && (e.key === "ArrowDown" || e.key === "Enter")) { setOpen(true); return; }
    if (e.key === "ArrowDown") { e.preventDefault(); setHighlight((h) => Math.min(h + 1, items.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setHighlight((h) => Math.max(h - 1, 0)); }
    else if (e.key === "Enter" && items[highlight]) { e.preventDefault(); select(items[highlight]); }
    else if (e.key === "Escape") { setOpen(false); setManualOpen(false); }
  }

  return (
    <div ref={rootRef} className="relative">
      <input
        id={id}
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="list"
        className={inputClass}
        value={value}
        disabled={disabled}
        placeholder={placeholder ?? "Target university — search worldwide…"}
        onChange={(e) => { onPick({ name: e.target.value, domain: null, country: null }); setOpen(true); setHighlight(0); }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
      />
      {open && !disabled && (
        <div className="absolute z-40 mt-1 w-full max-h-72 overflow-auto rounded-lg border border-slate-200 bg-white shadow-lg">
          {loading && <div className="px-3 py-2 text-xs text-slate-400">Searching…</div>}
          {!loading && items.length === 0 && !q && (
            <div className="px-3 py-2 text-xs text-slate-400">Start typing a university name…</div>
          )}
          {!loading && items.length === 0 && q && !manualOpen && (
            <div className="px-3 py-2 text-xs text-slate-400">No matches worldwide.</div>
          )}
          <ul role="listbox">
            {items.map((u, i) => (
              <li key={`${u.officialDomain ?? u.canonicalName}-${i}`} role="option" aria-selected={i === highlight}>
                <button
                  type="button"
                  className={`w-full px-3 py-2 text-left hover:bg-slate-50 ${i === highlight ? "bg-slate-50" : ""}`}
                  onMouseDown={(e) => { e.preventDefault(); select(u); }}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-medium text-slate-800">{u.canonicalName}</span>
                    {u.cachedStatus && (
                      <span className="shrink-0 rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-700">Cached</span>
                    )}
                  </span>
                  <span className="block truncate text-xs text-slate-500">
                    {[u.country, u.officialDomain].filter(Boolean).join(" · ")}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {showManual && !manualOpen && (
            <button
              type="button"
              className="block w-full border-t border-slate-100 px-3 py-2 text-left text-sm text-indigo-600 hover:bg-indigo-50"
              onMouseDown={(e) => { e.preventDefault(); setManualName(value.trim()); setManualOpen(true); }}
            >
              + Add “{value.trim()}” manually
            </button>
          )}
          {manualOpen && (
            <div className="border-t border-slate-100 p-3 space-y-2" onMouseDown={(e) => e.preventDefault()}>
              <input
                className={inputClass}
                placeholder="University name"
                value={manualName}
                onChange={(e) => setManualName(e.target.value)}
              />
              <input
                className={inputClass}
                placeholder="Official website (e.g. college.edu) — optional"
                value={manualWebsite}
                onChange={(e) => setManualWebsite(e.target.value)}
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  className="rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
                  disabled={!manualName.trim() || manualSaving}
                  onClick={saveManual}
                >
                  {manualSaving ? "Saving…" : "Save & select"}
                </button>
                <button
                  type="button"
                  className="rounded-md px-3 py-1.5 text-xs text-slate-500 hover:bg-slate-100"
                  onClick={() => setManualOpen(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
