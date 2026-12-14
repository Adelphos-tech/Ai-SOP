"use client";

// ============================================================
// /student-database — admin-only visual database over every
// Smart Profiler student record. KPI cards, stage/counselor/
// English filters, CSV export, inspect drawer with counselor
// reassignment, and delete with confirmation.
// ============================================================

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PageContainer, PageHeader, PrimaryButton, SecondaryButton, DangerButton,
  LoadingRows, ErrorState, EmptyState,
} from "@/components/ui";
import { inputClass } from "@/components/ui/FormField";
import { useCurrentConsultant } from "@/lib/auth/use-current-consultant";
import { AUTOPILOT_PILL, type AutopilotState } from "@/lib/profiler/autopilot-state";

interface Counselor { id: string; name: string; email: string }
interface StudentRow {
  id: string; studentName: string; email: string | null; phone: string | null;
  targetUniversity: string | null; targetProgram: string | null;
  englishTier: string | null; englishTierLabel: string | null; englishTestSummary: string | null;
  fileCount: number; studentUploadedFileCount: number;
  autopilotStage: AutopilotState; autopilotLabel: string;
  counselorId: string; counselorName: string | null;
  whatsappSentAt: string | null; createdAt: string; updatedAt: string;
}
interface Summary {
  totalStudents: number; totalFiles: number;
  waitingForDocs: number; analyzingDocs: number; analysisFailed: number;
  waitingOnStudent: number; readyForSop: number; sopReady: number;
}
interface StudentDetail {
  id: string; studentName: string; status: string;
  autopilotStage: AutopilotState; autopilotLabel: string;
  createdAt: string; updatedAt: string; submittedAt: string | null;
  contact: { name: string; email: string | null; phone: string | null };
  target: { university: string | null; program: string | null; degreeLevel: string | null };
  education: any[]; workExperience: any[]; projects: any[];
  english: { tier: string | null; tierLabel: string | null; test: { label: string; parts: string } | null; gapNote: string | null };
  uploadedFiles: { name: string; documentType: string | null; status: string; uploadedBy: "student" | "counselor"; warning: string | null }[];
  initialUpload: { status: string; fileCount?: number; error?: string | null } | null;
  requestedDocuments: { id: string; label: string; reason: string; status: string; fileName: string | null; note: string | null }[];
  gapStatuses: { title: string; status: string; note?: string | null }[];
  questionCount: number; answerCount: number;
  delivery: {
    whatsapp: { status: string | null; to: string | null; provider: string | null; sentAt: string | null; reminderCount: number; error: string | null } | null;
    email: { status: string | null; to: string | null; sentAt: string | null; error: string | null } | null;
  };
  intake: { linkActive: boolean; expiresAt: string | null };
  counselorId: string; counselorName: string | null;
}

const STAGE_OPTIONS: { value: string; label: string }[] = [
  { value: "awaiting_initial_uploads", label: "Waiting for Docs" },
  { value: "analyzing_uploads", label: "Analyzing Docs" },
  { value: "analysis_failed", label: "Analysis Failed" },
  { value: "draft", label: "Draft" },
  { value: "waiting_student", label: "Waiting on Student" },
  { value: "awaiting_followup", label: "AI Follow-Up" },
  { value: "ready_for_sop", label: "Ready for SOP" },
  { value: "sop_ready", label: "SOP Ready" },
  { value: "revoked", label: "Revoked" },
];
const TIER_OPTIONS = [
  { value: "BAND_5_5_6_0", label: "B1–B2" },
  { value: "BAND_6_5", label: "B2+" },
  { value: "BAND_7_0_7_5", label: "C1" },
  { value: "BAND_8_0_PLUS", label: "C1–C2" },
];

// inputClass pins w-full — filter controls need fixed widths.
const filterClass = "px-3 py-2 border border-dvivid-border rounded-input bg-white text-dvivid-text-primary placeholder-dvivid-text-muted focus:outline-none focus:ring-2 focus:ring-dvivid-primary/12 focus:border-dvivid-primary transition-colors text-sm";

const fmtDate = (iso: string | null) => iso ? new Date(iso).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" }) : "—";
const fmtDateTime = (iso: string | null) => iso ? new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—";

