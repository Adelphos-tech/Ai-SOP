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
import { aggregateFindings, detectorVerdict } from "@/lib/writing-review/report";
import type { CorruptionWarning, DocumentHumanizeResult } from "@/lib/writing-review/document-humanizer";
import type { RyneModelSpec } from "@/lib/writing-review/ryne-models";
import type { DetectorId, DetectorScore } from "@/lib/writing-review/types";

type DocView = "humanized" | "original" | "side";

const FALLBACK_MODELS: RyneModelSpec[] = [
  { id: "apex", label: "Apex", pricePer1kUsd: 0.5, recommended: true },
  { id: "titan", label: "Titan", pricePer1kUsd: 0.5 },
  { id: "balanced", label: "Balanced", pricePer1kUsd: 0.08 },
];

const HISTORY_KEY = "standalone-detection-runs";
const MAX_HISTORY = 12;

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
  const [history, setHistory] = useState<any[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);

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
    try { setHistory(JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]")); } catch { /* corrupt history ignored */ }
    // Smart Profiler handoff — a generated SOP sent here pre-fills the input once.
    try {
      const prefill = sessionStorage.getItem("profiler_sop_draft");
      if (prefill?.trim()) { setInput(prefill); sessionStorage.removeItem("profiler_sop_draft"); }
    } catch { /* storage unavailable */ }
  }, []);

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
  }

  const resetWorkspace = () => {
    setHumanized(null); setHumanizeResult(null); setReport(null); setAudit(null);
    setLocked(new Set()); setHighlightPara(null); setFullTextEdit(false);
    editableRef.current = "";
  };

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
      setCheckTarget("humanized");
      setDocView("humanized");
      setReport(null); setAudit(null); setLocked(new Set());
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
      setReport({ ...data.detection, detectors: selected, text: checkedText });
      if (data.detection) {
        const entry = { id: crypto.randomUUID(), checkedAt: data.detection.checkedAt, detectors: selected, scores: data.detection.scores, target: checkTarget, words: countWords(checkedText) };
        const next = [entry, ...history].slice(0, MAX_HISTORY);
        setHistory(next);
        try { localStorage.setItem(HISTORY_KEY, JSON.stringify(next)); } catch { /* storage full — history skipped */ }
      }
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
                    {countWords(editableText || input).toLocaleString()} words{humanized != null ? ` · Ryne ${models.find(m => m.id === humanizeResult?.mode)?.label ?? humanizeResult?.mode}` : ""}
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

        {/* ---------- Report history (collapsible footer) ---------- */}
        {history.length > 0 && (
          <div className="border border-dvivid-border rounded-card bg-white">
            <button type="button" onClick={() => setHistoryOpen(!historyOpen)} aria-expanded={historyOpen}
              className="w-full flex items-center gap-2 px-4 py-2.5 text-left hover:bg-dvivid-surface-alt rounded-card">
              <span className="text-sm font-semibold text-dvivid-text-primary">Report history (this browser)</span>
              <span className={`ml-auto text-dvivid-text-muted text-xs transition-transform ${historyOpen ? "rotate-180" : ""}`}>▾</span>
            </button>
            {historyOpen && (
              <div className="px-4 pb-4 space-y-1.5">
                {history.map(h => (
                  <div key={h.id} className="flex items-center justify-between text-xs text-dvivid-text-secondary">
                    <span>{new Date(h.checkedAt).toLocaleString()} · {(h.detectors ?? []).map((d: string) => DETECTOR_NAMES[d as DetectorId] ?? d).join(", ")} · {h.target} · {h.words} words</span>
                    <span className="text-dvivid-text-muted">
                      {(h.scores ?? []).filter((s: any) => s.status === "SCORED" && detectorTileVisible(s)).map((s: any) => `${DETECTOR_NAMES[s.detector as DetectorId] ?? s.detector} ${Math.round(s.scorePercent)}%`).join(" · ") || "no scores"}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </PageContainer>
  );
}
