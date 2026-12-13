"use client";

// ============================================================
// University Guidelines — full-page, plain-English library of every
// university whose SOP rules the team has saved. Counselors can look
// up a new university, read its rules, and edit them with simple form
// controls. Saved rules apply to all future SOPs at zero AI cost.
// ============================================================

import { useCallback, useEffect, useMemo, useState } from "react";
import { PrimaryButton, SecondaryButton, LoadingRows, ErrorState, EmptyState } from "@/components/ui";
import { fetchCurrentConsultant } from "@/lib/auth/use-current-consultant";
import { UniversityCombobox } from "./UniversityCombobox";

type RuleStatus = "FOUND" | "NOT_FOUND" | "PENDING";

interface DegreeNotes { undergraduate: string | null; graduate: string | null; mba: string | null; phd: string | null; }
interface Guidelines {
  wordLimitMin: number | null; wordLimitMax: number | null; pageLimit: number | null;
  formattingRules: string[]; requiredTopics: string[]; explicitDonts: string[];
  degreeNotes: DegreeNotes; summary: string;
}
export interface UniversityRules {
  id: string; canonicalName: string; country: string | null; officialDomain: string | null;
  lookupStatus: RuleStatus; guidelines: Guidelines; sourceUrls: { title: string; url: string }[]; updatedAt: string;
}

// ---------- plain-English vocabulary ----------

const STATUS_TEXT: Record<RuleStatus, string> = {
  FOUND: "Official Rules Saved",
  NOT_FOUND: "Standard Format",
  PENDING: "Not Checked Yet",
};
const STATUS_TONE: Record<RuleStatus, string> = {
  FOUND: "bg-dvivid-success-light text-dvivid-success",
  NOT_FOUND: "bg-dvivid-surface-alt text-dvivid-text-secondary",
  PENDING: "bg-dvivid-warning-light text-dvivid-warning",
};
const DEGREES: [keyof DegreeNotes, string][] = [
  ["undergraduate", "Undergraduate"],
  ["graduate", "Master's / Graduate"],
  ["mba", "MBA"],
  ["phd", "PhD"],
];
const CRAWLER_NOTE = "No official SOP page was automatically readable from this university's website (some university sites block automated readers). If you have their official rules, click Edit Rules to save them once for the whole team.";
const SAVED_NOTE = "Saved for the whole team — applies to all future SOPs with zero AI search cost.";

const fmtNum = (n: number) => n.toLocaleString("en-US");
const fmtDate = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
};

/** "500–1,000 words · Max 2 pages" — null when no limits are saved. */
export function lengthChip(g: Guidelines | null | undefined): string | null {
  if (!g) return null;
  const parts: string[] = [];
  if (g.wordLimitMin && g.wordLimitMax) parts.push(`${fmtNum(g.wordLimitMin)}–${fmtNum(g.wordLimitMax)} words`);
  else if (g.wordLimitMax) parts.push(`Up to ${fmtNum(g.wordLimitMax)} words`);
  else if (g.wordLimitMin) parts.push(`At least ${fmtNum(g.wordLimitMin)} words`);
  if (g.pageLimit) parts.push(`Max ${g.pageLimit} page${g.pageLimit === 1 ? "" : "s"}`);
  return parts.length ? parts.join(" · ") : null;
}

function StatusPill({ status }: { status: RuleStatus }) {
  return (
    <span className={`inline-flex px-2.5 py-0.5 rounded-full text-[11px] font-medium ${STATUS_TONE[status]}`}>
      {STATUS_TEXT[status]}
    </span>
  );
}

function DomainLink({ domain }: { domain: string | null }) {
  if (!domain) return <span className="text-xs text-dvivid-text-muted">No website saved</span>;
  return (
    <a href={`https://${domain}`} target="_blank" rel="noopener noreferrer"
      className="text-xs text-dvivid-primary hover:underline">{domain}</a>
  );
}

// ============================================================
// Main tab
// ============================================================

type Filter = "" | RuleStatus;

