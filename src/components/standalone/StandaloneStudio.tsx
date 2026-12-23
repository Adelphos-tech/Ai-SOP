"use client";

// ============================================================
// Standalone "Humanizer & AI Check" studio (/humanizer).
// 2-column workspace: LEFT — the always-visible interactive
// document (Humanized | Original | Side-by-Side, paragraph cards
// with Ryne re-humanize / manual edit / lock / revert). RIGHT —
// sticky action rail: compact AI detection, the read-only OpenAI
// QA advisor, and the export finish line. OpenAI NEVER rewrites
// text — only Ryne (or the counselor's own hands) does.
// ============================================================

import { useEffect, useMemo, useRef, useState } from "react";
import { PageContainer, PrimaryButton, SecondaryButton } from "@/components/ui";
import { Notice, TabBar, fmtUsd, DETECTOR_NAMES } from "@/components/writing-studio/shared";
import { FineTuneBar, defaultFineTune, type FineTuneState } from "@/components/writing-studio/fine-tune";
import { ParagraphTools, type ParaFlaggedSentence, type ParaFinding } from "@/components/writing-studio/paragraph-tools";
import { QaAdvisorCard, type QaAudit } from "@/components/writing-studio/qa-advisor-card";
import { listDetectorDescriptors, detectorErrorLabel, detectorTileVisible } from "@/lib/writing-review/detectors";
import { consumeHandoff } from "@/lib/writing-review/humanizer-handoff";
import { aggregateFindings, detectorVerdict } from "@/lib/writing-review/report";
import type { CorruptionWarning, DocumentHumanizeResult } from "@/lib/writing-review/document-humanizer";
import type { RyneModelSpec } from "@/lib/writing-review/ryne-models";
import { ryneModeLabel } from "@/lib/writing-review/ryne-mode-label";
import type { DetectorId, DetectorScore } from "@/lib/writing-review/types";

type DocView = "humanized" | "original" | "side";

const FALLBACK_MODELS: RyneModelSpec[] = [
  { id: "apex", label: "Apex", pricePer1kUsd: 0.5, recommended: true },
  { id: "titan", label: "Titan", pricePer1kUsd: 0.5 },
  { id: "balanced", label: "Balanced", pricePer1kUsd: 0.08 },
];

/** Applicant the current draft belongs to — drives grouping + the
 *  applicant_key every saved version is filed under. */
interface ApplicantLink {
  kind: "external" | "student" | "profiler";
  id?: string;
  name: string;
}

interface RunListItem {
  id: string;
  applicantKey: string;
  applicantName: string;
  targetUniversity: string | null;
  program: string | null;
  versionNumber: number;
  ryneMode: string;
  humanizedWordCount: number;
  detectionScores: DetectorScore[] | null;
  hasQaAudit: boolean;
  updatedAt: string;
}

const countWords = (t: string) => t.trim().split(/\s+/).filter(Boolean).length;
const countSentences = (t: string) => t.split(/[.!?]+/).map(s => s.trim()).filter(Boolean).length;

/** Extract plain paragraphs from a .docx (zip of XML) — client-side, no upload. */
async function extractDocxText(file: File): Promise<string> {
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const xml = await zip.file("word/document.xml")?.async("string");
  if (!xml) throw new Error("Not a valid .docx (missing document.xml)");
  return xml
    .replace(/<w:tab[^>]*\/>/g, " ")
    .replace(/<w:br[^>]*\/>/g, "\n")
    .replace(/<\/w:p>/g, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5_000);
}

interface StandaloneConfig {
  detectors: Array<{ detector: DetectorId; status: string; note?: string }>;
  detectionConfig: { runnable: string[]; maxDetectorsPerRun: number; configured: boolean; reservationCeilingUsd?: number | null };
  models: RyneModelSpec[];
  defaultModel: string;
  maxWords: number;
}

/** One pill per detector brand — a scored Beast Mode entry beats the
 *  same provider's unrun tile, so `Ryne AI` never appears twice. */
function dedupeScorePills(scores: DetectorScore[]): DetectorScore[] {
  const rank = (s: DetectorScore) => s.status === "SCORED" ? 0 : s.status === "ERROR" ? 1 : 2;
  const out = new Map<string, DetectorScore>();
  for (const s of scores) {
    if (!detectorTileVisible(s)) continue;
    const label = DETECTOR_NAMES[s.detector] ?? s.detector;
    const prev = out.get(label);
    if (!prev || rank(s) < rank(prev)) out.set(label, s);
  }
  return [...out.values()];
}

