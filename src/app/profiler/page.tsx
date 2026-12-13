"use client";

// ============================================================
// /profiler — Smart Profiler desk: upload & analyze documents,
// list saved candidate profiles.
// ============================================================

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  PageContainer, PageHeader, PrimaryButton, SecondaryButton,
  LoadingRows, ErrorState, EmptyState,
} from "@/components/ui";
import {
  validateProfilerFiles, type ProfilerFileRejection,
} from "@/lib/profiler/file-validation";
import { useVisibilityPolling } from "@/lib/profiler/use-visibility-polling";
import { fetchCurrentConsultant } from "@/lib/auth/use-current-consultant";
import { UniversityCombobox } from "@/components/profiler/UniversityCombobox";

interface ProfileRow {
  id: string;
  candidateName: string;
  targetProgram: string | null;
  status: string;
  ieltsTier: string | null;
  questionCount: number;
  updatedAt: string;
}

const TIER_LABEL: Record<string, string> = {
  BAND_5_5_6_0: "IELTS 5.5–6.0",
  BAND_6_5: "IELTS 6.5",
  BAND_7_0_7_5: "IELTS 7.0–7.5",
  BAND_8_0_PLUS: "IELTS 8.0+",
};
const STATUS_LABEL: Record<string, string> = {
  DRAFT: "Draft", AWAITING_STUDENT: "Awaiting Student",
  SUBMITTED: "Submitted", SOP_READY: "SOP Ready", REVOKED: "Revoked",
};