function StagePill({ stage, label }: { stage: AutopilotState; label: string }) {
  const pill = AUTOPILOT_PILL[stage];
  if (!pill) return <span className="inline-flex px-2 py-0.5 rounded-full text-[11px] font-medium bg-dvivid-surface-alt text-dvivid-text-secondary">{label}</span>;
  return <span className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-medium ${pill.tone}`}>{label}</span>;
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div className="relative bg-white rounded-card shadow-card w-full max-w-md p-5 sm:p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-base font-semibold text-dvivid-text-primary">{title}</h2>
          <button onClick={onClose} aria-label="Close" className="text-dvivid-text-muted hover:text-dvivid-text-primary text-xl leading-none px-1">×</button>
        </div>
        {children}
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="border border-dvivid-border rounded-card p-4">
      <p className="text-xs font-semibold text-dvivid-text-muted uppercase tracking-wide mb-2.5">{title}</p>
      {children}
    </div>
  );
}

function KV({ k, v }: { k: string; v: string | null | undefined }) {
  return (
    <div className="flex justify-between gap-3 py-1">
      <span className="text-xs text-dvivid-text-muted shrink-0">{k}</span>
      <span className="text-xs text-dvivid-text-primary text-right break-words">{v || "—"}</span>
    </div>
  );
}

function InspectDrawer({ id, counselors, onClose, onDeleted, onReassigned }: {
  id: string; counselors: Counselor[];
  onClose: () => void; onDeleted: (id: string) => void; onReassigned: (id: string, name: string | null) => void;
}) {
  const [d, setD] = useState<StudentDetail | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const [counselorId, setCounselorId] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteErr, setDeleteErr] = useState("");

  useEffect(() => {
    setD(null); setLoadErr("");
    fetch(`/api/admin/student-database/${id}`).then(async res => {
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to load the record.");
      setD(data.student);
      setCounselorId(data.student.counselorId);
    }).catch(e => setLoadErr(e?.message ?? "Failed to load the record."));
  }, [id]);

  const save = async () => {
    if (!d) return;
    setSaving(true); setSaveMsg("");
    try {
      const res = await fetch(`/api/admin/student-database/${id}`, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ counselorId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Save failed.");
      setD(data.student);
      setSaveMsg("Saved.");
      onReassigned(id, data.student.counselorName);
    } catch (e: any) { setSaveMsg(e?.message ?? "Save failed."); }
    finally { setSaving(false); }
  };

  const doDelete = async () => {
    setDeleting(true); setDeleteErr("");
    try {
      const res = await fetch(`/api/admin/student-database/${id}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Delete failed.");
      onDeleted(id);
      onClose();
    } catch (e: any) { setDeleteErr(e?.message ?? "Delete failed."); setDeleting(false); }
  };

  return (
    <div className="fixed inset-0 z-40" role="dialog" aria-modal="true" aria-label="Student record">
      <div className="absolute inset-0 bg-black/30" onClick={onClose} />
      <div className="absolute right-0 top-0 h-full w-full max-w-xl bg-white shadow-card overflow-y-auto p-5 sm:p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-base font-semibold text-dvivid-text-primary">{d?.studentName ?? "Student record"}</h2>
          <button onClick={onClose} aria-label="Close" className="text-dvivid-text-muted hover:text-dvivid-text-primary text-xl leading-none px-1">×</button>
        </div>
        {loadErr && <ErrorState description={loadErr} onRetry={() => setD(null)} />}
        {!d && !loadErr && <LoadingRows rows={6} />}
        {d && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <StagePill stage={d.autopilotStage} label={d.autopilotLabel} />
              <span className="text-xs text-dvivid-text-muted">{d.status} · updated {fmtDateTime(d.updatedAt)}</span>
              {d.intake.linkActive && <span className="inline-flex px-2 py-0.5 rounded-full bg-dvivid-primary-light text-dvivid-primary text-[11px] font-medium">Link active</span>}
            </div>

            <div className="flex flex-wrap gap-2">
              <a href={`/profiler/${d.id}`} className="inline-flex items-center px-3 py-1.5 rounded-button bg-dvivid-primary text-white text-xs font-semibold hover:bg-dvivid-primary-dark">
                Open in Smart Profiler
              </a>
              <SecondaryButton onClick={() => setConfirmDelete(true)}>Delete Profile</SecondaryButton>
            </div>

            <Section title="Reassign Counselor">
              <div className="flex items-end gap-2">
                <label className="flex-1 text-xs text-dvivid-text-secondary">
                  Assigned counselor
                  <select value={counselorId} onChange={e => setCounselorId(e.target.value)} className={`mt-1 ${inputClass}`}>
                    {counselors.map(c => <option key={c.id} value={c.id}>{c.name} ({c.email})</option>)}
                  </select>
                </label>
                <PrimaryButton onClick={save} disabled={saving || counselorId === d.counselorId}>{saving ? "Saving…" : "Save"}</PrimaryButton>
              </div>
              {saveMsg && <p className={`mt-2 text-xs ${saveMsg === "Saved." ? "text-dvivid-success" : "text-dvivid-error"}`}>{saveMsg}</p>}
            </Section>

            <Section title="Contact & Target">
              <KV k="Name" v={d.contact.name} />
              <KV k="Email" v={d.contact.email} />
              <KV k="Phone" v={d.contact.phone} />
              <KV k="University" v={d.target.university} />
              <KV k="Program" v={d.target.program} />
              <KV k="Degree" v={d.target.degreeLevel} />
            </Section>

            <Section title="English">
              <KV k="Level" v={d.english.tierLabel ?? (d.autopilotStage === "awaiting_initial_uploads" || d.autopilotStage === "analyzing_uploads" ? "— (not analyzed yet)" : d.english.tier)} />
              <KV k="Test" v={d.english.test ? `${d.english.test.label}: ${d.english.test.parts}` : null} />
              {d.english.gapNote && <p className="mt-1 text-xs text-dvivid-warning">⚠ {d.english.gapNote}</p>}
            </Section>

            <Section title={`Uploaded Files (${d.uploadedFiles.length})`}>
              {d.uploadedFiles.length === 0 && <p className="text-xs text-dvivid-text-muted">No files yet.</p>}
              <ul className="space-y-1.5">
                {d.uploadedFiles.map((f, i) => (
                  <li key={i} className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-dvivid-text-primary truncate">{f.name}<span className="text-dvivid-text-muted">{f.documentType ? ` · ${f.documentType}` : ""}</span></span>
                    <span className={`shrink-0 inline-flex px-1.5 py-0.5 rounded text-[10px] font-medium ${f.uploadedBy === "student" ? "bg-dvivid-primary-light text-dvivid-primary" : "bg-dvivid-surface-alt text-dvivid-text-secondary"}`}>
                      {f.uploadedBy === "student" ? "Student" : "Counselor"}
                    </span>
                  </li>
                ))}
              </ul>
              {d.initialUpload && (
                <p className="mt-2 text-xs text-dvivid-text-muted">
                  Initial upload: {d.initialUpload.status}{d.initialUpload.fileCount ? ` (${d.initialUpload.fileCount} files)` : ""}
                  {d.initialUpload.error ? ` — ${d.initialUpload.error}` : ""}
                </p>
              )}
            </Section>

            {(d.education.length > 0 || d.workExperience.length > 0 || d.projects.length > 0) && (
              <Section title="Extracted Profile">
                {d.education.length > 0 && (
                  <div className="mb-2">
                    <p className="text-[11px] font-medium text-dvivid-text-secondary mb-1">Education</p>
                    {d.education.slice(0, 5).map((e: any, i: number) => (
                      <p key={i} className="text-xs text-dvivid-text-primary">{e.degree ?? e.title ?? "—"}{e.institution ? ` — ${e.institution}` : ""}{e.year ? ` (${e.year})` : ""}</p>
                    ))}
                  </div>
                )}
                {d.workExperience.length > 0 && (
                  <div className="mb-2">
                    <p className="text-[11px] font-medium text-dvivid-text-secondary mb-1">Experience</p>
                    {d.workExperience.slice(0, 5).map((w: any, i: number) => (
                      <p key={i} className="text-xs text-dvivid-text-primary">{w.role ?? w.title ?? "—"}{w.company ?? w.organization ? ` @ ${w.company ?? w.organization}` : ""}</p>
                    ))}
                  </div>
                )}
                {d.projects.length > 0 && (
                  <div>
                    <p className="text-[11px] font-medium text-dvivid-text-secondary mb-1">Projects</p>
                    {d.projects.slice(0, 5).map((p: any, i: number) => (
                      <p key={i} className="text-xs text-dvivid-text-primary">{p.name ?? p.title ?? "—"}</p>
                    ))}
                  </div>
                )}
              </Section>
            )}

            {d.requestedDocuments.length > 0 && (
              <Section title={`Requested Documents (${d.requestedDocuments.length})`}>
                <ul className="space-y-1.5">
                  {d.requestedDocuments.map(doc => (
                    <li key={doc.id} className="flex items-center justify-between gap-2 text-xs">
                      <span className="text-dvivid-text-primary truncate">{doc.label}</span>
                      <span className={`shrink-0 inline-flex px-1.5 py-0.5 rounded text-[10px] font-medium ${doc.status === "uploaded" ? "bg-dvivid-success-light text-dvivid-success" : doc.status === "processing" ? "bg-dvivid-primary-light text-dvivid-primary" : doc.status === "unavailable" ? "bg-dvivid-surface-alt text-dvivid-text-secondary" : doc.status === "failed" ? "bg-dvivid-error-light/60 text-dvivid-error" : "bg-dvivid-warning-light text-dvivid-warning"}`}>
                        {doc.status}
                      </span>
                    </li>
                  ))}
                </ul>
              </Section>
            )}

            {d.gapStatuses.length > 0 && (
              <Section title={`Gaps (${d.gapStatuses.length})`}>
                <ul className="space-y-1.5">
                  {d.gapStatuses.map((g: any, i: number) => (
                    <li key={i} className="flex items-center justify-between gap-2 text-xs">
                      <span className="text-dvivid-text-primary truncate">{g.title}</span>
                      <span className="shrink-0 text-[10px] text-dvivid-text-muted">{String(g.status).split("_").join(" ")}</span>
                    </li>
                  ))}
                </ul>
              </Section>
            )}

            <Section title="Questions & Delivery">
              <KV k="Questions" v={`${d.questionCount}`} />
              <KV k="Student answers" v={`${d.answerCount}`} />
              <KV k="WhatsApp" v={d.delivery.whatsapp ? `${d.delivery.whatsapp.status ?? "—"}${d.delivery.whatsapp.sentAt ? ` · ${fmtDateTime(d.delivery.whatsapp.sentAt)}` : ""}${d.delivery.whatsapp.reminderCount ? ` · ${d.delivery.whatsapp.reminderCount} reminder(s)` : ""}` : "not sent"} />
              <KV k="Email" v={d.delivery.email ? `${d.delivery.email.status ?? "—"}${d.delivery.email.sentAt ? ` · ${fmtDateTime(d.delivery.email.sentAt)}` : ""}` : "not sent"} />
              <KV k="Submitted" v={fmtDateTime(d.submittedAt)} />
            </Section>
          </div>
        )}
      </div>

      {confirmDelete && (
        <Modal title="Delete student profile?" onClose={() => setConfirmDelete(false)}>
          <p className="text-sm text-dvivid-text-secondary">
            Delete profile for <b>{d?.studentName}</b>{d?.contact.email ? ` (${d.contact.email})` : ""}? This permanently removes the profile and disables its student link.
          </p>
          {deleteErr && <p className="mt-3 text-sm text-dvivid-error" role="alert">{deleteErr}</p>}
          <div className="mt-5 flex items-center gap-3">
            <DangerButton onClick={doDelete} disabled={deleting}>{deleting ? "Deleting…" : "Delete Profile"}</DangerButton>
            <SecondaryButton onClick={() => setConfirmDelete(false)} disabled={deleting}>Cancel</SecondaryButton>
          </div>
        </Modal>
      )}
    </div>
  );
}

