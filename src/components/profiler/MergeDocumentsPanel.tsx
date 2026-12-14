"use client";

// ============================================================
// MergeDocumentsPanel — validated dropzone + live per-file NDJSON
// progress card for merging follow-up documents into an existing
// profile. Mirrors the upload UX of the /profiler desk.
// ============================================================

import { useEffect, useRef, useState } from "react";
import { PrimaryButton, SecondaryButton } from "@/components/ui";
import {
  validateProfilerFiles, type ProfilerFileRejection,
} from "@/lib/profiler/file-validation";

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

function fmtElapsed(totalSec: number): string {
  return `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, "0")}`;
}

export default function MergeDocumentsPanel({
  profileId,
  onComplete,
  onCancel,
}: {
  profileId: string;
  /** Fired with the merge `complete` payload { profile, newSuggestedQuestions, summary }. */
  onComplete: (payload: any) => void;
  onCancel: () => void;
}) {
  const [picked, setPicked] = useState<File[]>([]);
  const [fileIssues, setFileIssues] = useState<ProfilerFileRejection[]>([]);
  const [dragging, setDragging] = useState(false);
  const [running, setRunning] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [fileStates, setFileStates] = useState<FileStatus[]>([]);
  const [fileWarnings, setFileWarnings] = useState<Record<number, string>>({});
  const [synthState, setSynthState] = useState<"pending" | "active" | "done">("pending");
  const [mergeError, setMergeError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [running]);

  const addFiles = (list: FileList | File[] | null) => {
    if (!list?.length) return;
    const incoming = Array.from(list);
    const { accepted, rejections } = validateProfilerFiles(incoming, picked);
    const stagedNames = new Set(picked.map((f) => f.name));
    const fresh = accepted.filter((f) => {
      if (stagedNames.has(f.name)) {
        rejections.push({ fileName: f.name, reason: "is already in the list" });
        return false;
      }
      stagedNames.add(f.name);
      return true;
    });
    if (fresh.length) { setPicked((prev) => [...prev, ...fresh]); setMergeError(""); }
    if (rejections.length) setFileIssues((prev) => [...prev, ...rejections]);
  };

  const markFile = (index: number | undefined, status: FileStatus, warning?: string) => {
    if (index == null) return;
    setFileStates((prev) => { const next = [...prev]; next[index] = status; return next; });
    if (warning) setFileWarnings((prev) => ({ ...prev, [index]: warning }));
  };

  async function merge() {
    if (!picked.length || running) return;
    setMergeError("");
    setRunning(true); setElapsed(0);
    setFileStates(picked.map(() => "pending"));
    setFileWarnings({});
    setSynthState("pending");
    const form = new FormData();
    picked.forEach((f) => form.append("files", f));
    try {
      const res = await fetch(`/api/profiler/profiles/${profileId}/merge-documents`, {
        method: "POST",
        headers: { Accept: "application/x-ndjson" },
        body: form,
      });
      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.includes("application/x-ndjson") && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let donePayload: any = null;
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
            else if (ev.type === "complete") { setSynthState("done"); donePayload = ev; }
            else if (ev.type === "error") throw new Error(ev.error || "Merge failed. Please try again.");
          }
        }
        if (donePayload) { onComplete(donePayload); return; }
        throw new Error("The connection was interrupted before the merge finished — please try again.");
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Merge failed. Please try again.");
      onComplete({ profile: data.profile, newSuggestedQuestions: data.newSuggestedQuestions, summary: data.summary });
      return;
    } catch (e: any) {
      setMergeError(e?.message ?? "Merge failed. Please try again.");
      setRunning(false);
    }
  }

  return (
    <div className="bg-white border border-dvivid-border rounded-card shadow-card p-4 sm:p-6">
      <div className="flex items-start justify-between mb-3">
        <div>
          <h3 className="text-base font-semibold text-dvivid-text-primary">Merge Follow-Up Documents</h3>
          <p className="text-xs text-dvivid-text-muted mt-0.5">
            New official documents override resume-only facts. Your saved questions, share link, student answers and SOP draft are never touched.
          </p>
        </div>
        <button onClick={onCancel} disabled={running} className="text-dvivid-text-muted hover:text-dvivid-text-primary text-lg leading-none" aria-label="Close">×</button>
      </div>

      <div
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}
        onClick={() => { if (!running) inputRef.current?.click(); }}
        className={`border-2 border-dashed rounded-card px-6 py-8 text-center cursor-pointer transition-colors ${dragging ? "border-dvivid-primary bg-dvivid-primary-light/40" : "border-dvivid-border hover:border-dvivid-primary/60"}`}
        role="button" aria-label="Drop documents here or click to browse"
      >
        <input ref={inputRef} type="file" multiple accept={ACCEPT} className="hidden"
          onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
        <p className="text-sm font-medium text-dvivid-text-primary">Drop transcripts, IELTS / TOEFL / PTE score report, experience letters here</p>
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
              <button type="button" onClick={() => setPicked((prev) => prev.filter((_, j) => j !== i))}
                className="text-dvivid-error hover:underline ml-3 shrink-0">Remove</button>
            </li>
          ))}
        </ul>
      )}

      {running && (
        <div className="mt-4 rounded-card border border-dvivid-primary/30 bg-dvivid-primary-light/20 p-4" role="status" aria-live="polite">
          <div className="flex items-center gap-2 text-sm font-medium text-dvivid-primary">
            <span className="inline-block h-4 w-4 border-2 border-dvivid-primary border-t-transparent rounded-full animate-spin" />
            Merging documents… <span className="tabular-nums text-dvivid-text-secondary">{fmtElapsed(elapsed)}</span>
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
              <span className="text-dvivid-text-secondary font-medium">Merging into profile &amp; brief</span>
              <span className={`ml-3 shrink-0 inline-flex px-2 py-0.5 rounded-full text-[11px] font-medium ${synthState === "done" ? "bg-dvivid-success-light text-dvivid-success" : synthState === "active" ? "bg-dvivid-primary-light text-dvivid-primary" : "bg-dvivid-surface-alt text-dvivid-text-muted"}`}>
                {synthState === "done" ? "Done" : synthState === "active" ? "Working…" : "Pending"}
              </span>
            </li>
          </ul>
        </div>
      )}

      {mergeError && (
        <div className="mt-3 flex items-center justify-between gap-3 rounded-input border border-dvivid-error/30 bg-dvivid-error-light/50 px-3 py-2" role="alert">
          <p className="text-sm text-dvivid-error">{mergeError}</p>
          <SecondaryButton onClick={merge}>Try again</SecondaryButton>
        </div>
      )}

      <div className="mt-4 flex items-center gap-3">
        <PrimaryButton onClick={merge} disabled={!picked.length || running}>
          {running ? "Merging…" : `Merge ${picked.length || ""} document${picked.length === 1 ? "" : "s"}`}
        </PrimaryButton>
        <SecondaryButton disabled={running} onClick={onCancel}>Cancel</SecondaryButton>
        {!picked.length && !running && (
          <span className="text-xs text-dvivid-text-muted">Add at least 1 document above to enable merging.</span>
        )}
      </div>
    </div>
  );
}