function TierBadge({ tier }: { tier: string | null }) {
  if (!tier) return <span className="text-xs text-dvivid-text-muted">—</span>;
  return (
    <span className="inline-flex px-2 py-0.5 rounded-full text-[11px] font-medium bg-dvivid-primary-light text-dvivid-primary">
      {TIER_LABEL[tier] ?? tier}
    </span>
  );
}
function StatusBadgePill({ status }: { status: string }) {
  const tone = status === "SOP_READY" ? "bg-dvivid-success-light text-dvivid-success"
    : status === "SUBMITTED" ? "bg-dvivid-primary-light text-dvivid-primary"
    : status === "AWAITING_STUDENT" ? "bg-dvivid-warning-light text-dvivid-warning"
    : "bg-dvivid-surface-alt text-dvivid-text-secondary";
  return <span className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-medium ${tone}`}>{STATUS_LABEL[status] ?? status}</span>;
}

const ACCEPT = ".pdf,.docx,.txt,.jpg,.jpeg,.png,.webp";

type FileStatus = "pending" | "reading" | "done" | "warning";
const FILE_STATUS_LABEL: Record<FileStatus, string> = {
  pending: "Pending", reading: "Reading…", done: "Done", warning: "Warning",
};
const FILE_STATUS_TONE: Record<FileStatus, string> = {
  pending: "bg-dvivid-surface-alt text-dvivid-text-muted",
  reading: "bg-dvivid-primary-light text-dvivid-primary",
  done: "bg-dvivid-success-light text-dvivid-success",
  warning: "bg-dvivid-warning-light text-dvivid-warning",
};

function formatElapsed(totalSec: number): string {
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function relChecked(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  return `${Math.floor(s / 60)}m ago`;
}

export default function ProfilerPage() {
  const router = useRouter();
  const [profiles, setProfiles] = useState<ProfileRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"" | "SUBMITTED" | "AWAITING_STUDENT" | "DRAFT" | "SOP_READY">("");

  const [uploadOpen, setUploadOpen] = useState(false);
  const [picked, setPicked] = useState<File[]>([]);
  const [fileIssues, setFileIssues] = useState<ProfilerFileRejection[]>([]);
  const [dragging, setDragging] = useState(false);
  const [uni, setUni] = useState("");
  const [uniDomain, setUniDomain] = useState<string | null>(null);
  const [prog, setProg] = useState("");
  const [degree, setDegree] = useState("");
  const [running, setRunning] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [fileStates, setFileStates] = useState<FileStatus[]>([]);
  const [fileWarnings, setFileWarnings] = useState<Record<number, string>>({});
  const [synthState, setSynthState] = useState<"pending" | "active" | "done">("pending");
  const [analyzeError, setAnalyzeError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  const [cacheOpen, setCacheOpen] = useState(false);
  const [cacheItems, setCacheItems] = useState<any[]>([]);
  const [cacheQ, setCacheQ] = useState("");
  const [cacheBusy, setCacheBusy] = useState("");
  const [isAdmin, setIsAdmin] = useState(false);

  const loadCache = useCallback(async (q: string) => {
    try {
      const res = await fetch(`/api/profiler/university-guidelines${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""}`);
      const data = res.ok ? await res.json() : null;
      setCacheItems(Array.isArray(data?.universities) ? data.universities : []);
    } catch { /* modal stays quiet */ }
  }, []);

  useEffect(() => {
    loadCache(""); // initial count for the header button
    fetchCurrentConsultant().then((c) => setIsAdmin(c?.role === "ADMIN"));
  }, [loadCache]);

  useEffect(() => {
    if (cacheOpen) loadCache(cacheQ);
  }, [cacheOpen, cacheQ, loadCache]);

  const [lastCheckedAt, setLastCheckedAt] = useState<number | null>(null);
  const [, setLabelTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setLabelTick((x) => x + 1), 5000);
    return () => clearInterval(t);
  }, []);

  const load = useCallback(async (q: string) => {
    setLoading(true); setLoadError("");
    try {
      const res = await fetch(`/api/profiler/profiles${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to load profiles.");
      setProfiles(data.profiles ?? []);
      setLastCheckedAt(Date.now());
    } catch (e: any) {
      setLoadError(e?.message ?? "Failed to load profiles.");
    } finally { setLoading(false); }
  }, []);
  useEffect(() => { load(search); }, [search, load]);

  // Silent background refresh — rows + the Submitted badge update in
  // place, no spinner. Pauses while an upload/analysis stream runs.
  const refreshProfiles = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await fetch(`/api/profiler/profiles${search.trim() ? `?q=${encodeURIComponent(search.trim())}` : ""}`, { signal });
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      setProfiles(data.profiles ?? []);
      setLastCheckedAt(Date.now());
      setLoadError("");
    } catch { /* background tick — stay quiet */ }
  }, [search]);
  useVisibilityPolling((signal) => refreshProfiles(signal), { enabled: !running });

  // Elapsed timer while analysis runs.
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setElapsed(s => s + 1), 1000);
    return () => clearInterval(t);
  }, [running]);

  // Warn before losing an in-flight analysis to a refresh/close.
  useEffect(() => {
    if (!running) return;
    const handler = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [running]);

  const addFiles = (list: FileList | File[] | null) => {
    if (!list?.length) return;
    const incoming = Array.from(list);
    const { accepted, rejections } = validateProfilerFiles(incoming, picked);
    const stagedNames = new Set(picked.map(f => f.name));
    const fresh = accepted.filter(f => {
      if (stagedNames.has(f.name)) {
        rejections.push({ fileName: f.name, reason: "is already in the list" });
        return false;
      }
      stagedNames.add(f.name);
      return true;
    });
    if (fresh.length) setPicked(prev => [...prev, ...fresh]);
    if (rejections.length) setFileIssues(prev => [...prev, ...rejections]);
    if (fresh.length) setAnalyzeError("");
  };

  const markFile = (index: number | undefined, status: FileStatus, warning?: string) => {
    if (index == null) return;
    setFileStates(prev => { const next = [...prev]; next[index] = status; return next; });
    if (warning) setFileWarnings(prev => ({ ...prev, [index]: warning }));
  };

  async function analyze() {
    if (!picked.length || running) return;
    setAnalyzeError("");
    setRunning(true); setElapsed(0);
    setFileStates(picked.map(() => "pending"));
    setFileWarnings({});
    setSynthState("pending");
    const form = new FormData();
    picked.forEach(f => form.append("files", f));
    if (uni.trim()) form.append("targetUniversity", uni.trim());
    if (uniDomain) form.append("targetUniversityDomain", uniDomain);
    if (prog.trim()) form.append("targetProgram", prog.trim());
    if (degree.trim()) form.append("degreeLevel", degree.trim());
    try {
      const res = await fetch("/api/profiler/analyze", {
        method: "POST",
        headers: { Accept: "application/x-ndjson" },
        body: form,
      });
      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.includes("application/x-ndjson") && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let doneId: string | null = null;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line) continue;
            let ev: any;
            try { ev = JSON.parse(line); } catch { continue; }
            if (ev.type === "file_start") markFile(ev.index, "reading");
            else if (ev.type === "file_done") markFile(ev.index, "done");
            else if (ev.type === "file_warning") markFile(ev.index, "warning", ev.warning);
            else if (ev.type === "synthesizing") setSynthState("active");
            else if (ev.type === "complete") { setSynthState("done"); doneId = ev.profileId; }
            else if (ev.type === "error") throw new Error(ev.error || "Analysis failed. Please try again.");
          }
        }
        if (doneId) { router.push(`/profiler/${doneId}`); return; }
        throw new Error("The connection was interrupted before analysis finished — please try again.");
      }
      // Plain JSON path (validation errors, or older server builds).
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Analysis failed. Please try again.");
      router.push(`/profiler/${data.profile.id}`);
      return;
    } catch (e: any) {
      setAnalyzeError(e?.message ?? "Analysis failed. Please try again.");
      setRunning(false);
    }
  }

  return (
    <PageContainer>
      <PageHeader
        title="Smart Profiler"
        subtitle="Upload a candidate's documents — the AI builds an editable profile, a profile brief, IELTS calibration and ready-to-send questions."
        action={
          <div className="flex items-center gap-2">
            <SecondaryButton onClick={() => setCacheOpen(true)}>
              Guidelines Cache{cacheItems.length ? ` (${cacheItems.length})` : ""}
            </SecondaryButton>
            <PrimaryButton onClick={() => setUploadOpen(v => !v)}>+ Upload &amp; Analyze Documents</PrimaryButton>
          </div>
        }
      />

      {uploadOpen && (
        <div className="bg-white border border-dvivid-border rounded-card shadow-card p-4 sm:p-6 mb-5">
          <div
            onDragOver={e => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={e => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}
            onClick={() => { if (!running) inputRef.current?.click(); }}
            className={`border-2 border-dashed rounded-card px-6 py-8 text-center cursor-pointer transition-colors ${dragging ? "border-dvivid-primary bg-dvivid-primary-light/40" : "border-dvivid-border hover:border-dvivid-primary/60"}`}
            role="button" aria-label="Drop documents here or click to browse"
          >
            <input ref={inputRef} type="file" multiple accept={ACCEPT} className="hidden"
              onChange={e => { addFiles(e.target.files); e.target.value = ""; }} />
            <p className="text-sm font-medium text-dvivid-text-primary">Drop transcripts, resume, IELTS report, certificates here</p>
            <p className="text-xs text-dvivid-text-muted mt-1">or click to browse — PDF, DOCX, TXT, JPG, PNG, WEBP · up to 15 files · 10 MB each · 35 MB total</p>
          </div>

          {fileIssues.length > 0 && (
            <div className="mt-3 rounded-input border border-dvivid-error/30 bg-dvivid-error-light/50 px-3 py-2" role="alert">
              <p className="text-xs font-medium text-dvivid-error mb-1">{fileIssues.length} file{fileIssues.length === 1 ? "" : "s"} couldn't be added:</p>
              <ul className="space-y-0.5">
                {fileIssues.map((r, i) => (
                  <li key={r.fileName + i} className="text-xs text-dvivid-error">
                    <span className="font-medium">{r.fileName}</span> {r.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {picked.length > 0 && !running && (
            <ul className="mt-3 space-y-1">
              {picked.map((f, i) => (
                <li key={f.name + i} className="flex items-center justify-between text-xs text-dvivid-text-secondary bg-dvivid-surface-alt rounded px-3 py-1.5">
                  <span className="truncate">{f.name} <span className="text-dvivid-text-muted">({Math.ceil(f.size / 1024)} KB)</span></span>
                  <button type="button" onClick={() => setPicked(prev => prev.filter((_, j) => j !== i))}
                    className="text-dvivid-error hover:underline ml-3 shrink-0">Remove</button>
                </li>
              ))}
            </ul>
          )}

          <div className="grid sm:grid-cols-3 gap-3 mt-4">
            <UniversityCombobox
              value={uni}
              disabled={running}
              onPick={({ name, domain }) => { setUni(name); setUniDomain(domain); }}
            />
            <input value={prog} onChange={e => setProg(e.target.value)} placeholder="Target program (optional)" disabled={running}
              className="px-3 py-2 border border-dvivid-border rounded-input text-sm focus:outline-none focus:shadow-focus disabled:opacity-60" />
            <input value={degree} onChange={e => setDegree(e.target.value)} placeholder="Degree level (optional)" disabled={running}
              className="px-3 py-2 border border-dvivid-border rounded-input text-sm focus:outline-none focus:shadow-focus disabled:opacity-60" />
          </div>

          {running && (
            <div className="mt-4 rounded-card border border-dvivid-primary/30 bg-dvivid-primary-light/20 p-4" role="status" aria-live="polite">
              <div className="flex items-center gap-2 text-sm font-medium text-dvivid-primary">
                <span className="inline-block h-4 w-4 border-2 border-dvivid-primary border-t-transparent rounded-full animate-spin" />
                Analyzing documents… <span className="tabular-nums text-dvivid-text-secondary">{formatElapsed(elapsed)}</span>
              </div>
              <p className="mt-1 text-xs text-dvivid-text-muted">Reading scanned PDFs typically takes 1–3 minutes — you can keep this tab open.</p>
              <ul className="mt-3 space-y-1">
                {picked.map((f, i) => (
                  <li key={f.name + i} className="flex items-center justify-between text-xs">
                    <span className="truncate text-dvivid-text-secondary">
                      {f.name}
                      {fileWarnings[i] && <span className="text-dvivid-warning"> — {fileWarnings[i]}</span>}
                    </span>
                    <span className={`ml-3 shrink-0 inline-flex px-2 py-0.5 rounded-full text-[11px] font-medium ${FILE_STATUS_TONE[fileStates[i] ?? "pending"]}`}>
                      {FILE_STATUS_LABEL[fileStates[i] ?? "pending"]}
                    </span>
                  </li>
                ))}
                <li className="flex items-center justify-between text-xs pt-1 border-t border-dvivid-primary/20">
                  <span className="text-dvivid-text-secondary font-medium">Synthesizing profile &amp; questions</span>
                  <span className={`ml-3 shrink-0 inline-flex px-2 py-0.5 rounded-full text-[11px] font-medium ${synthState === "done" ? "bg-dvivid-success-light text-dvivid-success" : synthState === "active" ? "bg-dvivid-primary-light text-dvivid-primary" : "bg-dvivid-surface-alt text-dvivid-text-muted"}`}>
                    {synthState === "done" ? "Done" : synthState === "active" ? "Working…" : "Pending"}
                  </span>
                </li>
              </ul>
            </div>
          )}

          {analyzeError && (
            <div className="mt-3 flex items-center justify-between gap-3 rounded-input border border-dvivid-error/30 bg-dvivid-error-light/50 px-3 py-2" role="alert">
              <p className="text-sm text-dvivid-error">{analyzeError}</p>
              <SecondaryButton onClick={analyze}>Try again</SecondaryButton>
            </div>
          )}

          <div className="mt-4 flex items-center gap-3">
            <PrimaryButton onClick={analyze} disabled={!picked.length || running}>
              {running ? "Analyzing…" : `Analyze ${picked.length || ""} document${picked.length === 1 ? "" : "s"}`}
            </PrimaryButton>
            <SecondaryButton disabled={running} onClick={() => { setUploadOpen(false); setPicked([]); setFileIssues([]); setAnalyzeError(""); }}>Cancel</SecondaryButton>
            {!picked.length && !running && (
              <span className="text-xs text-dvivid-text-muted">Add at least 1 document above to enable analysis.</span>
            )}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3 mb-3">
        <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search by candidate name…"
          className="w-72 px-3 py-2 border border-dvivid-border rounded-input text-sm focus:outline-none focus:shadow-focus" />
        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Filter by status">
          {([["", "All"], ["SUBMITTED", "Submitted"], ["AWAITING_STUDENT", "Awaiting Student"], ["DRAFT", "Draft"], ["SOP_READY", "SOP Ready"]] as const).map(([v, label]) => {
            const count = v ? profiles.filter(p => p.status === v).length : 0;
            const active = statusFilter === v;
            return (
              <button key={v || "all"} role="tab" aria-selected={active} onClick={() => setStatusFilter(v as any)}
                className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${active ? "bg-dvivid-primary text-white border-dvivid-primary" : "bg-white text-dvivid-text-secondary border-dvivid-border hover:border-dvivid-primary/60"}`}>
                {label}
                {v === "SUBMITTED" && count > 0 && (
                  <span className={`ml-1.5 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full text-[10px] font-bold ${active ? "bg-white text-dvivid-primary" : "bg-dvivid-primary text-white"}`}>
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <div className="ml-auto flex items-center gap-2 text-[11px] text-dvivid-text-muted">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-dvivid-success-light text-dvivid-success font-medium">
            <span className="inline-block h-1.5 w-1.5 rounded-full bg-dvivid-success" />
            Live
          </span>
          {lastCheckedAt && <span>checked {relChecked(lastCheckedAt)}</span>}
          <button type="button" onClick={() => refreshProfiles()} aria-label="Refresh now" title="Refresh now"
            className="px-1.5 py-1 rounded hover:bg-dvivid-surface-alt text-dvivid-text-secondary">⟳</button>
        </div>
      </div>

      <div className="bg-white border border-dvivid-border rounded-card shadow-card overflow-hidden">
        {loading ? <LoadingRows /> : loadError ? <ErrorState description={loadError} onRetry={() => load(search)} /> : !profiles.length ? (
          <EmptyState title="No profiles yet" description="Upload a candidate's documents to build their first Smart Profile." />
        ) : statusFilter && !profiles.some(p => p.status === statusFilter) ? (
          <EmptyState title={`No ${STATUS_LABEL[statusFilter]?.toLowerCase() ?? ""} profiles`} description="Profiles move here as students submit their questionnaires." />
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-dvivid-border-light bg-dvivid-surface-alt text-left text-xs text-dvivid-text-muted">
                <th className="px-4 py-2.5 font-medium">Candidate</th>
                <th className="px-4 py-2.5 font-medium">Target Program</th>
                <th className="px-4 py-2.5 font-medium">IELTS Tier</th>
                <th className="px-4 py-2.5 font-medium">Questions</th>
                <th className="px-4 py-2.5 font-medium">Status</th>
                <th className="px-4 py-2.5 font-medium">Updated</th>
                <th className="px-4 py-2.5"></th>
              </tr>
            </thead>
            <tbody>
              {profiles.filter(p => !statusFilter || p.status === statusFilter).map(p => (
                <tr key={p.id} className="border-b border-dvivid-border-light last:border-0 hover:bg-dvivid-surface-alt/50">
                  <td className="px-4 py-3 font-medium text-dvivid-text-primary">{p.candidateName}</td>
                  <td className="px-4 py-3 text-dvivid-text-secondary">{p.targetProgram ?? "—"}</td>
                  <td className="px-4 py-3"><TierBadge tier={p.ieltsTier} /></td>
                  <td className="px-4 py-3 text-dvivid-text-secondary">{p.questionCount}</td>
                  <td className="px-4 py-3"><StatusBadgePill status={p.status} /></td>
                  <td className="px-4 py-3 text-xs text-dvivid-text-muted">{new Date(p.updatedAt).toLocaleDateString()}</td>
                  <td className="px-4 py-3 text-right">
                    <SecondaryButton onClick={() => router.push(`/profiler/${p.id}`)}>Open</SecondaryButton>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {cacheOpen && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-slate-900/40 p-4 pt-20" role="dialog" aria-modal="true" aria-label="Guidelines cache">
          <div className="w-full max-w-3xl rounded-card bg-white shadow-xl border border-dvivid-border max-h-[75vh] flex flex-col">
            <div className="flex items-center justify-between gap-3 px-5 py-3 border-b border-dvivid-border">
              <h2 className="text-sm font-semibold text-dvivid-text-primary">Guidelines Cache ({cacheItems.length})</h2>
              <input
                value={cacheQ}
                onChange={(e) => setCacheQ(e.target.value)}
                placeholder="Search cached universities…"
                className="w-64 px-3 py-1.5 border border-dvivid-border rounded-input text-sm focus:outline-none focus:shadow-focus"
              />
              <button type="button" aria-label="Close" onClick={() => setCacheOpen(false)}
                className="text-dvivid-text-muted hover:text-dvivid-text-primary text-lg leading-none">×</button>
            </div>
            <div className="overflow-y-auto">
              {!cacheItems.length ? (
                <p className="px-5 py-8 text-sm text-dvivid-text-muted text-center">No universities cached yet — they're saved automatically the first time a SOP resolves them.</p>
              ) : (
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-dvivid-surface-alt text-left text-xs text-dvivid-text-muted">
                    <tr>
                      <th className="px-4 py-2 font-medium">Name</th>
                      <th className="px-4 py-2 font-medium">Domain</th>
                      <th className="px-4 py-2 font-medium">Status</th>
                      <th className="px-4 py-2 font-medium">Official Links</th>
                      <th className="px-4 py-2 font-medium">Saved</th>
                      {isAdmin && <th className="px-4 py-2 font-medium"></th>}
                    </tr>
                  </thead>
                  <tbody>
                    {cacheItems.map((u) => (
                      <tr key={u.id} className="border-t border-dvivid-border-light">
                        <td className="px-4 py-2.5 font-medium text-dvivid-text-primary">{u.canonicalName}</td>
                        <td className="px-4 py-2.5 text-xs text-dvivid-text-secondary">{u.officialDomain ?? "—"}</td>
                        <td className="px-4 py-2.5">
                          <span className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-medium ${u.lookupStatus === "FOUND" ? "bg-dvivid-success-light text-dvivid-success" : u.lookupStatus === "PENDING" ? "bg-dvivid-warning-light text-dvivid-warning" : "bg-dvivid-surface-alt text-dvivid-text-secondary"}`}>
                            {u.lookupStatus === "FOUND" ? "Official" : u.lookupStatus === "PENDING" ? "Pending" : "Universal Fallback"}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-xs">
                          {(u.sourceUrls ?? []).slice(0, 2).map((s: any, i: number) => (
                            <a key={i} href={s.url} target="_blank" rel="noopener noreferrer" className="block truncate max-w-[180px] text-dvivid-primary hover:underline">{s.title}</a>
                          ))}
                          {!(u.sourceUrls ?? []).length && <span className="text-dvivid-text-muted">—</span>}
                        </td>
                        <td className="px-4 py-2.5 text-xs text-dvivid-text-muted">{new Date(u.updatedAt).toLocaleDateString()}</td>
                        {isAdmin && (
                          <td className="px-4 py-2.5 text-right">
                            <SecondaryButton
                              disabled={cacheBusy === u.id}
                              onClick={async () => {
                                setCacheBusy(u.id);
                                try {
                                  const res = await fetch(`/api/profiler/university-guidelines/${u.id}/refresh`, { method: "POST" });
                                  if (res.ok) await loadCache(cacheQ);
                                } finally { setCacheBusy(""); }
                              }}
                            >
                              {cacheBusy === u.id ? "Re-searching…" : "Re-search"}
                            </SecondaryButton>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}
    </PageContainer>
  );
}