export default function UniversityGuidelinesTab({
  initialUniversityId, onSelectUniversity, onCountChange,
}: {
  initialUniversityId?: string | null;
  onSelectUniversity?: (id: string | null) => void;
  onCountChange?: (n: number) => void;
}) {
  const [items, setItems] = useState<UniversityRules[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>("");
  const [selectedId, setSelectedId] = useState<string | null>(initialUniversityId ?? null);
  const [isAdmin, setIsAdmin] = useState(false);

  // ---- "+ Look Up a University" ----
  const [lookupOpen, setLookupOpen] = useState(false);
  const [lookupName, setLookupName] = useState("");
  const [lookupDomain, setLookupDomain] = useState<string | null>(null);
  const [lookupCountry, setLookupCountry] = useState<string | null>(null);
  const [lookupBusy, setLookupBusy] = useState(false);
  const [lookupError, setLookupError] = useState("");
  const [checkingId, setCheckingId] = useState("");

  const load = useCallback(async () => {
    setLoadError("");
    try {
      const res = await fetch("/api/profiler/university-guidelines");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "We couldn't load the saved universities.");
      const list: UniversityRules[] = Array.isArray(data.universities) ? data.universities : [];
      setItems(list);
      onCountChange?.(list.length);
    } catch (e: any) {
      setLoadError(e?.message ?? "We couldn't load the saved universities.");
    } finally { setLoading(false); }
  }, [onCountChange]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { fetchCurrentConsultant().then((c) => setIsAdmin(c?.role === "ADMIN")); }, []);

  const select = (id: string | null) => {
    setSelectedId(id);
    onSelectUniversity?.(id);
    if (typeof window !== "undefined") window.scrollTo({ top: 0 });
  };

  // Client-side search over name, country and website — the list is small.
  const searched = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter((u) =>
      u.canonicalName.toLowerCase().includes(q)
      || (u.country ?? "").toLowerCase().includes(q)
      || (u.officialDomain ?? "").toLowerCase().includes(q));
  }, [items, search]);
  const counts = useMemo(() => ({
    "": searched.length,
    FOUND: searched.filter((u) => u.lookupStatus === "FOUND").length,
    NOT_FOUND: searched.filter((u) => u.lookupStatus === "NOT_FOUND").length,
    PENDING: searched.filter((u) => u.lookupStatus === "PENDING").length,
  }), [searched]);
  const visible = filter ? searched.filter((u) => u.lookupStatus === filter) : searched;

  async function resolve(universityName: string, officialDomain: string | null, country: string | null): Promise<string | null> {
    const res = await fetch("/api/profiler/university-guidelines/resolve", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ universityName, officialDomain, country }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "We couldn't check this university right now — please try again.");
    return data.resolution?.universityId ?? null;
  }

  async function findGuidelines() {
    const name = lookupName.trim();
    if (!name || lookupBusy) return;
    setLookupBusy(true); setLookupError("");
    try {
      const id = await resolve(name, lookupDomain, lookupCountry);
      await load();
      if (id) {
        select(id);
        setLookupOpen(false); setLookupName(""); setLookupDomain(null); setLookupCountry(null);
      } else {
        setLookupError("We couldn't save this university — please try again.");
      }
    } catch (e: any) {
      setLookupError(e?.message ?? "We couldn't check this university right now — please try again.");
    } finally { setLookupBusy(false); }
  }

  async function checkNow(u: UniversityRules) {
    if (checkingId) return;
    setCheckingId(u.id);
    try {
      await resolve(u.canonicalName, u.officialDomain, u.country);
      await load();
      select(u.id);
    } catch { /* the row keeps its "Not Checked Yet" state */ }
    finally { setCheckingId(""); }
  }

  if (selectedId) {
    return (
      <UniversityDetail
        id={selectedId}
        isAdmin={isAdmin}
        onBack={() => select(null)}
        onChanged={load}
      />
    );
  }

  return (
    <div>
      {/* ---- top bar ---- */}
      <div className="flex flex-wrap items-center gap-3 mb-3">
        <input value={search} onChange={(e) => setSearch(e.target.value)}
          placeholder="Search saved universities or country…"
          aria-label="Search saved universities or country"
          className="w-80 max-w-full px-3 py-2 border border-dvivid-border rounded-input text-sm focus:outline-none focus:shadow-focus" />
        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Filter by rule type">
          {([["", "All"], ["FOUND", "Official Rules Saved"], ["NOT_FOUND", "Standard Format"], ["PENDING", "Not Checked Yet"]] as [Filter, string][]).map(([v, label]) => {
            const active = filter === v;
            return (
              <button key={v || "all"} role="tab" aria-selected={active} onClick={() => setFilter(v)}
                className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${active ? "bg-dvivid-primary text-white border-dvivid-primary" : "bg-white text-dvivid-text-secondary border-dvivid-border hover:border-dvivid-primary/60"}`}>
                {label}
                <span className={`ml-1.5 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full text-[10px] font-bold ${active ? "bg-white text-dvivid-primary" : "bg-dvivid-surface-alt text-dvivid-text-secondary"}`}>
                  {counts[v]}
                </span>
              </button>
            );
          })}
        </div>
        <div className="ml-auto">
          <PrimaryButton onClick={() => { setLookupOpen((v) => !v); setLookupError(""); }}>+ Look Up a University</PrimaryButton>
        </div>
      </div>

      {/* ---- standalone lookup ---- */}
      {lookupOpen && (
        <div className="bg-white border border-dvivid-border rounded-card shadow-card p-4 sm:p-5 mb-4">
          <p className="text-sm font-medium text-dvivid-text-primary">Look up a university</p>
          <p className="text-xs text-dvivid-text-muted mt-0.5 mb-3">
            Pick a university and we'll check its official website once for SOP rules. The result is saved for the whole team.
          </p>
          <div className="flex flex-wrap items-start gap-3">
            <div className="w-96 max-w-full">
              <UniversityCombobox
                value={lookupName}
                disabled={lookupBusy}
                placeholder="Start typing a university name…"
                onPick={({ name, domain, country }) => { setLookupName(name); setLookupDomain(domain); setLookupCountry(country ?? null); }}
              />
            </div>
            <PrimaryButton onClick={findGuidelines} disabled={!lookupName.trim() || lookupBusy}>
              {lookupBusy ? "Checking…" : "Find Official Guidelines"}
            </PrimaryButton>
            <SecondaryButton onClick={() => setLookupOpen(false)} disabled={lookupBusy}>Cancel</SecondaryButton>
          </div>
          {lookupBusy && (
            <p className="mt-3 flex items-center gap-2 text-sm text-dvivid-primary" role="status" aria-live="polite">
              <span className="inline-block h-4 w-4 border-2 border-dvivid-primary border-t-transparent rounded-full animate-spin" />
              Checking official university website… this can take up to a minute.
            </p>
          )}
          {lookupError && <p className="mt-3 text-sm text-dvivid-error" role="alert">{lookupError}</p>}
        </div>
      )}

      {/* ---- list ---- */}
      <div className="bg-white border border-dvivid-border rounded-card shadow-card overflow-hidden">
        {loading ? <LoadingRows /> : loadError ? <ErrorState description={loadError} onRetry={load} /> : !items.length ? (
          <EmptyState
            title="No universities saved yet"
            description="Universities are saved automatically the first time an SOP is generated for them — or click “+ Look Up a University” to add one now."
          />
        ) : !visible.length ? (
          <EmptyState title="No matching universities" description="Try a different search or filter." />
        ) : (
          <ul className="divide-y divide-dvivid-border-light">
            {visible.map((u) => {
              const chip = u.lookupStatus === "FOUND" ? lengthChip(u.guidelines) : null;
              return (
                <li key={u.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 sm:px-5 py-4 hover:bg-dvivid-surface-alt/40">
                  <div className="min-w-0 flex-1">
                    <button type="button" onClick={() => select(u.id)}
                      className="text-sm font-semibold text-dvivid-text-primary hover:text-dvivid-primary text-left">
                      {u.canonicalName}
                    </button>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-dvivid-text-muted">
                      <span>{u.country || "Country not set"}</span>
                      <span aria-hidden="true">·</span>
                      <DomainLink domain={u.officialDomain} />
                    </div>
                  </div>
                  {chip && (
                    <span className="inline-flex px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-dvivid-primary-light text-dvivid-primary">{chip}</span>
                  )}
                  <StatusPill status={u.lookupStatus} />
                  <span className="hidden sm:inline text-xs text-dvivid-text-muted w-24 text-right">{fmtDate(u.updatedAt)}</span>
                  {u.lookupStatus === "PENDING" ? (
                    <SecondaryButton onClick={() => checkNow(u)} disabled={!!checkingId}>
                      {checkingId === u.id ? "Checking…" : "Check Now"}
                    </SecondaryButton>
                  ) : (
                    <SecondaryButton onClick={() => select(u.id)}>View &amp; Edit</SecondaryButton>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

// ============================================================
// Detail view (read + guided edit)
// ============================================================

interface Draft {
  ruleType: "FOUND" | "NOT_FOUND";
  summary: string;
  wordLimitMin: string;
  wordLimitMax: string;
  pageLimit: string;
  requiredTopics: string[];
  formattingRules: string[];
  explicitDonts: string[];
  degreeNotes: Record<keyof DegreeNotes, string>;
  links: string[];
}

const toDraft = (u: UniversityRules): Draft => ({
  ruleType: u.lookupStatus === "FOUND" ? "FOUND" : u.lookupStatus === "NOT_FOUND" ? "NOT_FOUND" : "FOUND",
  summary: u.guidelines.summary ?? "",
  wordLimitMin: u.guidelines.wordLimitMin != null ? String(u.guidelines.wordLimitMin) : "",
  wordLimitMax: u.guidelines.wordLimitMax != null ? String(u.guidelines.wordLimitMax) : "",
  pageLimit: u.guidelines.pageLimit != null ? String(u.guidelines.pageLimit) : "",
  requiredTopics: [...u.guidelines.requiredTopics],
  formattingRules: [...u.guidelines.formattingRules],
  explicitDonts: [...u.guidelines.explicitDonts],
  degreeNotes: {
    undergraduate: u.guidelines.degreeNotes.undergraduate ?? "",
    graduate: u.guidelines.degreeNotes.graduate ?? "",
    mba: u.guidelines.degreeNotes.mba ?? "",
    phd: u.guidelines.degreeNotes.phd ?? "",
  },
  links: u.sourceUrls.map((s) => s.url),
});

/** Accepts "stanford.edu/grad" as well as full URLs. */
const withScheme = (url: string) => (/^https?:\/\//i.test(url) ? url : `https://${url}`);
function linkIsOnDomain(url: string, domain: string | null): boolean {
  try {
    const u = new URL(withScheme(url));
    if (!domain) return true;
    const h = u.hostname.toLowerCase();
    return h === domain || h.endsWith(`.${domain}`);
  } catch { return false; }
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="bg-white border border-dvivid-border rounded-card p-4 sm:p-5">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-dvivid-text-secondary mb-2">{title}</h3>
      {children}
    </section>
  );
}

function Bullets({ items, empty }: { items: string[]; empty: string }) {
  if (!items.length) return <p className="text-sm text-dvivid-text-muted">{empty}</p>;
  return (
    <ul className="space-y-1.5">
      {items.map((s, i) => (
        <li key={i} className="flex gap-2 text-sm text-dvivid-text-primary"><span className="text-dvivid-text-muted">•</span><span>{s}</span></li>
      ))}
    </ul>
  );
}

const fieldClass = "w-full px-3 py-2 border border-dvivid-border rounded-input text-sm focus:outline-none focus:shadow-focus disabled:opacity-60";

/** Editable list: one row per item with Remove, plus an add box underneath. */
function ListEditor({ label, hint, items, onChange, placeholder, disabled }: {
  label: string; hint?: string; items: string[]; onChange: (next: string[]) => void; placeholder: string; disabled?: boolean;
}) {
  const [adding, setAdding] = useState("");
  const add = () => {
    const v = adding.trim();
    if (!v) return;
    onChange([...items, v]);
    setAdding("");
  };
  return (
    <div>
      <p className="text-sm font-medium text-dvivid-text-primary">{label}</p>
      {hint && <p className="text-xs text-dvivid-text-muted mb-1.5">{hint}</p>}
      <ul className="space-y-1.5 mb-1.5">
        {items.map((it, i) => (
          <li key={i} className="flex items-center gap-2">
            <input value={it} disabled={disabled} aria-label={`${label} item ${i + 1}`}
              onChange={(e) => onChange(items.map((x, j) => (j === i ? e.target.value : x)))}
              className={fieldClass} />
            <button type="button" disabled={disabled} onClick={() => onChange(items.filter((_, j) => j !== i))}
              className="shrink-0 text-xs text-dvivid-error hover:underline disabled:opacity-50">Remove</button>
          </li>
        ))}
      </ul>
      <div className="flex items-center gap-2">
        <input value={adding} disabled={disabled} placeholder={placeholder} aria-label={`Add to ${label}`}
          onChange={(e) => setAdding(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }}
          className={fieldClass} />
        <button type="button" disabled={disabled || !adding.trim()} onClick={add}
          className="shrink-0 px-3 py-2 text-xs font-medium text-dvivid-primary border border-dvivid-primary/40 rounded-button hover:bg-dvivid-primary-light disabled:opacity-50">
          + Add item
        </button>
      </div>
    </div>
  );
}

function UniversityDetail({ id, isAdmin, onBack, onChanged }: {
  id: string; isAdmin: boolean; onBack: () => void; onChanged: () => void;
}) {
  const [u, setU] = useState<UniversityRules | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [degreesOpen, setDegreesOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [savedBanner, setSavedBanner] = useState("");
  const [rechecking, setRechecking] = useState(false);

  const load = useCallback(async () => {
    setLoading(true); setLoadError("");
    try {
      const res = await fetch(`/api/profiler/university-guidelines/${id}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "We couldn't load this university.");
      setU(data.university);
    } catch (e: any) { setLoadError(e?.message ?? "We couldn't load this university."); }
    finally { setLoading(false); }
  }, [id]);
  useEffect(() => { load(); }, [load]);

  const startEdit = () => {
    if (!u) return;
    const d = toDraft(u);
    setDraft(d);
    setDegreesOpen(Object.values(d.degreeNotes).some((v) => v.trim()));
    setSaveError(""); setSavedBanner(""); setEditing(true);
  };
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => (d ? { ...d, [k]: v } : d));

  async function save() {
    if (!u || !draft) return;
    setSaveError("");
    const num = (v: string, label: string): number | null | "bad" => {
      if (!v.trim()) return null;
      const n = Number(v.trim());
      if (!Number.isFinite(n) || n <= 0) { setSaveError(`${label} must be a positive number.`); return "bad"; }
      return n;
    };
    const wordLimitMin = num(draft.wordLimitMin, "Min Words");
    const wordLimitMax = num(draft.wordLimitMax, "Max Words");
    const pageLimit = num(draft.pageLimit, "Page Limit");
    if (wordLimitMin === "bad" || wordLimitMax === "bad" || pageLimit === "bad") return;
    if (wordLimitMin && wordLimitMax && wordLimitMin > wordLimitMax) {
      setSaveError("Min Words can't be more than Max Words."); return;
    }
    const clean = (list: string[]) => list.map((s) => s.trim()).filter(Boolean);
    const requiredTopics = clean(draft.requiredTopics);
    const formattingRules = clean(draft.formattingRules);
    const explicitDonts = clean(draft.explicitDonts);
    const hasRules = !!(wordLimitMin || wordLimitMax || pageLimit || requiredTopics.length || formattingRules.length || explicitDonts.length);
    if (draft.ruleType === "FOUND" && !hasRules) {
      setSaveError("To save Official University Rules, add at least one rule — a length limit, something to include, a formatting rule or something to avoid.");
      return;
    }
    const links = clean(draft.links);
    const offDomain = links.filter((l) => !linkIsOnDomain(l, u.officialDomain));
    if (offDomain.length) {
      setSaveError(u.officialDomain
        ? `Only links on ${u.officialDomain} can be saved. Please remove: ${offDomain.join(", ")}`
        : `These don't look like valid web links: ${offDomain.join(", ")}`);
      return;
    }

    setSaving(true);
    try {
      const res = await fetch(`/api/profiler/university-guidelines/${u.id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lookupStatus: draft.ruleType,
          guidelines: {
            summary: draft.summary.trim(),
            wordLimitMin, wordLimitMax, pageLimit,
            requiredTopics, formattingRules, explicitDonts,
            degreeNotes: Object.fromEntries(DEGREES.map(([k]) => [k, draft.degreeNotes[k].trim() || null])),
          },
          sourceUrls: links.map((l) => ({ title: l, url: withScheme(l) })),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "We couldn't save your changes — please try again.");
      setU(data.university);
      setEditing(false); setDraft(null);
      setSavedBanner(SAVED_NOTE);
      onChanged();
    } catch (e: any) { setSaveError(e?.message ?? "We couldn't save your changes — please try again."); }
    finally { setSaving(false); }
  }

  async function recheck() {
    if (!u || rechecking) return;
    const ok = window.confirm(
      `Re-check ${u.canonicalName}'s official website?\n\nThis runs a fresh AI search and uses AI search credits. The saved rules will be replaced with whatever the website shows now.`,
    );
    if (!ok) return;
    setRechecking(true); setSavedBanner(""); setSaveError("");
    try {
      const res = await fetch(`/api/profiler/university-guidelines/${u.id}/refresh`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "We couldn't re-check the website — please try again.");
      setU(data.university);
      onChanged();
    } catch (e: any) { setSaveError(e?.message ?? "We couldn't re-check the website — please try again."); }
    finally { setRechecking(false); }
  }

  const back = (
    <button type="button" onClick={onBack} className="text-sm text-dvivid-text-secondary hover:text-dvivid-primary mb-3">
      ← Back to All Universities
    </button>
  );
  if (loading) return <div>{back}<LoadingRows /></div>;
  if (loadError || !u) return <div>{back}<ErrorState description={loadError || "This university wasn't found."} onRetry={load} /></div>;

  const g = u.guidelines;
  const degreeNotes = DEGREES.filter(([k]) => g.degreeNotes[k]);
  const chip = lengthChip(g);

  return (
    <div className="max-w-4xl">
      {back}

      {/* ---- header ---- */}
      <div className="bg-white border border-dvivid-border rounded-card shadow-card p-4 sm:p-5 mb-4">
        <div className="flex flex-wrap items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-lg font-semibold text-dvivid-text-primary">{u.canonicalName}</h2>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-dvivid-text-muted">
              <span>{u.country || "Country not set"}</span>
              <span aria-hidden="true">·</span>
              <DomainLink domain={u.officialDomain} />
              <span aria-hidden="true">·</span>
              <span>Last updated {fmtDate(u.updatedAt)}</span>
            </div>
          </div>
          <StatusPill status={u.lookupStatus} />
          {!editing && (
            <div className="flex flex-wrap gap-2">
              <PrimaryButton onClick={startEdit}>Edit Rules</PrimaryButton>
              {isAdmin && u.officialDomain && (
                <SecondaryButton onClick={recheck} disabled={rechecking}>
                  {rechecking ? "Re-checking…" : "Re-check Official Website"}
                </SecondaryButton>
              )}
            </div>
          )}
        </div>
        {u.lookupStatus === "NOT_FOUND" && !editing && (
          <p className="mt-3 text-sm text-dvivid-text-secondary">{CRAWLER_NOTE}</p>
        )}
        {u.lookupStatus === "PENDING" && !editing && (
          <p className="mt-3 text-sm text-dvivid-text-secondary">
            This university hasn't been checked yet. Its rules are looked up automatically the first time an SOP is generated for it — or click Edit Rules to add them yourself.
          </p>
        )}
      </div>

      {savedBanner && (
        <div className="mb-4 flex items-center justify-between gap-3 rounded-input border border-dvivid-success/40 bg-dvivid-success-light/40 px-3 py-2" role="status">
          <p className="text-sm text-dvivid-success">{savedBanner}</p>
          <button type="button" onClick={() => setSavedBanner("")} aria-label="Dismiss"
            className="text-dvivid-text-muted hover:text-dvivid-text-primary">×</button>
        </div>
      )}
      {saveError && !editing && <p className="mb-4 text-sm text-dvivid-error" role="alert">{saveError}</p>}

      {!editing ? (
        /* ================= READ MODE ================= */
        <div className="space-y-4">
          {u.lookupStatus === "NOT_FOUND" && (
            <Card title="How SOPs are written for this university">
              <p className="text-sm text-dvivid-text-primary">
                SOPs follow our Standard Format: opening & motivation → academic background → projects & work → why this program & university → career goals & closing.
              </p>
            </Card>
          )}
          <Card title="Overview">
            <p className="text-sm text-dvivid-text-primary whitespace-pre-line">{g.summary?.trim() || "No overview saved yet."}</p>
          </Card>
          <Card title="Length & Formatting">
            <p className="text-sm text-dvivid-text-primary mb-2">{chip ?? "No length limit saved."}</p>
            <Bullets items={g.formattingRules} empty="No formatting rules saved." />
          </Card>
          <Card title="What the University Wants to See">
            <Bullets items={g.requiredTopics} empty="Nothing specific saved." />
          </Card>
          <Card title="What to Avoid">
            <Bullets items={g.explicitDonts} empty="Nothing specific saved." />
          </Card>
          <Card title="Notes by Degree">
            {degreeNotes.length ? (
              <dl className="space-y-2">
                {degreeNotes.map(([k, label]) => (
                  <div key={k}>
                    <dt className="text-xs font-medium text-dvivid-text-secondary">{label}</dt>
                    <dd className="text-sm text-dvivid-text-primary whitespace-pre-line">{g.degreeNotes[k]}</dd>
                  </div>
                ))}
              </dl>
            ) : <p className="text-sm text-dvivid-text-muted">Same rules apply to all degrees.</p>}
          </Card>
          <Card title="Official Source Pages">
            {u.sourceUrls.length ? (
              <ul className="space-y-1">
                {u.sourceUrls.map((s, i) => (
                  <li key={i}>
                    <a href={s.url} target="_blank" rel="noopener noreferrer"
                      className="text-sm text-dvivid-primary hover:underline break-all">{s.title || s.url}</a>
                  </li>
                ))}
              </ul>
            ) : <p className="text-sm text-dvivid-text-muted">No official pages saved.</p>}
            {u.officialDomain && (
              <p className="mt-2 text-xs text-dvivid-text-muted">Only pages on the university's own website ({u.officialDomain}) are ever saved here.</p>
            )}
          </Card>
        </div>
      ) : draft && (
        /* ================= GUIDED EDIT MODE ================= */
        <div className="bg-white border border-dvivid-border rounded-card shadow-card p-4 sm:p-5 space-y-6">
          <div>
            <p className="text-sm font-medium text-dvivid-text-primary">Which rules should SOPs follow?</p>
            <div className="mt-2 inline-flex rounded-button border border-dvivid-border overflow-hidden" role="radiogroup" aria-label="Rule type">
              {([["FOUND", "Official University Rules"], ["NOT_FOUND", "Use Standard Format"]] as const).map(([v, label]) => (
                <button key={v} type="button" role="radio" aria-checked={draft.ruleType === v} disabled={saving}
                  onClick={() => set("ruleType", v)}
                  className={`px-4 py-2 text-sm font-medium transition-colors ${draft.ruleType === v ? "bg-dvivid-primary text-white" : "bg-white text-dvivid-text-secondary hover:bg-dvivid-surface-alt"}`}>
                  {label}
                </button>
              ))}
            </div>
            <p className="mt-1.5 text-xs text-dvivid-text-muted">
              {draft.ruleType === "FOUND"
                ? "SOPs for this university will follow the rules below. Add at least one rule."
                : "SOPs for this university will use our Standard Format. Anything you fill in below is kept for reference."}
            </p>
          </div>

          <label className="block">
            <span className="text-sm font-medium text-dvivid-text-primary">Overview</span>
            <span className="block text-xs text-dvivid-text-muted mb-1.5">A short plain-English summary of what this university asks for.</span>
            <textarea rows={3} value={draft.summary} disabled={saving} onChange={(e) => set("summary", e.target.value)} className={fieldClass} />
          </label>

          <div>
            <p className="text-sm font-medium text-dvivid-text-primary mb-1.5">Length</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label className="block text-xs text-dvivid-text-secondary">Min Words
                <input type="number" min={1} inputMode="numeric" value={draft.wordLimitMin} disabled={saving}
                  onChange={(e) => set("wordLimitMin", e.target.value)} className={`mt-1 ${fieldClass}`} placeholder="e.g. 500" />
              </label>
              <label className="block text-xs text-dvivid-text-secondary">Max Words
                <input type="number" min={1} inputMode="numeric" value={draft.wordLimitMax} disabled={saving}
                  onChange={(e) => set("wordLimitMax", e.target.value)} className={`mt-1 ${fieldClass}`} placeholder="e.g. 1000" />
              </label>
              <label className="block text-xs text-dvivid-text-secondary">Page Limit
                <input type="text" inputMode="decimal" value={draft.pageLimit} disabled={saving}
                  onChange={(e) => set("pageLimit", e.target.value)} className={`mt-1 ${fieldClass}`} placeholder="e.g. 2" />
              </label>
            </div>
          </div>

          <ListEditor label="What to Include" hint="Topics or questions the university wants the SOP to cover."
            items={draft.requiredTopics} onChange={(v) => set("requiredTopics", v)} disabled={saving}
            placeholder="e.g. Why you chose this program" />
          <ListEditor label="Formatting Rules" hint="Font, spacing, file type, headings and similar."
            items={draft.formattingRules} onChange={(v) => set("formattingRules", v)} disabled={saving}
            placeholder="e.g. Double-spaced, 12pt font" />
          <ListEditor label="What to Avoid" hint="Anything the university says not to do."
            items={draft.explicitDonts} onChange={(v) => set("explicitDonts", v)} disabled={saving}
            placeholder="e.g. Don't repeat your resume" />

          <div>
            <button type="button" onClick={() => setDegreesOpen((v) => !v)} aria-expanded={degreesOpen}
              className="text-sm font-medium text-dvivid-text-primary hover:text-dvivid-primary">
              {degreesOpen ? "▾" : "▸"} Notes by Degree <span className="text-xs font-normal text-dvivid-text-muted">(optional)</span>
            </button>
            {degreesOpen && (
              <div className="mt-2 grid sm:grid-cols-2 gap-3">
                {DEGREES.map(([k, label]) => (
                  <label key={k} className="block text-xs text-dvivid-text-secondary">{label}
                    <textarea rows={2} value={draft.degreeNotes[k]} disabled={saving}
                      onChange={(e) => set("degreeNotes", { ...draft.degreeNotes, [k]: e.target.value })}
                      className={`mt-1 ${fieldClass}`} />
                  </label>
                ))}
              </div>
            )}
          </div>

          <ListEditor label="Official Source Links"
            hint={u.officialDomain
              ? `Only pages on ${u.officialDomain} (or its sub-sites, like admissions.${u.officialDomain}) can be saved.`
              : "Links to the university's own pages about SOPs."}
            items={draft.links} onChange={(v) => set("links", v)} disabled={saving}
            placeholder={u.officialDomain ? `e.g. https://admissions.${u.officialDomain}/apply` : "e.g. https://college.edu/apply"} />

          {saveError && <p className="text-sm text-dvivid-error" role="alert">{saveError}</p>}
          <div className="flex items-center gap-3 pt-2 border-t border-dvivid-border-light">
            <PrimaryButton onClick={save} disabled={saving}>{saving ? "Saving…" : "Save Changes"}</PrimaryButton>
            <SecondaryButton onClick={() => { setEditing(false); setDraft(null); setSaveError(""); }} disabled={saving}>Cancel</SecondaryButton>
          </div>
        </div>
      )}
    </div>
  );
}
