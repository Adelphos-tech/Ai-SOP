"use client";

// ============================================================
// /universities — manage the cached university SOP guidelines.
// Search / filter / add (auto-fetch or manual) / edit / refresh /
// delete, backed by /api/universities on the shared
// profiler_university_guidelines cache.
// ============================================================

import { useCallback, useEffect, useRef, useState } from "react";
import {
  PageContainer, PageHeader, PrimaryButton, SecondaryButton, DangerButton,
  LoadingRows, ErrorState, EmptyState,
} from "@/components/ui";
import { inputClass } from "@/components/ui/FormField";
import { UniversityCombobox } from "@/components/profiler/UniversityCombobox";

type RuleStatus = "FOUND" | "NOT_FOUND" | "PENDING";
interface DegreeNotes { undergraduate: string | null; graduate: string | null; mba: string | null; phd: string | null }
interface Guidelines {
  wordLimitMin: number | null; wordLimitMax: number | null; pageLimit: number | null;
  formattingRules: string[]; requiredTopics: string[]; explicitDonts: string[];
  degreeNotes: DegreeNotes; summary: string;
}
interface University {
  id: string; canonicalName: string; country: string | null; officialDomain: string | null;
  lookupStatus: RuleStatus; source: "cached" | "custom"; guidelines: Guidelines;
  sourceUrls: { title: string; url: string }[]; highlights: string[];
  createdAt: string; updatedAt: string;
}

const LOOKUP_TEXT: Record<RuleStatus, string> = {
  FOUND: "Official rules saved",
  NOT_FOUND: "Standard format",
  PENDING: "Not checked yet",
};
const LOOKUP_TONE: Record<RuleStatus, string> = {
  FOUND: "text-dvivid-success",
  NOT_FOUND: "text-dvivid-text-muted",
  PENDING: "text-dvivid-warning",
};

const fmtDate = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
};
const linesToList = (s: string) => s.split("\n").map((x) => x.trim()).filter(Boolean);
const numOrNull = (s: string) => { const n = Number(s.trim()); return s.trim() && Number.isFinite(n) ? n : null; };

function SourceBadge({ source }: { source: "cached" | "custom" }) {
  return (
    <span className={`inline-flex px-2.5 py-0.5 rounded-full text-[11px] font-medium ${
      source === "cached" ? "bg-dvivid-primary-light text-dvivid-primary" : "bg-dvivid-surface-alt text-dvivid-text-secondary"
    }`}>
      {source === "cached" ? "Cached" : "Custom"}
    </span>
  );
}

function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div className={`relative bg-white rounded-card shadow-card w-full ${wide ? "max-w-2xl" : "max-w-md"} max-h-[90vh] overflow-y-auto p-5 sm:p-6`}>
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-base font-semibold text-dvivid-text-primary">{title}</h2>
          <button onClick={onClose} aria-label="Close" className="text-dvivid-text-muted hover:text-dvivid-text-primary text-xl leading-none px-1">×</button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ---------- Add University modal ----------

