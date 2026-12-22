"use client";

// ============================================================
// Student page — "Humanized Document History" card.
//
// Lists the student's saved humanized docs (humanizer_runs under
// applicant_key student:<id>, humanized rows only — no detection-
// only drafts) newest-version first. Open reopens the exact run in
// /humanizer; .docx/PDF reuse the standalone-studio exporters.
// ============================================================

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { SecondaryButton, EmptyState, LoadingRows } from "@/components/ui";
import { DETECTOR_NAMES } from "@/components/writing-studio/shared";
import { detectorTileVisible } from "@/lib/writing-review/detectors";
import type { DetectorScore } from "@/lib/writing-review/types";

interface HistoryItem {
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

const modeBadge = (m: string) =>
  m === "balanced" ? "Balanced" : m === "titan" ? "Titan" : m === "apex" ? "Apex" : m === "selective" ? "Selective" : "Detection";

function download(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

export default function StudentHumanizedHistory({ studentId }: { studentId: string }) {
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch(
        `/api/humanizer/history?applicantKey=${encodeURIComponent(`student:${studentId}`)}&onlyHumanized=1`,
      );
      const d = await r.json().catch(() => ({}));
      if (r.ok) setItems(d.runs ?? []);
    } finally {
      setLoading(false);
    }
  }, [studentId]);

  useEffect(() => { void load(); }, [load]);

  const fetchRun = (id: string) =>
    fetch(`/api/humanizer/history/${id}`).then(r => (r.ok ? r.json() : null)).then(d => d?.run ?? null).catch(() => null);

  async function downloadDocx(item: HistoryItem) {
    setBusy(item.id);
    try {
      const run = await fetchRun(item.id);
      if (!run) return;
      const res = await fetch("/api/standalone-studio/export", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: run.humanizedText, format: "docx", title: "Humanizer & AI Check" }),
      });
      if (res.ok) download(await res.blob(), `${item.applicantName.replace(/\s+/g, "-")}-v${item.versionNumber}.docx`);
    } finally { setBusy(null); }
  }

  async function downloadPdf(item: HistoryItem) {
    setBusy(item.id);
    try {
      const run = await fetchRun(item.id);
      if (!run?.detectionReport) return;
      const res = await fetch("/api/standalone-studio/report-pdf", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: run.humanizedText, detection: run.detectionReport, title: item.applicantName }),
      });
      if (res.ok) download(await res.blob(), `${item.applicantName.replace(/\s+/g, "-")}-v${item.versionNumber}-ai-report.pdf`);
    } finally { setBusy(null); }
  }

  async function remove(item: HistoryItem) {
    if (!window.confirm(`Delete v${item.versionNumber} of "${item.applicantName}"? This cannot be undone.`)) return;
    setBusy(item.id);
    try {
      await fetch(`/api/humanizer/history/${item.id}`, { method: "DELETE" });
      setItems(prev => prev.filter(x => x.id !== item.id));
    } finally { setBusy(null); }
  }

  return (
    <section>
      <h2 className="text-base font-semibold text-dvivid-text-primary mb-3">Humanized Document History</h2>
      {loading ? (
        <div className="bg-white border border-dvivid-border rounded-card"><LoadingRows rows={2} /></div>
      ) : items.length === 0 ? (
        <div className="bg-white border border-dvivid-border rounded-card">
          <EmptyState
            title="No humanized documents yet"
            description="No humanized documents saved for this student yet."
            action={
              <Link href={`/humanizer?studentId=${encodeURIComponent(studentId)}`} target="_blank">
                <SecondaryButton>Open Humanizer</SecondaryButton>
              </Link>
            }
          />
        </div>
      ) : (
        <div className="bg-white border border-dvivid-border rounded-card divide-y divide-dvivid-border-light">
          {items.map(item => (
            <div key={item.id} className="px-4 py-3 flex items-center gap-2 flex-wrap text-xs">
              <span className="px-1.5 py-0.5 rounded-sm font-semibold bg-dvivid-surface-alt text-dvivid-text-primary">v{item.versionNumber}</span>
              <span className="px-1.5 py-0.5 rounded-sm bg-dvivid-surface-alt text-dvivid-text-secondary">{modeBadge(item.ryneMode)}</span>
              {(item.targetUniversity || item.program) && (
                <span className="text-dvivid-text-primary font-medium truncate max-w-[220px]">
                  {item.targetUniversity}{item.program ? ` (${item.program})` : ""}
                </span>
              )}
              <span className="text-dvivid-text-muted">{new Date(item.updatedAt).toLocaleString()}</span>
              <span className="text-dvivid-text-muted">{item.humanizedWordCount.toLocaleString()}w</span>
              {(item.detectionScores ?? []).filter(s => detectorTileVisible(s)).map(s => (
                <span key={s.detector} className="px-1.5 py-0.5 rounded-sm bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-medium">
                  {DETECTOR_NAMES[s.detector] ?? s.detector} {s.status === "SCORED" ? `${Math.round(s.scorePercent ?? 0)}%` : "err"}
                </span>
              ))}
              {item.hasQaAudit && <span className="px-1.5 py-0.5 rounded-sm bg-blue-50 border border-blue-200 text-blue-700 text-[10px] font-medium">QA</span>}
              <span className="ml-auto flex items-center gap-1.5">
                <Link href={`/humanizer?run=${item.id}`} target="_blank"
                  className="px-2 py-0.5 rounded border border-dvivid-primary/40 text-dvivid-primary text-[11px] font-medium hover:bg-dvivid-primary-light">
                  Open
                </Link>
                <button type="button" disabled={busy === item.id} onClick={() => void downloadDocx(item)}
                  className="px-2 py-0.5 rounded border border-dvivid-border-light text-dvivid-text-secondary text-[11px] font-medium hover:bg-gray-50 disabled:opacity-50">
                  .docx
                </button>
                {item.detectionScores?.length ? (
                  <button type="button" disabled={busy === item.id} onClick={() => void downloadPdf(item)}
                    className="px-2 py-0.5 rounded border border-dvivid-border-light text-dvivid-text-secondary text-[11px] font-medium hover:bg-gray-50 disabled:opacity-50">
                    Report PDF
                  </button>
                ) : null}
                <button type="button" disabled={busy === item.id} onClick={() => void remove(item)}
                  className="px-2 py-0.5 rounded border border-dvivid-border-light text-dvivid-error text-[11px] font-medium hover:bg-red-50 disabled:opacity-50">
                  {busy === item.id ? "…" : "Delete"}
                </button>
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
