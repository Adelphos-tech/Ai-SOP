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

export default function ProfilerPage() {
  const router = useRouter();
  const [profiles, setProfiles] = useState<ProfileRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [search, setSearch] = useState("");

  const [uploadOpen, setUploadOpen] = useState(false);
  const [picked, setPicked] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);
  const [uni, setUni] = useState("");
  const [prog, setProg] = useState("");
  const [degree, setDegree] = useState("");
  const [phase, setPhase] = useState<"" | "uploading" | "reading" | "building">("");
  const [analyzeError, setAnalyzeError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async (q: string) => {
    setLoading(true); setLoadError("");
    try {
      const res = await fetch(`/api/profiler/profiles${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to load profiles.");
      setProfiles(data.profiles ?? []);
    } catch (e: any) {
      setLoadError(e?.message ?? "Failed to load profiles.");
    } finally { setLoading(false); }
  }, []);
  useEffect(() => { load(search); }, [search, load]);

  const addFiles = (list: FileList | null) => {
    if (!list?.length) return;
    setPicked(prev => {
      const names = new Set(prev.map(f => f.name));
      const next = [...prev];
      for (const f of Array.from(list)) if (!names.has(f.name)) next.push(f);
      return next.slice(0, 15);
    });
  };

  async function analyze() {
    if (!picked.length) return;
    setAnalyzeError(""); setPhase("uploading");
    const form = new FormData();
    picked.forEach(f => form.append("files", f));
    if (uni.trim()) form.append("targetUniversity", uni.trim());
    if (prog.trim()) form.append("targetProgram", prog.trim());
    if (degree.trim()) form.append("degreeLevel", degree.trim());
    const t1 = setTimeout(() => setPhase("reading"), 1500);
    const t2 = setTimeout(() => setPhase("building"), 8000);
    try {
      const res = await fetch("/api/profiler/analyze", { method: "POST", body: form });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Analysis failed. Please try again.");
      router.push(`/profiler/${data.profile.id}`);
    } catch (e: any) {
      setAnalyzeError(e?.message ?? "Analysis failed. Please try again.");
      setPhase("");
    } finally { clearTimeout(t1); clearTimeout(t2); }
  }

  const phaseText = phase === "uploading" ? "Uploading documents…"
    : phase === "reading" ? "Reading documents…"
    : phase === "building" ? "Building profile & questions…" : "";

  return (
    <PageContainer>
      <PageHeader
        title="Smart Profiler"
        subtitle="Upload a candidate's documents — the AI builds an editable profile, a profile brief, IELTS calibration and ready-to-send questions."
        action={<PrimaryButton onClick={() => setUploadOpen(v => !v)}>+ Upload &amp; Analyze Documents</PrimaryButton>}
      />

      {uploadOpen && (
        <div className="bg-white border border-dvivid-border rounded-card shadow-card p-4 sm:p-6 mb-5">
          <div
            onDragOver={e => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={e => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}
            onClick={() => inputRef.current?.click()}
            className={`border-2 border-dashed rounded-card px-6 py-8 text-center cursor-pointer transition-colors ${dragging ? "border-dvivid-primary bg-dvivid-primary-light/40" : "border-dvivid-border hover:border-dvivid-primary/60"}`}
            role="button" aria-label="Drop documents here or click to browse"
          >
            <input ref={inputRef} type="file" multiple accept={ACCEPT} className="hidden"
              onChange={e => { addFiles(e.target.files); e.target.value = ""; }} />
            <p className="text-sm font-medium text-dvivid-text-primary">Drop transcripts, resume, IELTS report, certificates here</p>
            <p className="text-xs text-dvivid-text-muted mt-1">or click to browse — PDF, DOCX, TXT, JPG, PNG, WEBP · up to 15 files · 10 MB each</p>
          </div>

          {picked.length > 0 && (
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
            <input value={uni} onChange={e => setUni(e.target.value)} placeholder="Target university (optional)"
              className="px-3 py-2 border border-dvivid-border rounded-input text-sm focus:outline-none focus:shadow-focus" />
            <input value={prog} onChange={e => setProg(e.target.value)} placeholder="Target program (optional)"
              className="px-3 py-2 border border-dvivid-border rounded-input text-sm focus:outline-none focus:shadow-focus" />
            <input value={degree} onChange={e => setDegree(e.target.value)} placeholder="Degree level (optional)"
              className="px-3 py-2 border border-dvivid-border rounded-input text-sm focus:outline-none focus:shadow-focus" />
          </div>

          {phase && (
            <div className="mt-4 flex items-center gap-2 text-sm text-dvivid-primary" role="status">
              <span className="inline-block h-4 w-4 border-2 border-dvivid-primary border-t-transparent rounded-full animate-spin" />
              {phaseText}
            </div>
          )}
          {analyzeError && <p className="mt-3 text-sm text-dvivid-error">{analyzeError}</p>}

          <div className="mt-4 flex gap-3">
            <PrimaryButton onClick={analyze} disabled={!picked.length || !!phase}>
              {phase ? "Analyzing…" : `Analyze ${picked.length || ""} document${picked.length === 1 ? "" : "s"}`}
            </PrimaryButton>
            <SecondaryButton onClick={() => { setUploadOpen(false); setPicked([]); setAnalyzeError(""); }}>Cancel</SecondaryButton>
          </div>
        </div>
      )}

      <div className="flex items-center gap-3 mb-3">
        <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search by candidate name…"
          className="w-72 px-3 py-2 border border-dvivid-border rounded-input text-sm focus:outline-none focus:shadow-focus" />
      </div>

      <div className="bg-white border border-dvivid-border rounded-card shadow-card overflow-hidden">
        {loading ? <LoadingRows /> : loadError ? <ErrorState description={loadError} onRetry={() => load(search)} /> : !profiles.length ? (
          <EmptyState title="No profiles yet" description="Upload a candidate's documents to build their first Smart Profile." />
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
              {profiles.map(p => (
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
    </PageContainer>
  );
}