function AddUniversityModal({ onClose, onAdded }: { onClose: () => void; onAdded: (u: University) => void }) {
  const [tab, setTab] = useState<"fetch" | "manual">("fetch");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [existingId, setExistingId] = useState<string | null>(null);

  // fetch tab
  const [name, setName] = useState("");
  const [domain, setDomain] = useState<string | null>(null);
  const [country, setCountry] = useState<string | null>(null);

  // manual tab
  const [mName, setMName] = useState("");
  const [mCountry, setMCountry] = useState("");
  const [mWebsite, setMWebsite] = useState("");
  const [mSummary, setMSummary] = useState("");
  const [mMin, setMMin] = useState("");
  const [mMax, setMMax] = useState("");
  const [mPages, setMPages] = useState("");
  const [mTopics, setMTopics] = useState("");

  async function submit(body: any) {
    setBusy(true); setError(""); setExistingId(null);
    try {
      const res = await fetch("/api/universities", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409) { setError(data.error || "Already saved."); setExistingId(data.existingId ?? null); return; }
      if (!res.ok) throw new Error(data.error || "Couldn't add this university — please try again.");
      onAdded(data.university);
      onClose();
    } catch (e: any) {
      setError(e?.message ?? "Couldn't add this university — please try again.");
    } finally { setBusy(false); }
  }

  return (
    <Modal title="Add University" onClose={onClose} wide>
      <div className="flex gap-1.5 mb-4" role="tablist" aria-label="Add mode">
        {([["fetch", "Search & Auto-Fetch"], ["manual", "Add Manually"]] as const).map(([v, label]) => (
          <button key={v} role="tab" aria-selected={tab === v} onClick={() => { setTab(v); setError(""); setExistingId(null); }}
            className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${tab === v ? "bg-dvivid-primary text-white border-dvivid-primary" : "bg-white text-dvivid-text-secondary border-dvivid-border hover:border-dvivid-primary/60"}`}>
            {label}
          </button>
        ))}
      </div>

      {tab === "fetch" ? (
        <div>
          <p className="text-xs text-dvivid-text-muted mb-3">
            Search worldwide and we'll check the university's official website once for SOP rules — saved for the whole team.
          </p>
          <label className="block text-xs text-dvivid-text-secondary mb-1">University</label>
          <UniversityCombobox
            value={name}
            disabled={busy}
            placeholder="Start typing a university name…"
            onPick={({ name: n, domain: d, country: c }) => { setName(n); setDomain(d); setCountry(c ?? null); }}
          />
          {(domain || country) && (
            <p className="mt-2 text-xs text-dvivid-text-muted">
              {[country, domain].filter(Boolean).join(" · ")}
            </p>
          )}
          <div className="mt-4 flex items-center gap-2">
            <PrimaryButton disabled={!name.trim() || busy}
              onClick={() => submit({ mode: "fetch", universityName: name.trim(), officialDomain: domain, country })}>
              {busy ? "Checking official site…" : "Fetch & Save Guidelines"}
            </PrimaryButton>
            <SecondaryButton onClick={onClose} disabled={busy}>Cancel</SecondaryButton>
          </div>
          {busy && <p className="mt-2 text-xs text-dvivid-text-muted" role="status">Searching the official website — this can take up to a minute.</p>}
        </div>
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-dvivid-text-secondary mb-1">University name *</label>
              <input className={inputClass} value={mName} onChange={(e) => setMName(e.target.value)} placeholder="e.g. Stanford University" />
            </div>
            <div>
              <label className="block text-xs text-dvivid-text-secondary mb-1">Country</label>
              <input className={inputClass} value={mCountry} onChange={(e) => setMCountry(e.target.value)} placeholder="e.g. United States" />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-xs text-dvivid-text-secondary mb-1">Website / domain</label>
              <input className={inputClass} value={mWebsite} onChange={(e) => setMWebsite(e.target.value)} placeholder="e.g. stanford.edu" />
            </div>
            <div>
              <label className="block text-xs text-dvivid-text-secondary mb-1">Word limit (min)</label>
              <input className={inputClass} inputMode="numeric" value={mMin} onChange={(e) => setMMin(e.target.value)} placeholder="e.g. 500" />
            </div>
            <div>
              <label className="block text-xs text-dvivid-text-secondary mb-1">Word limit (max)</label>
              <input className={inputClass} inputMode="numeric" value={mMax} onChange={(e) => setMMax(e.target.value)} placeholder="e.g. 1000" />
            </div>
            <div>
              <label className="block text-xs text-dvivid-text-secondary mb-1">Page limit</label>
              <input className={inputClass} inputMode="numeric" value={mPages} onChange={(e) => setMPages(e.target.value)} placeholder="e.g. 2" />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-xs text-dvivid-text-secondary mb-1">Required topics / prompts <span className="text-dvivid-text-muted">(one per line)</span></label>
              <textarea className={`${inputClass} min-h-[72px]`} value={mTopics} onChange={(e) => setMTopics(e.target.value)} placeholder="Why this program?&#10;Career goals" />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-xs text-dvivid-text-secondary mb-1">Notes / summary</label>
              <textarea className={`${inputClass} min-h-[60px]`} value={mSummary} onChange={(e) => setMSummary(e.target.value)} placeholder="Anything else counselors should know…" />
            </div>
          </div>
          <div className="flex items-center gap-2">
            <PrimaryButton disabled={!mName.trim() || busy}
              onClick={() => submit({
                mode: "manual", canonicalName: mName.trim(),
                country: mCountry.trim() || null, officialWebsite: mWebsite.trim() || null,
                guidelines: {
                  summary: mSummary, requiredTopics: linesToList(mTopics),
                  wordLimitMin: numOrNull(mMin), wordLimitMax: numOrNull(mMax), pageLimit: numOrNull(mPages),
                },
              })}>
              {busy ? "Saving…" : "Save University"}
            </PrimaryButton>
            <SecondaryButton onClick={onClose} disabled={busy}>Cancel</SecondaryButton>
          </div>
        </div>
      )}

      {error && (
        <p className="mt-3 text-sm text-dvivid-error" role="alert">
          {error}
          {existingId && <span className="text-dvivid-text-muted"> (open it from the list to edit)</span>}
        </p>
      )}
    </Modal>
  );
}

// ---------- View / Edit drawer ----------

interface EditState {
  canonicalName: string; country: string; officialDomain: string;
  summary: string; wordLimitMin: string; wordLimitMax: string; pageLimit: string;
  requiredTopics: string; formattingRules: string; explicitDonts: string;
  undergraduate: string; graduate: string; mba: string; phd: string;
}
const toEdit = (u: University): EditState => ({
  canonicalName: u.canonicalName, country: u.country ?? "", officialDomain: u.officialDomain ?? "",
  summary: u.guidelines.summary ?? "",
  wordLimitMin: u.guidelines.wordLimitMin?.toString() ?? "", wordLimitMax: u.guidelines.wordLimitMax?.toString() ?? "",
  pageLimit: u.guidelines.pageLimit?.toString() ?? "",
  requiredTopics: u.guidelines.requiredTopics.join("\n"),
  formattingRules: u.guidelines.formattingRules.join("\n"),
  explicitDonts: u.guidelines.explicitDonts.join("\n"),
  undergraduate: u.guidelines.degreeNotes.undergraduate ?? "",
  graduate: u.guidelines.degreeNotes.graduate ?? "",
  mba: u.guidelines.degreeNotes.mba ?? "",
  phd: u.guidelines.degreeNotes.phd ?? "",
});

function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <div>
      <label className="block text-xs text-dvivid-text-secondary mb-1">{label}</label>
      {children}
      {hint && <p className="mt-1 text-[11px] text-dvivid-text-muted">{hint}</p>}
    </div>
  );
}

function UniversityDrawer({ id, onClose, onChanged, onDeleted }: {
  id: string; onClose: () => void; onChanged: (u: University) => void; onDeleted: (id: string) => void;
}) {
  const [u, setU] = useState<University | null>(null);
  const [edit, setEdit] = useState<EditState | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    let live = true;
    fetch(`/api/universities/${id}`).then(async (res) => {
      const data = await res.json().catch(() => ({}));
      if (!live) return;
      if (res.ok && data.university) { setU(data.university); setEdit(toEdit(data.university)); }
      else setError(data.error || "Couldn't load this university.");
    }).catch(() => live && setError("Couldn't load this university."));
    return () => { live = false; };
  }, [id]);

  const set = (k: keyof EditState) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setEdit((prev) => prev && { ...prev, [k]: e.target.value });

  async function save() {
    if (!u || !edit || saving) return;
    setSaving(true); setNotice(""); setError("");
    try {
      const res = await fetch(`/api/universities/${u.id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          canonicalName: edit.canonicalName.trim(),
          country: edit.country.trim() || null,
          officialDomain: edit.officialDomain.trim() || null,
          guidelines: {
            summary: edit.summary,
            wordLimitMin: numOrNull(edit.wordLimitMin), wordLimitMax: numOrNull(edit.wordLimitMax),
            pageLimit: numOrNull(edit.pageLimit),
            requiredTopics: linesToList(edit.requiredTopics),
            formattingRules: linesToList(edit.formattingRules),
            explicitDonts: linesToList(edit.explicitDonts),
            degreeNotes: {
              undergraduate: edit.undergraduate || null, graduate: edit.graduate || null,
              mba: edit.mba || null, phd: edit.phd || null,
            },
          },
          lookupStatus: u.lookupStatus,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Couldn't save changes.");
      setU(data.university); setEdit(toEdit(data.university)); onChanged(data.university);
      setNotice(data.droppedLinks ? `Saved — ${data.droppedLinks} off-domain link${data.droppedLinks === 1 ? "" : "s"} removed.` : "Saved.");
    } catch (e: any) {
      setError(e?.message ?? "Couldn't save changes.");
    } finally { setSaving(false); }
  }

  async function refresh() {
    if (!u || refreshing) return;
    setRefreshing(true); setNotice(""); setError("");
    try {
      const res = await fetch(`/api/universities/${u.id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "refresh" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Refresh failed.");
      setU(data.university); setEdit(toEdit(data.university)); onChanged(data.university);
      setNotice("Guidelines refreshed from the official website.");
    } catch (e: any) {
      setError(e?.message ?? "Refresh failed.");
    } finally { setRefreshing(false); }
  }

  async function doDelete() {
    if (!u || deleting) return;
    setDeleting(true);
    try {
      const res = await fetch(`/api/universities/${u.id}`, { method: "DELETE" });
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || "Delete failed."); }
      onDeleted(u.id); onClose();
    } catch (e: any) {
      setError(e?.message ?? "Delete failed."); setConfirmDelete(false);
    } finally { setDeleting(false); }
  }

  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label="University details">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <aside className="absolute right-0 top-0 h-full w-full max-w-xl bg-white shadow-card overflow-y-auto">
        {!u || !edit ? (
          <div className="p-6">{error ? <ErrorState description={error} onRetry={onClose} /> : <LoadingRows />}</div>
        ) : (
          <div className="p-5 sm:p-6 space-y-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-lg font-semibold text-dvivid-text-primary">{u.canonicalName}</h2>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-dvivid-text-muted">
                  <SourceBadge source={u.source} />
                  <span className={LOOKUP_TONE[u.lookupStatus]}>{LOOKUP_TEXT[u.lookupStatus]}</span>
                  <span>Updated {fmtDate(u.updatedAt)}</span>
                </div>
              </div>
              <button onClick={onClose} aria-label="Close" className="text-dvivid-text-muted hover:text-dvivid-text-primary text-2xl leading-none">×</button>
            </div>

            {notice && <p role="status" className="text-sm text-dvivid-success bg-dvivid-success-light/40 border border-dvivid-success/40 rounded-input px-3 py-2">{notice}</p>}
            {error && <p role="alert" className="text-sm text-dvivid-error bg-dvivid-error-light/40 border border-dvivid-error/40 rounded-input px-3 py-2">{error}</p>}

            <section className="space-y-3">
              <h3 className="text-sm font-semibold text-dvivid-text-primary">Basic Info</h3>
              <Field label="University name"><input className={inputClass} value={edit.canonicalName} onChange={set("canonicalName")} /></Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Country"><input className={inputClass} value={edit.country} onChange={set("country")} /></Field>
                <Field label="Website / domain" hint={u.officialDomain ? "Guidelines are only fetched from this domain." : "Required for Refresh Guidelines."}>
                  <input className={inputClass} value={edit.officialDomain} onChange={set("officialDomain")} placeholder="stanford.edu" />
                </Field>
              </div>
            </section>

            <section className="space-y-3">
              <h3 className="text-sm font-semibold text-dvivid-text-primary">SOP Guidelines &amp; Word Limits</h3>
              <div className="grid grid-cols-3 gap-3">
                <Field label="Min words"><input className={inputClass} inputMode="numeric" value={edit.wordLimitMin} onChange={set("wordLimitMin")} /></Field>
                <Field label="Max words"><input className={inputClass} inputMode="numeric" value={edit.wordLimitMax} onChange={set("wordLimitMax")} /></Field>
                <Field label="Page limit"><input className={inputClass} inputMode="numeric" value={edit.pageLimit} onChange={set("pageLimit")} /></Field>
              </div>
              <Field label="Summary / counselor notes"><textarea className={`${inputClass} min-h-[72px]`} value={edit.summary} onChange={set("summary")} /></Field>
            </section>

            <section className="space-y-3">
              <h3 className="text-sm font-semibold text-dvivid-text-primary">Key Focus Areas &amp; Prompts <span className="font-normal text-dvivid-text-muted">(one per line)</span></h3>
              <Field label="Required topics / prompts"><textarea className={`${inputClass} min-h-[64px]`} value={edit.requiredTopics} onChange={set("requiredTopics")} /></Field>
              <Field label="Formatting rules"><textarea className={`${inputClass} min-h-[64px]`} value={edit.formattingRules} onChange={set("formattingRules")} /></Field>
              <Field label="Explicit don'ts"><textarea className={`${inputClass} min-h-[64px]`} value={edit.explicitDonts} onChange={set("explicitDonts")} /></Field>
            </section>

            <section className="space-y-3">
              <h3 className="text-sm font-semibold text-dvivid-text-primary">Degree-Specific Notes</h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Field label="Undergraduate"><textarea className={`${inputClass} min-h-[56px]`} value={edit.undergraduate} onChange={set("undergraduate")} /></Field>
                <Field label="Master's / Graduate"><textarea className={`${inputClass} min-h-[56px]`} value={edit.graduate} onChange={set("graduate")} /></Field>
                <Field label="MBA"><textarea className={`${inputClass} min-h-[56px]`} value={edit.mba} onChange={set("mba")} /></Field>
                <Field label="PhD"><textarea className={`${inputClass} min-h-[56px]`} value={edit.phd} onChange={set("phd")} /></Field>
              </div>
            </section>

            {u.sourceUrls.length > 0 && (
              <section>
                <h3 className="text-sm font-semibold text-dvivid-text-primary mb-2">Official Source Pages</h3>
                <ul className="space-y-1">
                  {u.sourceUrls.map((s) => (
                    <li key={s.url}><a href={s.url} target="_blank" rel="noopener noreferrer" className="text-xs text-dvivid-primary hover:underline break-all">{s.title}</a></li>
                  ))}
                </ul>
              </section>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-dvivid-border-light">
              <PrimaryButton onClick={save} disabled={saving || refreshing}>{saving ? "Saving…" : "Save Changes"}</PrimaryButton>
              <span title={u.officialDomain ? "Re-check the official website" : "Add a website first"}>
                <SecondaryButton onClick={refresh} disabled={refreshing || saving || !u.officialDomain}>
                  {refreshing ? "Refreshing…" : "Refresh Guidelines"}
                </SecondaryButton>
              </span>
              <div className="ml-auto">
                <DangerButton onClick={() => setConfirmDelete(true)} disabled={saving || refreshing}>Delete</DangerButton>
              </div>
            </div>
            {refreshing && <p className="text-xs text-dvivid-text-muted" role="status">Checking the official website — this can take up to a minute.</p>}
          </div>
        )}
      </aside>

      {confirmDelete && u && (
        <Modal title="Delete university?" onClose={() => setConfirmDelete(false)}>
          <p className="text-sm text-dvivid-text-secondary">
            Remove <strong>{u.canonicalName}</strong> and its saved SOP guidelines? Existing student profiles that mention it keep working — they'll just fall back to the standard format.
          </p>
          <div className="mt-4 flex items-center gap-2">
            <DangerButton onClick={doDelete} disabled={deleting}>{deleting ? "Deleting…" : "Delete University"}</DangerButton>
            <SecondaryButton onClick={() => setConfirmDelete(false)} disabled={deleting}>Keep It</SecondaryButton>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ---------- main page ----------

export default function UniversitiesPage() {
  const [state, setState] = useState<"loading" | "ready" | "error" | "unauth">("loading");
  const [items, setItems] = useState<University[]>([]);
  const [countries, setCountries] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [country, setCountry] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [drawerId, setDrawerId] = useState<string | null>(null);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<University | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [notice, setNotice] = useState("");
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  const first = useRef(true);

  const load = useCallback(async (q: string, c: string) => {
    try {
      const res = await fetch(`/api/universities?q=${encodeURIComponent(q)}&country=${encodeURIComponent(c)}`);
      if (res.status === 401) { setState("unauth"); return; }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "We couldn't load the universities.");
      setItems(Array.isArray(data.universities) ? data.universities : []);
      setCountries(Array.isArray(data.countries) ? data.countries : []);
      setState("ready");
    } catch { setState("error"); }
  }, []);

  useEffect(() => { load("", ""); }, [load]);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (debounce.current) clearTimeout(debounce.current);
    debounce.current = setTimeout(() => load(search, country), 250);
    return () => { if (debounce.current) clearTimeout(debounce.current); };
  }, [search, country, load]);

  const upsertItem = (u: University) => setItems((prev) => {
    const i = prev.findIndex((x) => x.id === u.id);
    if (i === -1) return [u, ...prev];
    const next = [...prev]; next[i] = u; return next;
  });
  const removeItem = (id: string) => setItems((prev) => prev.filter((x) => x.id !== id));

  async function quickRefresh(u: University) {
    if (refreshingId) return;
    setRefreshingId(u.id); setNotice("");
    try {
      const res = await fetch(`/api/universities/${u.id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "refresh" }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.university) { upsertItem(data.university); setNotice(`${u.canonicalName} refreshed.`); }
      else setNotice(data.error || `Couldn't refresh ${u.canonicalName}.`);
    } catch { setNotice(`Couldn't refresh ${u.canonicalName}.`); }
    finally { setRefreshingId(null); }
  }

  async function doDelete() {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      const res = await fetch(`/api/universities/${deleteTarget.id}`, { method: "DELETE" });
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || "Delete failed."); }
      removeItem(deleteTarget.id);
      setNotice(`${deleteTarget.canonicalName} deleted.`);
      setDeleteTarget(null);
    } catch (e: any) {
      setNotice(e?.message ?? "Delete failed."); setDeleteTarget(null);
    } finally { setDeleting(false); }
  }

  return (
    <PageContainer>
      <PageHeader
        title="Universities"
        subtitle="Saved SOP guidelines — searched once per university, reused for every future SOP at zero AI cost."
        action={
          <div className="flex items-center gap-3">
            {state === "ready" && (
              <span className="inline-flex px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-dvivid-surface-alt text-dvivid-text-secondary">
                {items.length} {items.length === 1 ? "university" : "universities"}
              </span>
            )}
            <PrimaryButton onClick={() => setAddOpen(true)}>+ Add University</PrimaryButton>
          </div>
        }
      />

      {state === "ready" && (
        <div className="flex flex-wrap items-center gap-3 mb-4">
          <input value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder="Search name, website or country…" aria-label="Search universities"
            className="w-80 max-w-full px-3 py-2 border border-dvivid-border rounded-input text-sm focus:outline-none focus:shadow-focus" />
          <select value={country} onChange={(e) => setCountry(e.target.value)} aria-label="Filter by country"
            className="px-3 py-2 border border-dvivid-border rounded-input text-sm bg-white focus:outline-none focus:shadow-focus">
            <option value="">All countries</option>
            {countries.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
      )}

      {notice && <p role="status" className="mb-3 text-sm text-dvivid-text-secondary">{notice}</p>}

      <div className="bg-white border border-dvivid-border rounded-card shadow-card overflow-hidden">
        {state === "loading" ? <LoadingRows />
          : state === "error" ? <ErrorState description="We couldn't load the universities." onRetry={() => load(search, country)} />
          : state === "unauth" ? <ErrorState title="Please sign in" description="Your session has ended — sign in again to manage universities." />
          : !items.length ? (
            <EmptyState title="No universities found"
              description={search || country ? "Try a different search or country filter." : "Click “+ Add University” to save the first one — or it will be cached automatically when an SOP is generated."} />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-dvivid-text-muted border-b border-dvivid-border-light">
                    <th className="px-4 py-3 font-medium">University</th>
                    <th className="px-4 py-3 font-medium">Country</th>
                    <th className="px-4 py-3 font-medium">Status</th>
                    <th className="px-4 py-3 font-medium">Guidelines</th>
                    <th className="px-4 py-3 font-medium">Updated</th>
                    <th className="px-4 py-3 font-medium text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-dvivid-border-light">
                  {items.map((u) => (
                    <tr key={u.id} className="hover:bg-dvivid-surface-alt/40 align-top">
                      <td className="px-4 py-3">
                        <button onClick={() => setDrawerId(u.id)} className="font-semibold text-dvivid-text-primary hover:text-dvivid-primary text-left">
                          {u.canonicalName}
                        </button>
                        <div className="mt-0.5">
                          {u.officialDomain ? (
                            <a href={`https://${u.officialDomain}`} target="_blank" rel="noopener noreferrer"
                              className="text-xs text-dvivid-primary hover:underline">{u.officialDomain}</a>
                          ) : <span className="text-xs text-dvivid-text-muted">No website saved</span>}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-dvivid-text-secondary whitespace-nowrap">{u.country || "—"}</td>
                      <td className="px-4 py-3">
                        <SourceBadge source={u.source} />
                        <div className={`mt-1 text-[11px] ${LOOKUP_TONE[u.lookupStatus]}`}>{LOOKUP_TEXT[u.lookupStatus]}</div>
                      </td>
                      <td className="px-4 py-3">
                        {u.highlights.length ? (
                          <div className="flex flex-wrap gap-1 max-w-[260px]">
                            {u.highlights.map((h) => (
                              <span key={h} className="inline-flex px-2 py-0.5 rounded-full text-[11px] bg-dvivid-primary-light text-dvivid-primary">{h}</span>
                            ))}
                          </div>
                        ) : <span className="text-xs text-dvivid-text-muted">No rules saved</span>}
                      </td>
                      <td className="px-4 py-3 text-xs text-dvivid-text-muted whitespace-nowrap">{fmtDate(u.updatedAt)}</td>
                      <td className="px-4 py-3">
                        <div className="flex justify-end gap-1.5 whitespace-nowrap">
                          <SecondaryButton onClick={() => setDrawerId(u.id)}>View / Edit</SecondaryButton>
                          <span title={u.officialDomain ? "Re-check the official website" : "Add a website first"}>
                            <SecondaryButton onClick={() => quickRefresh(u)} disabled={refreshingId === u.id || !u.officialDomain}>
                              {refreshingId === u.id ? "…" : "Refresh"}
                            </SecondaryButton>
                          </span>
                          <SecondaryButton onClick={() => setDeleteTarget(u)} aria-label={`Delete ${u.canonicalName}`}>
                            <span className="text-dvivid-error">Delete</span>
                          </SecondaryButton>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </div>

      {addOpen && <AddUniversityModal onClose={() => setAddOpen(false)} onAdded={(u) => { upsertItem(u); setNotice(`${u.canonicalName} saved.`); }} />}
      {drawerId && (
        <UniversityDrawer id={drawerId} onClose={() => setDrawerId(null)}
          onChanged={upsertItem} onDeleted={(id) => { removeItem(id); setNotice("University deleted."); }} />
      )}
      {deleteTarget && (
        <Modal title="Delete university?" onClose={() => setDeleteTarget(null)}>
          <p className="text-sm text-dvivid-text-secondary">
            Remove <strong>{deleteTarget.canonicalName}</strong> and its saved SOP guidelines? Existing student profiles that mention it keep working — they'll just fall back to the standard format.
          </p>
          <div className="mt-4 flex items-center gap-2">
            <DangerButton onClick={doDelete} disabled={deleting}>{deleting ? "Deleting…" : "Delete University"}</DangerButton>
            <SecondaryButton onClick={() => setDeleteTarget(null)} disabled={deleting}>Keep It</SecondaryButton>
          </div>
        </Modal>
      )}
    </PageContainer>
  );
}
