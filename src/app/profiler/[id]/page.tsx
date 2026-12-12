"use client";

// ============================================================
// /profiler/[id] — Profile Review & Question Builder
// Tab 1: Editable Profile · Tab 2: AI Profile Brief ·
// Tab 3: Student Questions (ready for Phase 2 link)
// ============================================================

import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import {
  PageContainer, PrimaryButton, SecondaryButton, LoadingRows, ErrorState,
} from "@/components/ui";
import { MANUAL_OVERRIDE_VALUES, type ManualOverride } from "@/lib/profiler/ielts-calibration";

const TIER_LABEL: Record<string, string> = {
  BAND_5_5_6_0: "Band 5.5–6.0", BAND_6_5: "Band 6.5",
  BAND_7_0_7_5: "Band 7.0–7.5", BAND_8_0_PLUS: "Band 8.0+",
};
type Tab = "profile" | "brief" | "questions";

const fmt = (v: any) => (v == null || v === "" ? "—" : String(v));
const joinMeta = (...parts: (any)[]) => parts.filter(Boolean).join(" · ");

// ---------- small editable field ----------

function Ed({ label, value, onChange, multiline }: { label: string; value: string; onChange: (v: string) => void; multiline?: boolean }) {
  return (
    <label className="block">
      <span className="block text-[10px] uppercase tracking-wide text-dvivid-text-muted mb-0.5">{label}</span>
      {multiline ? (
        <textarea value={value} onChange={e => onChange(e.target.value)} rows={2}
          className="w-full px-2 py-1 border border-dvivid-border-light rounded text-sm focus:outline-none focus:shadow-focus" />
      ) : (
        <input value={value} onChange={e => onChange(e.target.value)}
          className="w-full px-2 py-1 border border-dvivid-border-light rounded text-sm focus:outline-none focus:shadow-focus" />
      )}
    </label>
  );
}

function EditableCard({ title, subtitle, onRemove, children }: {
  title: string; subtitle?: string; onRemove?: () => void; children: React.ReactNode;
}) {
  return (
    <div className="border border-dvivid-border rounded-card p-3.5 bg-white">
      <div className="flex items-start justify-between gap-2 mb-2">
        <div>
          <p className="text-sm font-semibold text-dvivid-text-primary">{title}</p>
          {subtitle && <p className="text-xs text-dvivid-text-muted">{subtitle}</p>}
        </div>
        {onRemove && <button type="button" onClick={onRemove} className="text-xs text-dvivid-error hover:underline shrink-0">Remove</button>}
      </div>
      <div className="grid sm:grid-cols-2 gap-2.5">{children}</div>
    </div>
  );
}

// ---------- calibration pill ----------

function CalibrationPill({ cal, onOverride }: { cal: any; onOverride: (v: ManualOverride) => void }) {
  const s = cal?.subScores;
  const bands = s ? [
    s.listening != null && `L ${s.listening}`,
    s.reading != null && `R ${s.reading}`,
    s.writing != null && `W ${s.writing}`,
    s.speaking != null && `S ${s.speaking}`,
    s.overall != null && `O ${s.overall}`,
  ].filter(Boolean).join(" · ") : null;
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-dvivid-primary-light text-dvivid-primary text-xs font-medium"
        title={cal?.basis ?? ""}>
        IELTS Calibration: {TIER_LABEL[cal?.tier] ?? "—"}
        {cal?.estimated && <span className="text-dvivid-text-muted">(est.)</span>}
      </span>
      {bands && <span className="text-[11px] text-dvivid-text-secondary">{s?.test}: {bands}</span>}
      {cal?.gapNote && <span className="text-[11px] text-dvivid-warning" title={cal.gapNote}>⚠ writing gap</span>}
      <select value={cal?.manualOverride ?? "Auto"} onChange={e => onOverride(e.target.value as ManualOverride)}
        className="px-2 py-1 border border-dvivid-border rounded text-[11px] text-dvivid-text-secondary focus:outline-none"
        title="Override the detected calibration">
        {MANUAL_OVERRIDE_VALUES.map(v => <option key={v} value={v}>{v === "Auto" ? "Auto" : `Override: ${v}`}</option>)}
      </select>
    </div>
  );
}

// ---------- conflict card ----------