export default function StudentDatabasePage() {
  const consultant = useCurrentConsultant();
  const isAdmin = consultant?.role === "ADMIN";

  const [rows, setRows] = useState<StudentRow[]>([]);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [counselors, setCounselors] = useState<Counselor[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [forbidden, setForbidden] = useState(false);

  const [q, setQ] = useState("");
  const [qDebounced, setQDebounced] = useState("");
  const [stage, setStage] = useState("");
  const [counselorId, setCounselorId] = useState("");
  const [tier, setTier] = useState("");
  const [inspectId, setInspectId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<StudentRow | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteErr, setDeleteErr] = useState("");
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => setQDebounced(q), 300);
    return () => { if (debounceRef.current) clearTimeout(debounceRef.current); };
  }, [q]);

  const queryString = useCallback(() => {
    const sp = new URLSearchParams();
    if (qDebounced.trim()) sp.set("q", qDebounced.trim());
    if (stage) sp.set("stage", stage);
    if (counselorId) sp.set("counselorId", counselorId);
    if (tier) sp.set("englishTier", tier);
    const s = sp.toString();
    return s ? `?${s}` : "";
  }, [qDebounced, stage, counselorId, tier]);

  const load = useCallback(async () => {
    setLoading(true); setLoadError("");
    try {
      const res = await fetch(`/api/admin/student-database${queryString()}`);
      if (res.status === 403) { setForbidden(true); return; }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to load the student database.");
      setRows(data.students ?? []);
      setSummary(data.summary ?? null);
      setCounselors(data.counselors ?? []);
    } catch (e: any) {
      setLoadError(e?.message ?? "Failed to load the student database.");
    } finally { setLoading(false); }
  }, [queryString]);
  useEffect(() => { if (isAdmin !== false) load(); }, [load, isAdmin]);

  const exportCsv = () => { window.location.href = `/api/admin/student-database${queryString()}${queryString() ? "&" : "?"}format=csv`; };

  const doDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true); setDeleteErr("");
    try {
      const res = await fetch(`/api/admin/student-database/${deleteTarget.id}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Delete failed.");
      setRows(r => r.filter(x => x.id !== deleteTarget.id));
      setDeleteTarget(null);
      if (summary) setSummary(s => s ? { ...s, totalStudents: s.totalStudents - 1 } : s);
    } catch (e: any) { setDeleteErr(e?.message ?? "Delete failed."); }
    finally { setDeleting(false); }
  };

  const kpis = useMemo(() => summary ? [
    { label: "Total Students", value: summary.totalStudents, tone: "" },
    { label: "Uploaded Docs", value: summary.totalFiles, tone: "" },
    { label: "Waiting for Docs", value: summary.waitingForDocs + summary.analyzingDocs, tone: "text-indigo-700" },
    { label: "Waiting on Student", value: summary.waitingOnStudent, tone: "text-dvivid-warning" },
    { label: "Ready for SOP", value: summary.readyForSop, tone: "text-dvivid-success" },
    { label: "SOP Completed", value: summary.sopReady, tone: "text-dvivid-primary" },
  ] : [], [summary]);

  // Non-admin → clean gate (the API still enforces requireAdmin regardless).
  if ((consultant && !isAdmin) || forbidden) {
    return (
      <PageContainer>
        <PageHeader title="Student Database" subtitle="Admin-only visual database of every Smart Profiler student record." />
        <EmptyState title="Admin access required" description="This database is restricted to administrators. Ask an admin if you need access." />
      </PageContainer>
    );
  }

  return (
    <PageContainer>
      <PageHeader
        title="Student Database"
        subtitle="Every Smart Profiler student record — search, filter, inspect, reassign and export."
        action={<SecondaryButton onClick={exportCsv}>Export CSV</SecondaryButton>}
      />

      {summary && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 mb-5">
          {kpis.map(k => (
            <div key={k.label} className="bg-white border border-dvivid-border rounded-card px-4 py-3">
              <p className="text-[11px] text-dvivid-text-muted">{k.label}</p>
              <p className={`text-xl font-semibold ${k.tone || "text-dvivid-text-primary"}`}>{k.value}</p>
            </div>
          ))}
        </div>
      )}
      {summary && summary.analysisFailed > 0 && (
        <p className="mb-4 -mt-2 text-xs font-medium text-dvivid-error">
          {summary.analysisFailed} record{summary.analysisFailed === 1 ? "" : "s"} in Analysis Failed — open in Profiler to retry.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3 mb-3">
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search name, email, phone, university…"
          className={`w-72 ${filterClass}`} />
        <select value={stage} onChange={e => setStage(e.target.value)} className={`w-44 ${filterClass}`} aria-label="Stage filter">
          <option value="">All stages</option>
          {STAGE_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
        <select value={counselorId} onChange={e => setCounselorId(e.target.value)} className={`w-52 ${filterClass}`} aria-label="Counselor filter">
          <option value="">All counselors</option>
          {counselors.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <select value={tier} onChange={e => setTier(e.target.value)} className={`w-40 ${filterClass}`} aria-label="English level filter">
          <option value="">All levels</option>
          {TIER_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </div>

      <div className="bg-white border border-dvivid-border rounded-card shadow-card overflow-hidden">
        {loading ? <LoadingRows /> : loadError ? <ErrorState description={loadError} onRetry={load} /> : !rows.length ? (
          <EmptyState title="No students found" description="No profiler records match the current filters." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-dvivid-border-light bg-dvivid-surface-alt text-left text-xs text-dvivid-text-muted">
                  <th className="px-4 py-2.5 font-medium">Student</th>
                  <th className="px-4 py-2.5 font-medium">Target</th>
                  <th className="px-4 py-2.5 font-medium">English</th>
                  <th className="px-4 py-2.5 font-medium">Uploaded Data</th>
                  <th className="px-4 py-2.5 font-medium">Stage</th>
                  <th className="px-4 py-2.5 font-medium">Counselor</th>
                  <th className="px-4 py-2.5 font-medium">Updated</th>
                  <th className="px-4 py-2.5"></th>
                </tr>
              </thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.id} className="border-b border-dvivid-border-light last:border-0 hover:bg-dvivid-surface-alt/50">
                    <td className="px-4 py-3">
                      <p className="font-medium text-dvivid-text-primary">{r.studentName}</p>
                      <p className="text-xs text-dvivid-text-muted">{r.email || r.phone || "—"}</p>
                    </td>
                    <td className="px-4 py-3">
                      <p className="text-dvivid-text-secondary text-xs">{r.targetUniversity ?? "—"}</p>
                      <p className="text-xs text-dvivid-text-muted">{r.targetProgram ?? ""}</p>
                    </td>
                    <td className="px-4 py-3">
                      {r.englishTierLabel
                        ? <span className="inline-flex px-2 py-0.5 rounded-full text-[11px] font-medium bg-dvivid-primary-light text-dvivid-primary">{r.englishTierLabel}</span>
                        : <span className="text-xs text-dvivid-text-muted">—</span>}
                    </td>
                    <td className="px-4 py-3">
                      {r.fileCount
                        ? <span className="inline-flex px-2 py-0.5 rounded-full text-[11px] font-medium bg-dvivid-surface-alt text-dvivid-text-secondary">
                            {r.fileCount} file{r.fileCount === 1 ? "" : "s"}{r.studentUploadedFileCount ? ` · ${r.studentUploadedFileCount} by student` : ""}
                          </span>
                        : <span className="text-xs text-dvivid-text-muted">—</span>}
                    </td>
                    <td className="px-4 py-3"><StagePill stage={r.autopilotStage} label={r.autopilotLabel} /></td>
                    <td className="px-4 py-3 text-xs text-dvivid-text-secondary">{r.counselorName ?? "—"}</td>
                    <td className="px-4 py-3 text-xs text-dvivid-text-muted">{fmtDate(r.updatedAt)}</td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-1.5">
                        <SecondaryButton onClick={() => setInspectId(r.id)}>Inspect</SecondaryButton>
                        <a href={`/profiler/${r.id}`} className="inline-flex items-center px-3 py-1.5 rounded-button border border-dvivid-border text-xs font-medium text-dvivid-text-secondary hover:border-dvivid-primary/60 hover:text-dvivid-text-primary">
                          Open in Profiler
                        </a>
                        <button type="button" onClick={() => { setDeleteTarget(r); setDeleteErr(""); }}
                          className="inline-flex items-center px-3 py-1.5 rounded-button border border-dvivid-error/40 text-xs font-medium text-dvivid-error hover:bg-dvivid-error-light/40">
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {inspectId && (
        <InspectDrawer id={inspectId} counselors={counselors}
          onClose={() => setInspectId(null)}
          onDeleted={(rid) => { setRows(r => r.filter(x => x.id !== rid)); setInspectId(null); }}
          onReassigned={(rid, name) => setRows(r => r.map(x => x.id === rid ? { ...x, counselorName: name } : x))} />
      )}

      {deleteTarget && (
        <Modal title="Delete student profile?" onClose={() => setDeleteTarget(null)}>
          <p className="text-sm text-dvivid-text-secondary">
            Delete profile for <b>{deleteTarget.studentName}</b>{deleteTarget.email ? ` (${deleteTarget.email})` : ""}? This permanently removes the profile and disables its student link.
          </p>
          {deleteErr && <p className="mt-3 text-sm text-dvivid-error" role="alert">{deleteErr}</p>}
          <div className="mt-5 flex items-center gap-3">
            <DangerButton onClick={doDelete} disabled={deleting}>{deleting ? "Deleting…" : "Delete Profile"}</DangerButton>
            <SecondaryButton onClick={() => setDeleteTarget(null)} disabled={deleting}>Cancel</SecondaryButton>
          </div>
        </Modal>
      )}
    </PageContainer>
  );
}