export function StandaloneStudio() {
  const [config, setConfig] = useState<StandaloneConfig | null>(null);
  const [configError, setConfigError] = useState("");

  // context bar — optional, feeds the QA advisor
  const [ctxUniversity, setCtxUniversity] = useState("");
  const [ctxProgram, setCtxProgram] = useState("");

  const [input, setInput] = useState("");
  const [humanized, setHumanized] = useState<string | null>(null);
  const [humanizeResult, setHumanizeResult] = useState<DocumentHumanizeResult | null>(null);
  const [mode, setMode] = useState<string>("balanced");
  const [modeChosen, setModeChosen] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  // document workspace
  const [docView, setDocView] = useState<DocView>("humanized");
  const [fullTextEdit, setFullTextEdit] = useState(false);
  const [editableText, setEditableText] = useState("");
  const [ft, setFt] = useState<FineTuneState>(defaultFineTune());
  const [locked, setLocked] = useState<Set<number>>(new Set());
  const [highlightPara, setHighlightPara] = useState<number | null>(null);

  // detection
  const [checkTarget, setCheckTarget] = useState<"original" | "humanized">("original");
  const [detectorsOpen, setDetectorsOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);
  const [report, setReport] = useState<any | null>(null);
  const [reportError, setReportError] = useState("");

  // applicant + persistent DB-backed run history (replaces the
  // browser-only detection history — paid rewrites are never lost)
  const [applicant, setApplicant] = useState<ApplicantLink>({ kind: "external", name: "" });
  const [applicantOpen, setApplicantOpen] = useState(false);
  const [applicantQ, setApplicantQ] = useState("");
  const [applicantHits, setApplicantHits] = useState<{ students: any[]; profiles: any[] }>({ students: [], profiles: [] });
  const [activeRun, setActiveRun] = useState<{ id: string; versionNumber: number } | null>(null);
  // Mode that produced the current draft when no live humanizeResult
  // exists — set on hydrate (?run=) and selective-run creation so the
  // context bar never renders "Ryne undefined".
  const [hydratedMode, setHydratedMode] = useState<string | null>(null);
  // Deep-link/handoff linkage — a student page or profiler card that
  // opened this tab. The badge is informational; versions still group
  // under applicant_key exactly like a manually-picked applicant.
  const [linkBadge, setLinkBadge] = useState<string | null>(null);
  const linkedApplicationId = useRef<string | null>(null);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [runs, setRuns] = useState<RunListItem[]>([]);
  const [historyQ, setHistoryQ] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set());
  const [runBusy, setRunBusy] = useState<string | null>(null);
  const lastSavedText = useRef("");
  const patchChain = useRef<Promise<void>>(Promise.resolve());

  // QA advisor
  const [audit, setAudit] = useState<(QaAudit & { text: string }) | null>(null);
  const [auditBusy, setAuditBusy] = useState(false);
  const [auditError, setAuditError] = useState("");
  const [batchBusy, setBatchBusy] = useState(false);

  const models = config?.models ?? FALLBACK_MODELS;
  const maxWords = config?.maxWords ?? 5_000;
  const words = countWords(input);
  const runnable = useMemo(() => new Set(config?.detectionConfig.runnable ?? []), [config]);
  const descriptors = useMemo(() => listDetectorDescriptors(), []);

  useEffect(() => {
    fetch("/api/standalone-studio/config")
      .then(r => r.json())
      .then(d => {
        if (d.error) throw new Error(d.error);
        setConfig(d);
        setSelected((d.detectionConfig?.runnable ?? []).slice(0, d.detectionConfig?.maxDetectorsPerRun ?? 3));
      })
      .catch(e => setConfigError(e?.message || "Could not load configuration"));
    refreshRuns();
    const params = new URLSearchParams(window.location.search);
    // Reload the exact saved document when shared/refreshed via ?run=<id>.
    const runId = params.get("run");
    if (runId) void hydrateRun(runId);
    // Cross-tab handoff / deep links (?handoff=, ?studentId=,
    // ?profilerProfileId=, ?applicationId=) — consume the single-use
    // payload, pre-fill the editor, and link the applicant. No run is
    // created until a Ryne pass actually finishes.
    const handoffToken = params.get("handoff");
    const payload = handoffToken ? consumeHandoff(handoffToken) : null;
    if (payload?.text?.trim()) setInput(payload.text);
    if (payload?.targetUniversity) setCtxUniversity(payload.targetUniversity);
    if (payload?.program) setCtxProgram(payload.program);
    if (payload?.country) setFt(f => ({ ...f, country: f.country || payload.country! }));
    const studentId = payload?.studentId ?? params.get("studentId");
    const profilerId = payload?.profilerProfileId ?? params.get("profilerProfileId");
    const appId = payload?.applicationId ?? params.get("applicationId");
    if (appId) linkedApplicationId.current = appId;
    if (studentId) void linkStudent(studentId, payload?.applicantName);
    else if (profilerId) void linkProfiler(profilerId, payload?.applicantName);
    else if (appId) void linkApplication(appId);
    if (handoffToken || studentId || profilerId || appId) {
      window.history.replaceState(null, "", runId ? `/humanizer?run=${runId}` : "/humanizer");
    }
    // Legacy handoff (pre-token builds) — consume then drop.
    try {
      const prefill = sessionStorage.getItem("profiler_sop_draft");
      if (prefill?.trim() && !payload?.text?.trim()) setInput(prefill);
      sessionStorage.removeItem("profiler_sop_draft");
    } catch { /* storage unavailable */ }
  }, []);

  // Applicant picker — debounced search across students + profiler profiles.
  useEffect(() => {
    if (!applicantOpen) return;
    const t = setTimeout(async () => {
      const q = applicantQ.trim();
      const [s, p] = await Promise.all([
        fetch(`/api/application/student?q=${encodeURIComponent(q)}&limit=8`).then(r => r.json()).catch(() => ({})),
        fetch(`/api/profiler/profiles?q=${encodeURIComponent(q)}`).then(r => r.json()).catch(() => ({})),
      ]);
      setApplicantHits({ students: s.students ?? [], profiles: (p.profiles ?? []).slice(0, 8) });
    }, 250);
    return () => clearTimeout(t);
  }, [applicantQ, applicantOpen]);

  // Default mode: recommended model for long drafts unless the user picked one.
  const recommended = models.find(m => m.recommended)?.id ?? "titan";
  useEffect(() => {
    if (!modeChosen) setMode(words > 500 ? recommended : "balanced");
  }, [words, modeChosen, recommended]);

  const checkedText = checkTarget === "humanized" && humanized != null ? editableText : input;
  const auditText = editableText || input;
  const detectionStale = !!report && report.text !== checkedText;
  const auditStale = !!audit && audit.text !== auditText;

  const findings = report ? aggregateFindings(report.text, report.passages ?? [], report.scores ?? []) : null;
  // Live pass wins; hydrated/selective runs fall back to the persisted
  // ryneMode. Null → the "· Ryne" suffix is omitted rather than "undefined".
  // detection_only runs get no "Ryne" prefix — Ryne never rewrote them.
  const activeMode = humanizeResult?.mode ?? hydratedMode;
  const activeModeLabel = ryneModeLabel(activeMode, models);
  const flaggedSentences: ParaFlaggedSentence[] = useMemo(() =>
    (findings?.findings ?? []).map((f: any) => ({
      text: f.text,
      detectors: (f.detectors ?? []).map((d: any) => DETECTOR_NAMES[d.detector as DetectorId] ?? d.detector),
    })), [findings]);
  const scorePills = useMemo(() => dedupeScorePills(report?.scores ?? []), [report]);
  const paras = useMemo(() => editableText.split(/\n{2,}/), [editableText]);

  // Mirror of editableText so sequential selective applies in one
  // batch each splice into the freshest base (React state would be
  // stale between back-to-back calls).
  const editableRef = useRef("");
  useEffect(() => { editableRef.current = editableText; }, [editableText]);

  /** A Ryne paragraph result coming from the ORIGINAL view — splices
   *  into the humanized draft at the same index, or starts a new
   *  draft whose untouched paragraphs are copied verbatim from the
   *  original. Either way the workspace lands on Humanized (Active). */
  function applySelective(i: number, newPara: string) {
    const hadHumanized = humanized != null;
    const base = (editableRef.current || input).split(/\n{2,}/);
    const next = [...base];
    if (i < next.length) next[i] = newPara; else next.push(newPara);
    const joined = next.join("\n\n");
    editableRef.current = joined;
    setEditableText(joined);
    setHumanized(prev => (prev == null ? joined : prev));
    setCheckTarget("humanized");
    setDocView("humanized");
    setFullTextEdit(false);
    setAudit(null); // findings describe the pre-splice text — re-audit
    // First selective pass from Original creates the run (detection/QA
    // carried — they still describe this doc); later splices PATCH via
    // the editableText watcher once activeRun lands.
    if (!hadHumanized && !activeRun && !runCreating.current) {
      setHydratedMode("selective");
      void persistNewRun("selective", input, joined, true);
    }
  }

  const resetWorkspace = () => {
    setHumanized(null); setHumanizeResult(null); setReport(null); setAudit(null);
    setLocked(new Set()); setHighlightPara(null); setFullTextEdit(false);
    setHydratedMode(null);
    editableRef.current = "";
  };

  // ---------- persistent run history (DB) ----------

  const applicantPayload = () => ({
    studentId: applicant.kind === "student" ? applicant.id : undefined,
    profilerProfileId: applicant.kind === "profiler" ? applicant.id : undefined,
    applicationId: linkedApplicationId.current ?? undefined,
    applicantName: applicant.name.trim() || "Untitled Applicant",
    targetUniversity: ctxUniversity.trim() || undefined,
    program: ctxProgram.trim() || undefined,
    country: ft.country || undefined,
  });

  /** Deep-link resolution — sets the applicant + badge and expands that
   *  applicant's history group so prior versions show immediately.
   *  Ownership is re-validated server-side on save. */
  function revealApplicantHistory(applicantKey: string) {
    setHistoryOpen(true);
    setOpenGroups(prev => new Set(prev).add(applicantKey));
  }
  async function linkStudent(id: string, knownName?: string) {
    const d = await fetch(`/api/application/student?id=${encodeURIComponent(id)}`)
      .then(r => (r.ok ? r.json() : null)).catch(() => null);
    const s = d?.student;
    const name = s ? `${s.firstName ?? ""} ${s.lastName ?? ""}`.trim() : (knownName ?? "");
    if (!s && !name) return;
    setApplicant({ kind: "student", id, name: name || "Student" });
    if (s?.country) setFt(f => ({ ...f, country: f.country || s.country }));
    setLinkBadge(`Student: ${name || "linked"}`);
    revealApplicantHistory(`student:${id}`);
  }
  async function linkProfiler(id: string, knownName?: string) {
    const d = await fetch(`/api/profiler/profiles/${encodeURIComponent(id)}`)
      .then(r => (r.ok ? r.json() : null)).catch(() => null);
    const p = d?.profile ?? d;
    const name = p?.candidateName ?? p?.candidate_name ?? knownName ?? "";
    setApplicant({ kind: "profiler", id, name: name || "Profiler applicant" });
    const uni = p?.targetUniversity ?? p?.target_university;
    const prog = p?.targetProgram ?? p?.target_program;
    if (uni) setCtxUniversity(c => c || String(uni));
    if (prog) setCtxProgram(c => c || String(prog));
    setLinkBadge(`Profiler: ${name || "linked"}`);
    revealApplicantHistory(`profiler:${id}`);
  }
  async function linkApplication(id: string) {
    // Application-only link — POST back-fills student_id + the
    // student:<id> applicant_key, so versions still group per student.
    const d = await fetch(`/api/application/list?applicationId=${encodeURIComponent(id)}`)
      .then(r => (r.ok ? r.json() : null)).catch(() => null);
    const app = d?.application ?? d?.app;
    const name = app ? `${app.studentFirstName ?? ""} ${app.studentLastName ?? ""}`.trim() : "";
    if (app?.studentId) { void linkStudent(app.studentId, name || undefined); return; }
    if (app?.universityName) setCtxUniversity(c => c || app.universityName);
    if (app?.programName) setCtxProgram(c => c || app.programName);
    setLinkBadge("Application linked");
  }

  async function refreshRuns(q = historyQ) {
    const r = await fetch(`/api/humanizer/history${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""}`);
    const d = await r.json().catch(() => ({}));
    if (r.ok) setRuns(d.runs ?? []);
  }

  /** Serialized PATCH queue — detection/QA/text saves never race; a
   *  later field always lands after the earlier one. */
  function queuePatch(patch: Record<string, any>) {
    const id = activeRun?.id;
    if (!id) return;
    patchChain.current = patchChain.current.then(async () => {
      setSaveState("saving");
      try {
        const res = await fetch(`/api/humanizer/history/${id}`, {
          method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch),
        });
        setSaveState(res.ok ? "saved" : "error");
        if (res.ok) void refreshRuns();
      } catch { setSaveState("error"); }
    }).catch(() => { /* keep the chain alive after a failed save */ });
  }

  /** New version (v1, v2, v3…) under the current applicant — called
   *  on every completed full humanize and the first selective pass.
   *  `includeReports` carries live detection/QA only when they still
   *  describe this exact draft (never onto a fresh full rewrite). */
  const runCreating = useRef(false);
  async function persistNewRun(ryneMode: string, orig: string, hum: string, includeReports = false) {
    runCreating.current = true;
    setSaveState("saving");
    try {
      const res = await fetch("/api/humanizer/history", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...applicantPayload(), ryneMode, fineTune: ft,
          originalText: orig, humanizedText: hum,
          detectionReport: includeReports ? report ?? undefined : undefined,
          qaAudit: includeReports ? audit ?? undefined : undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.run) throw new Error(data.error || "Save failed");
      setActiveRun({ id: data.run.id, versionNumber: data.run.versionNumber });
      lastSavedText.current = hum;
      setSaveState("saved");
      window.history.replaceState(null, "", `/humanizer?run=${data.run.id}`);
      void refreshRuns();
    } catch { setSaveState("error"); }
    finally { runCreating.current = false; }
  }

  /** Load a saved run back into the workspace — text, detection
   *  highlights and QA audit all restore from the DB row. */
  async function hydrateRun(id: string): Promise<boolean> {
    const res = await fetch(`/api/humanizer/history/${id}`);
    const d = await res.json().catch(() => ({}));
    if (!res.ok || !d.run) return false;
    const run = d.run;
    setApplicant(
      run.studentId ? { kind: "student", id: run.studentId, name: run.applicantName }
        : run.profilerProfileId ? { kind: "profiler", id: run.profilerProfileId, name: run.applicantName }
        : { kind: "external", name: run.applicantName === "Untitled Applicant" ? "" : run.applicantName });
    setCtxUniversity(run.targetUniversity ?? "");
    setCtxProgram(run.program ?? "");
    setFt(f => ({ ...f, ...(run.fineTune ?? {}), country: run.country ?? (run.fineTune?.country ?? f.country) }));
    setInput(run.originalText);
    setHumanized(run.humanizedText);
    setHumanizeResult(null);
    setHydratedMode(run.ryneMode ?? null);
    setEditableText(run.humanizedText);
    editableRef.current = run.humanizedText;
    lastSavedText.current = run.humanizedText;
    setDocView("humanized");
    setCheckTarget("humanized");
    setLocked(new Set());
    setFullTextEdit(false);
    setReport(run.detectionReport ?? null);
    setAudit(run.qaAudit ? { ...run.qaAudit, text: run.humanizedText } : null);
    setActiveRun({ id: run.id, versionNumber: run.versionNumber });
    setSaveState("saved");
    window.history.replaceState(null, "", `/humanizer?run=${run.id}`);
    return true;
  }

  function newDraft() {
    resetWorkspace();
    setInput(""); setEditableText("");
    setActiveRun(null); setSaveState("idle");
    lastSavedText.current = "";
    window.history.replaceState(null, "", "/humanizer");
  }

  // Debounced auto-save of the live humanized text — manual edits,
  // selective splices and batch re-humanizes all funnel through
  // editableText, so one watcher covers them all.
  useEffect(() => {
    if (!activeRun) return;
    const t = editableText;
    if (!t || t === lastSavedText.current) return;
    const tm = setTimeout(() => {
      if (t === lastSavedText.current) return;
      queuePatch({ humanizedText: t });
      lastSavedText.current = t; // assume-success to avoid thrash; a failed patch retries on next change
    }, 900);
    return () => clearTimeout(tm);
  }, [editableText, activeRun?.id]);

  async function onUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    setError("");
    try {
      const text = /\.docx$/i.test(f.name) ? await extractDocxText(f) : await f.text();
      if (!text.trim()) throw new Error("The file contained no readable text");
      setInput(text);
      resetWorkspace();
    } catch (err: any) {
      setError(err?.message || "Could not read that file");
    }
  }

  async function onHumanize() {
    const m = models.find(x => x.id === mode);
    const est = (countWords(input) / 1000) * (m?.pricePer1kUsd ?? 0.5);
    if (!window.confirm(
      `Humanize this text with Ryne ${m?.label ?? mode}?\n\n` +
      `${words.toLocaleString()} words will be sent to Ryne AI for rewriting (~${fmtUsd(est)} plus any retries). ` +
      `Afterwards you can run AI detection and the read-only OpenAI QA audit. Continue?`
    )) return;
    setRunning(true); setError("");
    try {
      const res = await fetch("/api/standalone-studio/humanize", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: input, mode, confirmPaid: true, operationId: crypto.randomUUID(),
          country: ft.country || undefined, fineTune: ft,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Humanization failed");
      setHumanized(data.result.content);
      setHumanizeResult(data.result);
      setEditableText(data.result.content);
      editableRef.current = data.result.content;
      setCheckTarget("humanized");
      setDocView("humanized");
      setReport(null); setAudit(null); setLocked(new Set());
      // Every paid pass becomes the next version under this applicant —
      // re-running on an open run creates v(N+1), never overwrites.
      void persistNewRun(data.result.mode ?? mode, input, data.result.content);
    } catch (e: any) {
      setError(e?.message || "Humanization failed");
    } finally {
      setRunning(false);
    }
  }

  async function onExportDocx() {
    const res = await fetch("/api/standalone-studio/export", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: editableText || input, format: "docx", title: "Humanizer & AI Check" }),
    });
    if (!res.ok) { const d = await res.json().catch(() => ({})); setError(d.error || "Export failed"); return; }
    download(await res.blob(), "humanized.docx");
  }

  async function onCheck() {
    if (!selected.length) return;
    setChecking(true); setReportError(""); setReport(null);
    try {
      const res = await fetch("/api/standalone-studio/detect", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: checkedText, detectors: selected, confirmPaid: true, operationId: crypto.randomUUID() }),
      });
      const data = await res.json();
      if (!res.ok && !data.detection) throw new Error(data.error || "Check failed");
      const full = { ...data.detection, detectors: selected, text: checkedText };
      setReport(full);
      if (data.detection) queuePatch({ detectionReport: full });
      if (!res.ok) setReportError(data.error || "Check failed");
      else if (data.notice) setReportError(data.notice);
    } catch (e: any) {
      setReportError(e?.message || "Check failed");
    } finally {
      setChecking(false);
    }
  }

  async function onQaAudit() {
    setAuditBusy(true); setAuditError("");
    try {
      const res = await fetch("/api/writing-review/qa-audit", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          originalText: input || undefined,
          humanizedText: auditText,
          context: {
            targetUniversity: ctxUniversity || undefined,
            program: ctxProgram || undefined,
            country: ft.country || undefined,
          },
          detectionFlags: {
            scores: report?.scores ?? undefined,
            flaggedSentences: flaggedSentences,
          },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setAuditError(data.error || "The QA check failed — try again."); return; }
      setAudit({ ...data, text: auditText });
      queuePatch({ qaAudit: data });
    } catch {
      setAuditError("Network error — the audit could not be completed.");
    } finally {
      setAuditBusy(false);
    }
  }

  /** One Ryne re-humanize call per recommended paragraph — sequential
   *  so each ledger operation settles cleanly. Locked paragraphs and
   *  out-of-range indices are skipped. */
  async function onRehumanizeRecommended() {
    if (!audit) return;
    const targets = audit.recommendedRyneParagraphs
      .filter(i => i >= 0 && i < paras.length && !locked.has(i));
    if (!targets.length) return;
    setBatchBusy(true);
    const next = [...paras];
    for (const i of targets) {
      const action = audit.paragraphFindings.find(f => f.paragraphIndex === i)?.recommendedAction ?? "";
      const pm = action === "rehumanize_titan" ? "titan" : action === "rehumanize_apex" ? "apex" : action === "rehumanize_balanced" ? "balanced" : mode;
      try {
        const res = await fetch("/api/writing-review/rehumanize-paragraph", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            paragraphText: next[i], originalParagraph: input.split(/\n{2,}/)[i],
            mode: pm, fineTune: ft, country: ft.country || undefined,
            operationId: crypto.randomUUID(),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.rewrittenParagraph) next[i] = data.rewrittenParagraph;
      } catch { /* one paragraph failing never blocks the rest */ }
    }
    setEditableText(next.join("\n\n"));
    setAudit(null); // findings no longer match the new text — re-audit
    setBatchBusy(false);
  }

  async function onReportPdf() {
    if (!report) return;
    const res = await fetch("/api/standalone-studio/report-pdf", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: report.text, detection: report, title: "Standalone text" }),
    });
    if (!res.ok) { const d = await res.json().catch(() => ({})); setReportError(d.error || "Report failed"); return; }
    download(await res.blob(), "ai-detection-report.pdf");
  }

  const batchTargets = audit
    ? audit.recommendedRyneParagraphs.filter(i => i < paras.length && !locked.has(i))
    : [];
  const batchWords = batchTargets.reduce((n, i) => n + countWords(paras[i] ?? ""), 0);
  const batchCost = batchTargets.reduce((n, i) => {
    const action = audit?.paragraphFindings.find(f => f.paragraphIndex === i)?.recommendedAction ?? "";
    const pm = action === "rehumanize_titan" ? "titan" : action === "rehumanize_apex" ? "apex" : "balanced";
    return n + (countWords(paras[i] ?? "") / 1000) * (models.find(m => m.id === pm)?.pricePer1kUsd ?? 0.5);
  }, 0);

  // ---------- history panel row actions ----------
  async function fetchRun(id: string) {
    const res = await fetch(`/api/humanizer/history/${id}`);
    const d = await res.json().catch(() => ({}));
    return res.ok ? d.run : null;
  }
  async function openRun(id: string) {
    setRunBusy(id);
    try { await hydrateRun(id); } finally { setRunBusy(null); }
  }
  async function downloadRunDocx(item: RunListItem) {
    setRunBusy(item.id);
    try {
      const run = await fetchRun(item.id);
      if (!run) return;
      const res = await fetch("/api/standalone-studio/export", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: run.humanizedText, format: "docx", title: "Humanizer & AI Check" }),
      });
      if (res.ok) download(await res.blob(), `${item.applicantName.replace(/\s+/g, "-")}-v${item.versionNumber}.docx`);
    } finally { setRunBusy(null); }
  }
  async function downloadRunPdf(item: RunListItem) {
    setRunBusy(item.id);
    try {
      const run = await fetchRun(item.id);
      if (!run?.detectionReport) return;
      const res = await fetch("/api/standalone-studio/report-pdf", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: run.humanizedText, detection: run.detectionReport, title: item.applicantName }),
      });
      if (res.ok) download(await res.blob(), `${item.applicantName.replace(/\s+/g, "-")}-v${item.versionNumber}-ai-report.pdf`);
    } finally { setRunBusy(null); }
  }
  async function deleteRunById(item: RunListItem) {
    if (!window.confirm(`Delete v${item.versionNumber} of "${item.applicantName}"? This cannot be undone.`)) return;
    setRunBusy(item.id);
    try {
      await fetch(`/api/humanizer/history/${item.id}`, { method: "DELETE" });
      if (activeRun?.id === item.id) { setActiveRun(null); setSaveState("idle"); window.history.replaceState(null, "", "/humanizer"); }
      void refreshRuns();
    } finally { setRunBusy(null); }
  }

  const groupedRuns = useMemo(() => {
    const m = new Map<string, RunListItem[]>();
    for (const r of runs) {
      const g = m.get(r.applicantKey) ?? [];
      g.push(r);
      m.set(r.applicantKey, g);
    }
    return [...m.entries()];
  }, [runs]);
  const modeBadge = (m: string) => ryneModeLabel(m, models) ?? "Detection";

  // The workspace (paragraph cards + rails) opens once a humanized
  // draft OR a detection report exists — detection alone upgrades the
  // input into interactive Original paragraph cards so flagged
  // paragraphs can be selectively humanized without a full run.
  const showWorkspace = humanized != null || report != null;

  /** Card 1 of the right rail — also shown pre-humanize so a counselor
   *  can score the original before spending on a rewrite. */
  const detectionCard = (
    <div className="border border-dvivid-border rounded-card bg-white p-4 space-y-3">
      <div className="flex items-center gap-2 flex-wrap">
        <p className="text-sm font-semibold text-dvivid-text-primary">AI Detection</p>
        {humanized != null && (
          <div className="inline-flex p-0.5 rounded-button border border-dvivid-border" role="group" aria-label="Check which text">
            {(["original", "humanized"] as const).map(t => (
              <button key={t} type="button" onClick={() => setCheckTarget(t)}
                className={`px-2 py-0.5 text-[11px] font-medium rounded-button transition-colors ${checkTarget === t ? "bg-dvivid-primary text-white" : "text-dvivid-text-secondary hover:bg-gray-50"}`}>
                {t === "original" ? "Original" : "Humanized"}
              </button>
            ))}
          </div>
        )}
        {detectionStale && (
          <span className="px-1.5 py-0.5 rounded-sm bg-amber-50 border border-amber-200 text-[10px] font-semibold text-amber-700">
            Text changed — re-run
          </span>
        )}
      </div>

      {scorePills.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {scorePills.map((s) => {
            const verdict = detectorVerdict(s);
            return (
              <span key={s.detector}
                title={s.error?.message ?? s.note ?? undefined}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-input border text-xs font-medium ${
                  s.status === "SCORED"
                    ? verdict === "AI" ? "border-red-300 bg-red-50 text-red-700"
                      : verdict === "HUMAN" ? "border-dvivid-success/40 bg-dvivid-success-light text-dvivid-success"
                      : "border-amber-300 bg-amber-50 text-amber-700"
                    : "border-amber-300 bg-amber-50 text-amber-800"}`}>
                {DETECTOR_NAMES[s.detector] ?? s.detector}
                {s.status === "SCORED" && typeof s.scorePercent === "number"
                  ? ` ${Math.round(s.scorePercent)}%`
                  : ` · ${detectorErrorLabel(s) ?? "Not checked"}`}
              </span>
            );
          })}
        </div>
      )}
      {findings && findings.flaggedSentences > 0 && (
        <p className="text-[11px] text-dvivid-text-secondary">
          {findings.flaggedSentences} of {findings.totalSentences} sentences flagged — highlighted on the document.
        </p>
      )}

      <button type="button" onClick={() => setDetectorsOpen(!detectorsOpen)} aria-expanded={detectorsOpen}
        className="text-[11px] font-medium text-dvivid-text-muted hover:text-dvivid-primary">
        {detectorsOpen ? "▾ Hide detector choices" : `+ Choose detectors (${selected.length} selected)`}
      </button>
      {detectorsOpen && (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {descriptors.filter(d => runnable.has(d.detector)).map(d => (
            <label key={d.detector} className={`flex items-center gap-1.5 px-2 py-1 rounded-input border text-[11px] font-medium cursor-pointer ${selected.includes(d.detector) ? "border-dvivid-primary/40 bg-dvivid-primary-light text-dvivid-primary" : "border-dvivid-border-light text-dvivid-text-secondary hover:bg-gray-50"}`}>
              <input type="checkbox" className="accent-dvivid-primary"
                checked={selected.includes(d.detector)}
                onChange={e => setSelected(s => e.target.checked ? [...s, d.detector] : s.filter(x => x !== d.detector))} />
              {DETECTOR_NAMES[d.detector] ?? d.name}
            </label>
          ))}
        </div>
      )}

      <SecondaryButton onClick={onCheck} disabled={checking || !selected.length || !checkedText.trim()} className="w-full">
        {checking ? "Checking…" : report ? "Re-run Detection" : "Run AI Detection"}
      </SecondaryButton>
      {reportError && <p className="text-[11px] text-dvivid-error">{reportError}</p>}
    </div>
  );

  return (
    <PageContainer>
      <div className="max-w-6xl mx-auto space-y-4">
        <div>
          <h1 className="text-xl font-semibold text-dvivid-text-primary">Humanizer &amp; AI Check</h1>
          <p className="text-sm text-dvivid-text-secondary mt-1">
            Paste or upload an externally-written SOP — Ryne humanizes it, detectors score it, and a read-only OpenAI audit tells you what still needs fixing.
          </p>
        </div>
        {configError && <Notice tone="warning">{configError} — using built-in defaults.</Notice>}
        {error && <Notice tone="error">{error}</Notice>}

        {/* ---------- Top compact context bar ---------- */}
        <div className="border border-dvivid-border rounded-card bg-white px-3 py-2.5 flex flex-wrap items-center gap-2">
          {/* Applicant picker — link to a student/profiler record or
              type a free-text name; drives version grouping. */}
          <div className="relative">
            <button type="button" onClick={() => setApplicantOpen(o => !o)} aria-expanded={applicantOpen}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-input border text-xs font-medium ${applicant.name ? "border-dvivid-primary/40 bg-dvivid-primary-light text-dvivid-primary" : "border-dvivid-border-light text-dvivid-text-secondary hover:bg-gray-50"}`}>
              <span className="text-dvivid-text-muted">Applicant:</span>
              <span className="max-w-[160px] truncate">{applicant.name || "Not set"}</span>
              <span className="text-[10px]">▾</span>
            </button>
            {linkBadge && applicant.id && (
              <span className="absolute -top-2 left-2 px-1 rounded-sm bg-dvivid-primary text-white text-[9px] font-semibold uppercase tracking-wide whitespace-nowrap">
                {linkBadge}
              </span>
            )}
            {applicantOpen && (
              <div className="absolute z-30 mt-1 w-72 border border-dvivid-border rounded-card bg-white shadow-card p-2 space-y-1.5">
                <input autoFocus value={applicantQ} onChange={e => setApplicantQ(e.target.value)}
                  placeholder="Search students / profiler…" maxLength={120}
                  className="w-full border border-dvivid-border-light rounded-input px-2 py-1 text-xs focus:outline-none focus-visible:shadow-focus" />
                <div className="max-h-52 overflow-y-auto space-y-0.5">
                  {applicantHits.students.map(s => (
                    <button key={s.id} type="button"
                      onClick={() => { setApplicant({ kind: "student", id: s.id, name: `${s.firstName} ${s.lastName}`.trim() }); if (s.country) setFt(f => ({ ...f, country: f.country || s.country })); setApplicantOpen(false); }}
                      className="w-full text-left px-2 py-1.5 rounded-input text-xs hover:bg-dvivid-surface-alt">
                      <span className="font-medium text-dvivid-text-primary">{s.firstName} {s.lastName}</span>
                      <span className="text-dvivid-text-muted"> · Student{s.country ? ` · ${s.country}` : ""}</span>
                    </button>
                  ))}
                  {applicantHits.profiles.map(p => (
                    <button key={p.id} type="button"
                      onClick={() => { setApplicant({ kind: "profiler", id: p.id, name: p.candidateName }); if (p.targetProgram) setCtxProgram(c => c || p.targetProgram); setApplicantOpen(false); }}
                      className="w-full text-left px-2 py-1.5 rounded-input text-xs hover:bg-dvivid-surface-alt">
                      <span className="font-medium text-dvivid-text-primary">{p.candidateName}</span>
                      <span className="text-dvivid-text-muted"> · Profiler{p.targetProgram ? ` · ${p.targetProgram}` : ""}</span>
                    </button>
                  ))}
                  {applicantQ.trim() && (
                    <button type="button"
                      onClick={() => { setApplicant({ kind: "external", name: applicantQ.trim() }); setApplicantOpen(false); }}
                      className="w-full text-left px-2 py-1.5 rounded-input text-xs hover:bg-dvivid-surface-alt text-dvivid-primary font-medium">
                      Use “{applicantQ.trim()}” (unlinked)
                    </button>
                  )}
                  {!applicantHits.students.length && !applicantHits.profiles.length && !applicantQ.trim() && (
                    <p className="px-2 py-1.5 text-[11px] text-dvivid-text-muted">Type a name to search, or keep it unlinked.</p>
                  )}
                </div>
                {applicant.name && (
                  <button type="button" onClick={() => { setApplicant({ kind: "external", name: "" }); setApplicantOpen(false); }}
                    className="w-full text-left px-2 py-1 text-[11px] text-dvivid-error hover:bg-red-50 rounded-input">
                    Clear applicant
                  </button>
                )}
              </div>
            )}
          </div>
          <input value={ctxUniversity} onChange={e => setCtxUniversity(e.target.value)}
            placeholder="Target University (optional)" maxLength={200}
            className="flex-1 min-w-[140px] border border-dvivid-border-light rounded-input px-2 py-1 text-xs focus:outline-none focus-visible:shadow-focus" />
          <input value={ctxProgram} onChange={e => setCtxProgram(e.target.value)}
            placeholder="Program (optional)" maxLength={200}
            className="flex-1 min-w-[120px] border border-dvivid-border-light rounded-input px-2 py-1 text-xs focus:outline-none focus-visible:shadow-focus" />
          <select value={mode} onChange={e => { setMode(e.target.value); setModeChosen(true); }} disabled={running}
            className="px-2 py-1 text-xs border border-dvivid-border-light rounded-input bg-white text-dvivid-text-primary">
            {models.map(m => (
              <option key={m.id} value={m.id}>
                {m.label}{m.recommended ? " (Recommended)" : ""} · ${m.pricePer1kUsd.toFixed(2)}/1K
              </option>
            ))}
          </select>
          <button type="button" onClick={() => fileRef.current?.click()}
            className="px-2.5 py-1 rounded border border-dvivid-border-light text-dvivid-text-secondary hover:bg-gray-50 text-xs font-medium">
            Upload .docx / .txt
          </button>
          <input ref={fileRef} type="file" accept=".txt,.docx" className="hidden" onChange={onUpload} />
          <span className="text-xs text-dvivid-text-muted whitespace-nowrap">
            {words.toLocaleString()}/{maxWords.toLocaleString()} words
          </span>
          {/* live save status — every paid rewrite is versioned */}
          <span className={`px-1.5 py-0.5 rounded-sm text-[10px] font-semibold border whitespace-nowrap ${
            saveState === "saved" ? "border-dvivid-success/40 bg-dvivid-success-light text-dvivid-success"
            : saveState === "saving" ? "border-dvivid-border-light bg-gray-50 text-dvivid-text-secondary"
            : saveState === "error" ? "border-red-300 bg-red-50 text-red-700"
            : "border-dvivid-border-light text-dvivid-text-muted"}`}>
            {saveState === "saving" ? "Saving…"
              : saveState === "saved" && activeRun ? `Saved · v${activeRun.versionNumber}`
              : saveState === "error" ? "Save failed — will retry on next change"
              : "Unsaved draft"}
          </span>
          {activeRun && (
            <button type="button" onClick={newDraft}
              className="px-2 py-0.5 rounded border border-dvivid-border-light text-[11px] font-medium text-dvivid-text-secondary hover:text-dvivid-primary hover:border-dvivid-primary whitespace-nowrap">
              + New Draft
            </button>
          )}
        </div>

        {!showWorkspace ? (
          /* ---------- Pre-humanize: input + CTA + detection rail ---------- */
          <div className="grid lg:grid-cols-5 gap-4 items-start">
            <div className="lg:col-span-3 space-y-3">
              <div className="border border-dvivid-border rounded-card bg-white p-4 space-y-3">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <span className="text-sm font-semibold text-dvivid-text-primary">SOP text</span>
                  <span className="text-xs text-dvivid-text-muted">
                    {countSentences(input)} sentences
                  </span>
                </div>
                <textarea
                  value={input}
                  onChange={e => { setInput(e.target.value); resetWorkspace(); }}
                  placeholder="Paste the SOP text here — paragraphs separated by blank lines…"
                  className="w-full min-h-[220px] px-3 py-2.5 text-sm border border-dvivid-border-light rounded-input focus-ring leading-relaxed resize-y"
                />
                {words > maxWords && <Notice tone="error">This text is over the {maxWords.toLocaleString()}-word limit.</Notice>}
              </div>
              <FineTuneBar value={ft} onChange={setFt} mode={mode} writingDnaAvailable={!!input.trim()} />
              <div className="flex items-center gap-3 flex-wrap">
                <PrimaryButton onClick={onHumanize} disabled={running || !input.trim() || words > maxWords}>
                  {running ? "Humanizing…" : "Humanize Document"}
                </PrimaryButton>
                {words > 500 && !modeChosen && (
                  <p className="text-xs text-dvivid-text-muted">{(models.find(m => m.recommended)?.label ?? "Titan")} is recommended for full-length SOPs.</p>
                )}
              </div>
            </div>
            <div className="lg:col-span-2 lg:sticky lg:top-4">
              {detectionCard}
            </div>
          </div>
        ) : (
          /* ---------- 2-column workspace ---------- */
          <div className="grid lg:grid-cols-5 gap-4 items-start">
            {/* LEFT (~60%) — interactive document workspace */}
            <div className="lg:col-span-3 space-y-3 min-w-0">
              <div className="border border-dvivid-border rounded-card bg-white">
                <div className="flex items-center gap-2 px-3 py-2 border-b border-dvivid-border-light flex-wrap">
                  {humanized != null ? (
                    <TabBar<DocView>
                      tabs={[
                        { id: "humanized", label: "Humanized (Active)" },
                        { id: "original", label: "Original" },
                        { id: "side", label: "Side-by-Side" },
                      ]}
                      value={docView} onChange={setDocView} label="Document view"
                    />
                  ) : (
                    <span className="px-2.5 py-1 text-xs font-semibold rounded-button bg-dvivid-primary text-white">Original (Active)</span>
                  )}
                  {humanized != null && docView === "humanized" && (
                    <button type="button" onClick={() => setFullTextEdit(!fullTextEdit)}
                      className={`ml-auto px-2.5 py-1 text-xs font-medium rounded-button border ${fullTextEdit ? "border-dvivid-primary/50 bg-dvivid-primary-light text-dvivid-primary" : "border-dvivid-border-light text-dvivid-text-secondary hover:text-dvivid-primary"}`}>
                      {fullTextEdit ? "Paragraph cards" : "Edit full text"}
                    </button>
                  )}
                  <span className={`${docView === "humanized" && humanized != null ? "" : "ml-auto"} text-xs text-dvivid-text-muted`}>
                    {countWords(editableText || input).toLocaleString()} words{humanized != null && activeModeLabel ? ` · ${activeMode === "detection_only" ? "" : "Ryne "}${activeModeLabel}` : ""}
                  </span>
                </div>

                {(humanizeResult?.wordCountNotice || (humanizeResult?.corruptionWarnings?.length ?? 0) > 0) && (
                  <div className="px-3 pt-3">
                    <Notice tone="warning">
                      {humanizeResult?.wordCountNotice ? `${humanizeResult.wordCountNotice} ` : ""}
                      {(humanizeResult?.corruptionWarnings?.length ?? 0) > 0 &&
                        `${humanizeResult!.corruptionWarnings.length} issue(s) to check: ${humanizeResult!.corruptionWarnings.map((w: CorruptionWarning) => `section ${w.sectionIndex + 1} — ${w.reason}`).join("; ")}.`}
                    </Notice>
                  </div>
                )}

                <div className="p-4 max-h-[70vh] overflow-y-auto">
                  {(docView === "original" || humanized == null) && (
                    <ParagraphTools
                      text={input}
                      originalText={input}
                      onChange={setInput}
                      onRyneApply={applySelective}
                      editable={false}
                      flaggedSentences={report?.text === input ? flaggedSentences : []}
                      locked={locked}
                      onToggleLock={i => setLocked(s => { const n = new Set(s); n.has(i) ? n.delete(i) : n.add(i); return n; })}
                      models={models}
                      country={ft.country || undefined}
                      fineTune={ft}
                    />
                  )}
                  {docView === "humanized" && humanized != null && (fullTextEdit ? (
                    <textarea
                      value={editableText}
                      onChange={e => { setEditableText(e.target.value); setAudit(a => a ? { ...a } : a); }}
                      className="w-full min-h-[420px] text-sm leading-relaxed text-dvivid-text-primary whitespace-pre-wrap border-0 focus:outline-none resize-y"
                    />
                  ) : (
                    <ParagraphTools
                      text={editableText}
                      originalText={input}
                      onChange={setEditableText}
                      flaggedSentences={report?.text === editableText ? flaggedSentences : []}
                      findings={auditStale ? [] : (audit?.paragraphFindings ?? [])}
                      locked={locked}
                      onToggleLock={i => setLocked(s => { const n = new Set(s); n.has(i) ? n.delete(i) : n.add(i); return n; })}
                      highlightIndex={highlightPara}
                      models={models}
                      country={ft.country || undefined}
                      fineTune={ft}
                    />
                  ))}
                  {docView === "side" && humanized != null && (
                    <div className="grid md:grid-cols-2 gap-4">
                      <div className="space-y-3 text-sm leading-relaxed text-dvivid-text-secondary">
                        <p className="text-[10px] font-semibold uppercase tracking-wide text-dvivid-text-muted">Original</p>
                        {input.split(/\n{2,}/).map((p, i) => <p key={i} className="whitespace-pre-wrap">{p}</p>)}
                      </div>
                      <div className="space-y-3 text-sm leading-relaxed text-dvivid-text-primary border-l border-dvivid-border-light pl-4">
                        <p className="text-[10px] font-semibold uppercase tracking-wide text-dvivid-text-muted">Humanized</p>
                        {paras.map((p, i) => <p key={i} className="whitespace-pre-wrap">{p}</p>)}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* RIGHT (~40%) — sticky action rail */}
            <div className="lg:col-span-2 space-y-4 lg:sticky lg:top-4">
              {/* Card 1 — compact AI detection */}
              {detectionCard}

              {/* Card 2 — read-only QA advisor */}
              <QaAdvisorCard
                audit={audit}
                busy={auditBusy}
                stale={auditStale}
                error={auditError}
                onRun={onQaAudit}
                onJumpToParagraph={i => { setDocView("humanized"); setFullTextEdit(false); setHighlightPara(i); setTimeout(() => setHighlightPara(null), 2500); }}
                onRehumanizeRecommended={onRehumanizeRecommended}
                batchWords={batchWords}
                batchCostUsd={batchCost}
                batchBusy={batchBusy}
              />

              {/* Card 3 — finish line */}
              <div className="border border-dvivid-border rounded-card bg-white p-4 space-y-2">
                <p className="text-sm font-semibold text-dvivid-text-primary">Finish</p>
                <div className="grid grid-cols-1 gap-2">
                  <SecondaryButton onClick={() => { navigator.clipboard.writeText(editableText); setCopied(true); setTimeout(() => setCopied(false), 2000); }}>
                    {copied ? "✓ Copied" : "Copy Final SOP"}
                  </SecondaryButton>
                  <SecondaryButton onClick={onExportDocx}>Download .docx</SecondaryButton>
                  <SecondaryButton onClick={onReportPdf} disabled={!report}>
                    Download AI Report PDF
                  </SecondaryButton>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ---------- Applicant history (DB-backed, grouped) ---------- */}
        <div className="border border-dvivid-border rounded-card bg-white">
          <button type="button" onClick={() => setHistoryOpen(!historyOpen)} aria-expanded={historyOpen}
            className="w-full flex items-center gap-2 px-4 py-2.5 text-left hover:bg-dvivid-surface-alt rounded-card">
            <span className="text-sm font-semibold text-dvivid-text-primary">Applicant history</span>
            <span className="text-[11px] text-dvivid-text-muted">{runs.length ? `${runs.length} saved version${runs.length === 1 ? "" : "s"}` : "saved runs appear here"}</span>
            <span className={`ml-auto text-dvivid-text-muted text-xs transition-transform ${historyOpen ? "rotate-180" : ""}`}>▾</span>
          </button>
          {historyOpen && (
            <div className="px-4 pb-4 space-y-3">
              <input value={historyQ} onChange={e => { setHistoryQ(e.target.value); }}
                onKeyDown={e => { if (e.key === "Enter") void refreshRuns(e.currentTarget.value); }}
                onBlur={() => void refreshRuns(historyQ)}
                placeholder="Filter by applicant or university…" maxLength={120}
                className="w-full max-w-sm border border-dvivid-border-light rounded-input px-2 py-1.5 text-xs focus:outline-none focus-visible:shadow-focus" />
              {groupedRuns.length === 0 && (
                <p className="text-xs text-dvivid-text-muted">No saved runs yet — every humanized document is versioned here automatically.</p>
              )}
              {groupedRuns.map(([key, items]) => {
                const head = items[0];
                const open = openGroups.has(key);
                const latest = items.reduce((a, b) => a.updatedAt > b.updatedAt ? a : b).updatedAt;
                return (
                  <div key={key} className="border border-dvivid-border-light rounded-card">
                    <button type="button"
                      onClick={() => setOpenGroups(s => { const n = new Set(s); n.has(key) ? n.delete(key) : n.add(key); return n; })}
                      className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-dvivid-surface-alt rounded-card">
                      <span className="text-xs font-semibold text-dvivid-text-primary truncate">
                        {head.applicantName}
                        {head.targetUniversity ? ` · ${head.targetUniversity}` : ""}
                        {head.program ? ` (${head.program})` : ""}
                      </span>
                      <span className="text-[11px] text-dvivid-text-muted whitespace-nowrap">
                        {items.length} version{items.length === 1 ? "" : "s"} · {new Date(latest).toLocaleDateString()}
                      </span>
                      <span className={`ml-auto text-dvivid-text-muted text-xs transition-transform ${open ? "rotate-180" : ""}`}>▾</span>
                    </button>
                    {open && (
                      <div className="px-3 pb-3 space-y-1.5">
                        {items.map(item => (
                          <div key={item.id} className="flex items-center gap-2 flex-wrap text-xs border-t border-dvivid-border-light pt-1.5">
                            <span className={`px-1.5 py-0.5 rounded-sm font-semibold ${activeRun?.id === item.id ? "bg-dvivid-primary text-white" : "bg-dvivid-surface-alt text-dvivid-text-primary"}`}>v{item.versionNumber}</span>
                            <span className="px-1.5 py-0.5 rounded-sm bg-dvivid-surface-alt text-dvivid-text-secondary">{modeBadge(item.ryneMode)}</span>
                            <span className="text-dvivid-text-muted">{new Date(item.updatedAt).toLocaleString()}</span>
                            <span className="text-dvivid-text-muted">{item.humanizedWordCount.toLocaleString()}w</span>
                            {(item.detectionScores ?? []).filter(s => detectorTileVisible(s)).map(s => (
                              <span key={s.detector} className="px-1.5 py-0.5 rounded-sm bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-medium">
                                {DETECTOR_NAMES[s.detector] ?? s.detector} {s.status === "SCORED" ? `${Math.round(s.scorePercent ?? 0)}%` : "err"}
                              </span>
                            ))}
                            {item.hasQaAudit && <span className="px-1.5 py-0.5 rounded-sm bg-blue-50 border border-blue-200 text-blue-700 text-[10px] font-medium">QA</span>}
                            <span className="ml-auto flex items-center gap-1.5">
                              <button type="button" disabled={runBusy === item.id} onClick={() => void openRun(item.id)}
                                className="px-2 py-0.5 rounded border border-dvivid-primary/40 text-dvivid-primary text-[11px] font-medium hover:bg-dvivid-primary-light disabled:opacity-50">
                                {runBusy === item.id ? "…" : "Open"}
                              </button>
                              <button type="button" disabled={runBusy === item.id} onClick={() => void downloadRunDocx(item)}
                                className="px-2 py-0.5 rounded border border-dvivid-border-light text-dvivid-text-secondary text-[11px] hover:bg-gray-50 disabled:opacity-50">.docx</button>
                              {item.detectionScores?.length ? (
                                <button type="button" disabled={runBusy === item.id} onClick={() => void downloadRunPdf(item)}
                                  className="px-2 py-0.5 rounded border border-dvivid-border-light text-dvivid-text-secondary text-[11px] hover:bg-gray-50 disabled:opacity-50">Report PDF</button>
                              ) : null}
                              <button type="button" disabled={runBusy === item.id} onClick={() => void deleteRunById(item)}
                                className="px-2 py-0.5 rounded border border-red-200 text-dvivid-error text-[11px] hover:bg-red-50 disabled:opacity-50">Delete</button>
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </PageContainer>
  );
}