function ConflictCard({ c, onResolve }: { c: any; onResolve: (v: string) => void }) {
  return (
    <div className="border border-dvivid-warning/40 bg-dvivid-warning-light/40 rounded-card p-3.5">
      <p className="text-xs font-semibold text-dvivid-warning uppercase tracking-wide mb-1">Conflict — {c.field}</p>
      <p className="text-sm text-dvivid-text-primary mb-2">
        Using <b>{fmt(c.chosenValue)}</b> <span className="text-xs text-dvivid-text-muted">(from {c.chosenSource})</span>
      </p>
      <p className="text-xs text-dvivid-text-secondary mb-2">{c.reason}</p>
      {(c.alternatives ?? []).map((a: any, i: number) => (
        <button key={i} type="button" onClick={() => onResolve(a.value)}
          className="mr-2 mb-1 px-2 py-1 text-[11px] border border-dvivid-border rounded bg-white hover:border-dvivid-primary text-dvivid-text-secondary">
          Use “{fmt(a.value)}” ({a.source})
        </button>
      ))}
    </div>
  );
}

export default function ProfilerDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [rec, setRec] = useState<any>(null);
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<Tab>("profile");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [newQ, setNewQ] = useState("");

  const load = useCallback(async () => {
    setLoading(true); setLoadError("");
    try {
      const res = await fetch(`/api/profiler/profiles/${id}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to load profile.");
      setRec(data.profile); setDirty(false);
    } catch (e: any) { setLoadError(e?.message ?? "Failed to load profile."); }
    finally { setLoading(false); }
  }, [id]);
  useEffect(() => { load(); }, [load]);

  const setP = (fn: (r: any) => any) => { setRec((r: any) => fn({ ...r })); setDirty(true); };
  const profile = rec?.profile ?? {};
  const brief = rec?.brief ?? {};
  const conflicts: any[] = profile.conflicts ?? [];
  const fileResults: any[] = profile.fileResults ?? [];
  const questions: any[] = rec?.questions ?? [];

  const updateArrayItem = (key: string, i: number, field: string, v: any) =>
    setP(r => { const arr = [...(r.profile[key] ?? [])]; arr[i] = { ...arr[i], [field]: v }; r.profile = { ...r.profile, [key]: arr }; return r; });
  const removeArrayItem = (key: string, i: number) =>
    setP(r => { const arr = (r.profile[key] ?? []).filter((_: any, j: number) => j !== i); r.profile = { ...r.profile, [key]: arr }; return r; });
  const addArrayItem = (key: string, item: any) =>
    setP(r => { r.profile = { ...r.profile, [key]: [...(r.profile[key] ?? []), item] }; return r; });

  const resolveConflict = (ci: number, value: string) =>
    setP(r => {
      const cs = [...(r.profile.conflicts ?? [])];
      const c = cs[ci];
      cs[ci] = { ...c, chosenValue: value, chosenSource: "counselor", resolved: true };
      r.profile = { ...r.profile, conflicts: cs };
      return r;
    });

  const moveQ = (i: number, dir: -1 | 1) => setP(r => {
    const q = [...r.questions]; const j = i + dir;
    if (j < 0 || j >= q.length) return r;
    [q[i], q[j]] = [q[j], q[i]]; r.questions = q; return r;
  });

  async function save() {
    setSaving(true); setNotice("");
    try {
      const res = await fetch(`/api/profiler/profiles/${id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          candidateName: rec.candidateName,
          targetUniversity: rec.targetUniversity, targetProgram: rec.targetProgram,
          degreeLevel: rec.degreeLevel,
          profile, questions,
          manualOverride: rec.englishCalibration?.manualOverride ?? "Auto",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to save.");
      setRec(data.profile); setDirty(false); setNotice("Saved.");
      setTimeout(() => setNotice(""), 2500);
    } catch (e: any) { setNotice(e?.message ?? "Failed to save."); }
    finally { setSaving(false); }
  }

  const sections = useMemo(() => ([
    { key: "education", title: "Education", fields: ["degree", "institution", "field", "startYear", "endYear", "score"], labels: ["Degree", "Institution", "Field", "Start", "End", "Score"], blank: { degree: "", institution: "", field: "", startYear: "", endYear: "", score: "" } },
    { key: "workExperience", title: "Work Experience", fields: ["title", "organization", "startDate", "endDate", "description"], labels: ["Title", "Organization", "Start", "End", "Description"], blank: { title: "", organization: "", startDate: "", endDate: "", description: "" } },
    { key: "projects", title: "Projects", fields: ["name", "role", "technologies", "description"], labels: ["Name", "Role", "Technologies", "Description"], blank: { name: "", role: "", technologies: "", description: "" } },
    { key: "testScores", title: "Test Scores", fields: ["test", "score", "date"], labels: ["Test", "Score", "Date"], blank: { test: "", score: "", date: "" } },
  ]), []);

  if (loading) return <PageContainer><LoadingRows /></PageContainer>;
  if (loadError || !rec) return <PageContainer><ErrorState description={loadError || "Profile not found."} onRetry={load} /></PageContainer>;

  return (
    <PageContainer>
      {/* ---- top bar ---- */}
      <div className="flex flex-wrap items-center gap-3 mb-4">
        <button onClick={() => router.push("/profiler")} className="text-sm text-dvivid-text-secondary hover:text-dvivid-primary">← Profiler</button>
        <input value={rec.candidateName} onChange={e => setP(r => { r.candidateName = e.target.value; return r; })}
          className="text-lg font-semibold text-dvivid-text-primary border-b border-transparent hover:border-dvivid-border focus:border-dvivid-primary focus:outline-none px-1"
          aria-label="Candidate name" />
        <input value={rec.targetProgram ?? ""} onChange={e => setP(r => { r.targetProgram = e.target.value; return r; })}
          placeholder="Target program" className="px-2 py-1 border border-dvivid-border rounded text-sm focus:outline-none" />
        <div className="flex-1" />
        <CalibrationPill cal={rec.englishCalibration}
          onOverride={v => setP(r => { r.englishCalibration = { ...r.englishCalibration, manualOverride: v }; return r; })} />
        <PrimaryButton onClick={save} disabled={!dirty || saving}>
          {saving ? "Saving…" : dirty ? "Save Changes ●" : "Save Changes"}
        </PrimaryButton>
      </div>
      {notice && <p className={`text-sm mb-3 ${notice === "Saved." ? "text-dvivid-success" : "text-dvivid-error"}`} role="status">{notice}</p>}

      {/* ---- tabs ---- */}
      <div className="flex gap-1 border-b border-dvivid-border-light mb-5">
        {([["profile", "Editable Profile"], ["brief", "AI Profile Brief"], ["questions", `Student Questions (${questions.length})`]] as [Tab, string][]).map(([t, label]) => (
          <button key={t} onClick={() => setTab(t)}
            className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors ${tab === t ? "border-dvivid-primary text-dvivid-primary" : "border-transparent text-dvivid-text-secondary hover:text-dvivid-primary"}`}>
            {label}
          </button>
        ))}
      </div>

      {/* ================= TAB 1: Editable Profile ================= */}
      {tab === "profile" && (
        <div className="space-y-6">
          <div className="grid sm:grid-cols-3 gap-3">
            <Ed label="Email" value={profile.email ?? ""} onChange={v => setP(r => { r.profile = { ...r.profile, email: v }; return r; })} />
            <Ed label="Phone" value={profile.phone ?? ""} onChange={v => setP(r => { r.profile = { ...r.profile, phone: v }; return r; })} />
            <Ed label="Detected target program" value={profile.detectedTargetProgram ?? ""} onChange={v => setP(r => { r.profile = { ...r.profile, detectedTargetProgram: v }; return r; })} />
          </div>

          {sections.map(sec => (
            <section key={sec.key}>
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-sm font-semibold text-dvivid-text-primary">{sec.title}</h3>
                <button type="button" onClick={() => addArrayItem(sec.key, { ...sec.blank })}
                  className="text-xs text-dvivid-primary hover:underline">+ Add</button>
              </div>
              <div className="space-y-2.5">
                {(profile[sec.key] ?? []).map((item: any, i: number) => (
                  <EditableCard key={i} title={fmt(item[sec.fields[0]])} subtitle={item.source ? `Source: ${item.source}` : undefined}
                    onRemove={() => removeArrayItem(sec.key, i)}>
                    {sec.fields.map((f, fi) => (
                      <Ed key={f} label={sec.labels[fi]} value={fmt(item[f]) === "—" ? "" : String(item[f])}
                        multiline={f === "description"} onChange={v => updateArrayItem(sec.key, i, f, v)} />
                    ))}
                  </EditableCard>
                ))}
                {!(profile[sec.key] ?? []).length && <p className="text-xs text-dvivid-text-muted">None extracted.</p>}
              </div>
            </section>
          ))}

          {["certifications", "achievements"].map(key => (
            <section key={key}>
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-sm font-semibold text-dvivid-text-primary capitalize">{key}</h3>
                <button type="button" onClick={() => addArrayItem(key, "")} className="text-xs text-dvivid-primary hover:underline">+ Add</button>
              </div>
              <div className="space-y-1.5">
                {(profile[key] ?? []).map((item: any, i: number) => (
                  <div key={i} className="flex items-center gap-2">
                    <input value={typeof item === "string" ? item : (item.name ?? item.detail ?? "")}
                      onChange={e => updateArrayItem(key, i, typeof item === "string" ? key : "name", e.target.value)}
                      className="flex-1 px-2 py-1 border border-dvivid-border-light rounded text-sm focus:outline-none" />
                    <button type="button" onClick={() => removeArrayItem(key, i)} className="text-xs text-dvivid-error">Remove</button>
                  </div>
                ))}
              </div>
            </section>
          ))}

          {/* English sub-scores */}
          {rec.englishCalibration?.subScores && (
            <section>
              <h3 className="text-sm font-semibold text-dvivid-text-primary mb-2">English Test</h3>
              <div className="border border-dvivid-border rounded-card p-3.5 text-sm text-dvivid-text-secondary">
                {rec.englishCalibration.subScores.test} — {joinMeta(
                  rec.englishCalibration.subScores.listening != null && `Listening ${rec.englishCalibration.subScores.listening}`,
                  rec.englishCalibration.subScores.reading != null && `Reading ${rec.englishCalibration.subScores.reading}`,
                  rec.englishCalibration.subScores.writing != null && `Writing ${rec.englishCalibration.subScores.writing}`,
                  rec.englishCalibration.subScores.speaking != null && `Speaking ${rec.englishCalibration.subScores.speaking}`,
                  rec.englishCalibration.subScores.overall != null && `Overall ${rec.englishCalibration.subScores.overall}`)}
                <p className="text-xs text-dvivid-text-muted mt-1">{rec.englishCalibration.basis}</p>
              </div>
            </section>
          )}

          {!!conflicts.length && (
            <section>
              <h3 className="text-sm font-semibold text-dvivid-text-primary mb-2">Conflicts to Resolve</h3>
              <div className="space-y-2.5">
                {conflicts.map((c, i) => <ConflictCard key={i} c={c} onResolve={v => resolveConflict(i, v)} />)}
              </div>
            </section>
          )}

          {!!fileResults.length && (
            <section>
              <h3 className="text-sm font-semibold text-dvivid-text-primary mb-2">Analyzed Files</h3>
              <div className="flex flex-wrap gap-2">
                {fileResults.map((f, i) => (
                  <span key={i} title={f.warning ?? f.documentType ?? ""}
                    className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] border ${f.status === "ok" ? "border-dvivid-success/40 bg-dvivid-success-light/40 text-dvivid-success" : f.status === "warning" ? "border-dvivid-warning/40 bg-dvivid-warning-light/40 text-dvivid-warning" : "border-dvivid-error/40 bg-dvivid-error-light/40 text-dvivid-error"}`}>
                    {f.fileName} · {f.documentType ?? f.status}
                  </span>
                ))}
              </div>
            </section>
          )}
        </div>
      )}

      {/* ================= TAB 2: AI Profile Brief ================= */}
      {tab === "brief" && (
        <div className="space-y-6 max-w-3xl">
          <section className="bg-white border border-dvivid-border rounded-card p-5">
            <h3 className="text-sm font-semibold text-dvivid-text-primary mb-2">Executive Summary</h3>
            <p className="text-sm text-dvivid-text-secondary leading-relaxed">{brief.executiveSummary || "—"}</p>
          </section>

          <section>
            <h3 className="text-sm font-semibold text-dvivid-text-primary mb-2">Strengths</h3>
            <div className="grid sm:grid-cols-2 gap-2.5">
              {(brief.strengths ?? []).map((s: any, i: number) => (
                <div key={i} className="border border-dvivid-success/30 bg-dvivid-success-light/30 rounded-card p-3.5">
                  <p className="text-sm font-medium text-dvivid-text-primary">{s.title}</p>
                  <p className="text-xs text-dvivid-text-secondary mt-1">{s.detail}</p>
                </div>
              ))}
            </div>
          </section>

          <section>
            <h3 className="text-sm font-semibold text-dvivid-text-primary mb-2">Gaps &amp; Risks</h3>
            <div className="space-y-2.5">
              {(brief.gapsAndRisks ?? []).map((g: any, i: number) => (
                <div key={i} className="border border-dvivid-warning/40 bg-dvivid-warning-light/30 rounded-card p-3.5">
                  <p className="text-sm font-medium text-dvivid-text-primary">{g.title}</p>
                  <p className="text-xs text-dvivid-text-secondary mt-1">{g.detail}</p>
                  <p className="text-xs text-dvivid-text-secondary mt-1.5"><b className="text-dvivid-primary">Mitigation:</b> {g.mitigation}</p>
                </div>
              ))}
            </div>
          </section>

          <section className="bg-white border border-dvivid-border rounded-card p-5">
            <h3 className="text-sm font-semibold text-dvivid-text-primary mb-3">Recommended SOP Angle</h3>
            <dl className="space-y-3 text-sm">
              <div><dt className="text-xs font-semibold text-dvivid-text-muted uppercase">Opening hook</dt><dd className="text-dvivid-text-secondary mt-0.5">{brief.recommendedSopAngle?.openingHook || "—"}</dd></div>
              <div><dt className="text-xs font-semibold text-dvivid-text-muted uppercase">Narrative arc</dt><dd className="text-dvivid-text-secondary mt-0.5">{brief.recommendedSopAngle?.narrativeArc || "—"}</dd></div>
              <div><dt className="text-xs font-semibold text-dvivid-text-muted uppercase">Career goals</dt><dd className="text-dvivid-text-secondary mt-0.5">{brief.recommendedSopAngle?.careerGoals || "—"}</dd></div>
            </dl>
          </section>
        </div>
      )}

      {/* ================= TAB 3: Questions ================= */}
      {tab === "questions" && (
        <div className="space-y-3 max-w-3xl">
          <p className="text-xs text-dvivid-text-muted">
            These questions will be sent to the student via a shareable link in Phase 2. Edit, reorder or add your own.
          </p>
          {questions.map((q: any, i: number) => (
            <div key={q.id} className="flex items-start gap-2 bg-white border border-dvivid-border rounded-card p-3.5">
              <div className="flex flex-col gap-0.5 pt-0.5">
                <button type="button" onClick={() => moveQ(i, -1)} disabled={i === 0} className="text-dvivid-text-muted hover:text-dvivid-primary disabled:opacity-30" aria-label="Move up">▲</button>
                <button type="button" onClick={() => moveQ(i, 1)} disabled={i === questions.length - 1} className="text-dvivid-text-muted hover:text-dvivid-primary disabled:opacity-30" aria-label="Move down">▼</button>
              </div>
              <div className="flex-1 space-y-1.5">
                <textarea value={q.prompt} rows={2}
                  onChange={e => setP(r => { const q2 = [...r.questions]; q2[i] = { ...q2[i], prompt: e.target.value }; r.questions = q2; return r; })}
                  className="w-full px-2 py-1 border border-dvivid-border-light rounded text-sm focus:outline-none" />
                <input value={q.helperText ?? ""} placeholder="Helper text (optional)"
                  onChange={e => setP(r => { const q2 = [...r.questions]; q2[i] = { ...q2[i], helperText: e.target.value }; r.questions = q2; return r; })}
                  className="w-full px-2 py-1 border border-dvivid-border-light rounded text-xs text-dvivid-text-secondary focus:outline-none" />
                <div className="flex items-center gap-3 text-[11px] text-dvivid-text-muted">
                  <span className="px-1.5 py-0.5 bg-dvivid-surface-alt rounded">{q.category}</span>
                  <span>{q.source === "ai" ? "AI suggested" : q.source === "default" ? "Core SOP" : "Counselor"}</span>
                  <label className="flex items-center gap-1">
                    <input type="checkbox" checked={!!q.required}
                      onChange={e => setP(r => { const q2 = [...r.questions]; q2[i] = { ...q2[i], required: e.target.checked }; r.questions = q2; return r; })} />
                    Required
                  </label>
                </div>
              </div>
              <button type="button" onClick={() => setP(r => { r.questions = r.questions.filter((_: any, j: number) => j !== i); return r; })}
                className="text-xs text-dvivid-error hover:underline pt-1">Delete</button>
            </div>
          ))}

          <div className="flex gap-2">
            <input value={newQ} onChange={e => setNewQ(e.target.value)} placeholder="Add a custom question…"
              className="flex-1 px-3 py-2 border border-dvivid-border rounded-input text-sm focus:outline-none focus:shadow-focus" />
            <SecondaryButton onClick={() => {
              if (!newQ.trim()) return;
              setP(r => { r.questions = [...r.questions, { id: crypto.randomUUID(), prompt: newQ.trim(), helperText: null, category: "Custom", source: "counselor", required: false }]; return r; });
              setNewQ("");
            }}>+ Add Custom Question</SecondaryButton>
          </div>

          <div className="pt-4 border-t border-dvivid-border-light flex items-center justify-between">
            <p className="text-xs text-dvivid-text-muted">Questions are saved on this profile and ready for the student intake link.</p>
            <span title="Available in Phase 2"><SecondaryButton disabled>Send Shareable Link (Phase 2)</SecondaryButton></span>
          </div>
        </div>
      )}
    </PageContainer>
  );
}
