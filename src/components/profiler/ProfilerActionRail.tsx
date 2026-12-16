"use client";

import { useEffect, useState } from "react";
import { FileText, Loader2, UploadCloud, User } from "lucide-react";
import { PrimaryButton, SecondaryButton } from "@/components/ui";
import {
  calibrationDisplayBasis, englishTestDisplay,
  CANONICAL_OVERRIDE_VALUE, OVERRIDE_OPTIONS, type ManualOverride,
} from "@/lib/profiler/ielts-calibration";
import type { AutopilotState, DeliveryData, InitialUploadData } from "@/lib/profiler/autopilot-state";
import { formatPhoneForDisplay } from "@/lib/settings/whatsapp-template";

export const TIER_LABEL: Record<string, string> = {
  BAND_5_5_6_0: "Modest–Competent (B1–B2)", BAND_6_5: "Competent (B2+)",
  BAND_7_0_7_5: "Strong Academic (C1)", BAND_8_0_PLUS: "Advanced–Expert (C1–C2)",
};
const TIER_SHORT: Record<string, string> = {
  BAND_5_5_6_0: "B1–B2", BAND_6_5: "B2+", BAND_7_0_7_5: "C1", BAND_8_0_PLUS: "C1–C2",
};

// ---------- shared send-controls types (same shape the page always built) ----------

export interface DeliveryConfig { whatsappConfigured: boolean; whatsappProvider: string | null; emailConfigured: boolean }
export interface SendControls {
  config: DeliveryConfig | null;
  delivery: DeliveryData | undefined;
  phone: string; setPhone: (v: string) => void;
  emailOn: boolean; setEmailOn: (v: boolean) => void;
  email: string; setEmail: (v: string) => void;
  sending: "initial" | "reminder" | null;
  error: string;
  onSend: (mode: "initial" | "reminder") => void;
  counselorPhone: string | null;
}

const isWaDone = (s?: string) => s === "sent" || s === "opened_whatsapp";
const fmtTime = (iso?: string | null) => iso ? new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";

function DeliveryChips({ delivery }: { delivery: DeliveryData | undefined }) {
  const wa = delivery?.whatsapp;
  const em = delivery?.email;
  const waAt = wa?.lastReminderAt && (!wa.sentAt || wa.lastReminderAt > wa.sentAt) ? wa.lastReminderAt : wa?.sentAt;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {isWaDone(wa?.status) && waAt && (
        <span className="inline-flex px-2 py-0.5 rounded-full bg-dvivid-success-light text-dvivid-success text-[11px] font-medium">
          {waAt === wa!.lastReminderAt ? "Reminder sent on WhatsApp" : "Sent on WhatsApp"} ✓ ({fmtTime(waAt)})
        </span>
      )}
      {wa?.status === "failed" && wa.error && (
        <span className="inline-flex px-2 py-0.5 rounded-full bg-dvivid-error-light/60 text-dvivid-error text-[11px]" title={wa.error}>WhatsApp not delivered</span>
      )}
      {em?.status === "sent" && <span className="inline-flex px-2 py-0.5 rounded-full bg-dvivid-success-light text-dvivid-success text-[11px] font-medium">Email sent ✓</span>}
      {em?.status === "failed" && em.error && (
        <span className="inline-flex px-2 py-0.5 rounded-full bg-dvivid-error-light/60 text-dvivid-error text-[11px]" title={em.error}>Email not delivered</span>
      )}
    </div>
  );
}

function CounselorPhoneHint({ phone }: { phone: string | null }) {
  return (
    <p className="mt-2 text-[11px] text-dvivid-text-muted">
      {phone
        ? <>Your WhatsApp: {formatPhoneForDisplay(phone)} · <a href="/settings" className="text-dvivid-primary hover:underline">Edit in Settings</a></>
        : <a href="/settings" className="text-dvivid-primary hover:underline">Set your WhatsApp number in Settings</a>}
    </p>
  );
}

function StudentPhoneInput({ send }: { send: SendControls }) {
  return (
    <label className="block text-[11px] text-dvivid-text-secondary">
      <span className="block mb-0.5">Student WhatsApp (To)</span>
      <input value={send.phone} onChange={e => send.setPhone(e.target.value)} inputMode="tel"
        placeholder="98765 43210 or +1 415 555 0100" aria-label="Student WhatsApp number"
        className="w-full px-2 py-1.5 border border-dvivid-border rounded text-sm bg-white focus:outline-none focus:shadow-focus" />
    </label>
  );
}

const secondaryRowBtn = "px-2.5 py-1.5 border border-dvivid-border rounded text-[11px] font-medium text-dvivid-text-secondary hover:border-dvivid-primary hover:text-dvivid-primary disabled:opacity-50";

const fmtElapsed = (sec: number) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;

/** Live analysis progress — bar + step label + ticking elapsed timer. */
function AnalysisProgressLine({ initialUpload }: { initialUpload: InitialUploadData | undefined }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1_000);
    return () => clearInterval(t);
  }, []);
  const prog = initialUpload?.progress;
  const startIso = initialUpload?.analysisStartedAt ?? initialUpload?.submittedAt;
  const secs = startIso ? Math.max(0, Math.floor((Date.now() - Date.parse(startIso)) / 1000)) : null;
  const pct = prog && prog.filesTotal ? Math.round((prog.filesDone / prog.filesTotal) * 100) : null;
  return (
    <div className="mt-3">
      {pct != null && (
        <div className="h-1.5 w-full rounded-full bg-dvivid-surface-alt overflow-hidden" role="progressbar"
          aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
          <div className={`h-full rounded-full bg-dvivid-primary ${pct < 100 ? "transition-all duration-700" : ""}`} style={{ width: `${pct}%` }} />
        </div>
      )}
      <p className="mt-1.5 text-[11px] text-dvivid-text-muted">
        {prog?.phase === "synthesizing"
          ? "Step 2 of 2 — writing the profile summary"
          : prog
            ? `Step 1 of 2 — reading documents (${prog.filesDone}/${prog.filesTotal})`
            : "Reading documents…"}
        {secs != null && <span className="tabular-nums"> · {fmtElapsed(secs)} elapsed</span>}
      </p>
    </div>
  );
}

// ---------- card 1: primary next action ----------

function NextActionCard(props: {
  state: AutopilotState; followUpCount: number; canShare: boolean; linkLive: boolean;
  linkCopied: boolean; waCopied: boolean; generating: boolean;
  questionCount: number; pendingDocCount: number;
  initialUpload: InitialUploadData | undefined; retrying: boolean; retryError: string; onRetry: () => void;
  onCopyLink: () => void; onCopyWhatsApp: () => void;
  onGenerate: () => void; onOpenSop: () => void; onOpenShare: () => void;
  send: SendControls; docsNote?: string | null;
}) {
  const { state, send } = props;
  const emailOn = !!send.config?.emailConfigured;
  const sentOnce = isWaDone(send.delivery?.whatsapp?.status) || send.delivery?.email?.status === "sent";
  const docsNote = props.docsNote
    ? <p className="mt-2 text-[11px] font-medium text-dvivid-primary" data-testid="student-docs-note">{props.docsNote}</p>
    : null;

  const ACCENT: Partial<Record<AutopilotState, string>> = {
    awaiting_initial_uploads: "bg-indigo-500",
    analyzing_uploads: "bg-indigo-400 animate-pulse",
    analysis_failed: "bg-dvivid-error",
    draft: "bg-amber-400",
    waiting_student: "bg-amber-400",
    awaiting_followup: "bg-orange-400",
    ready_for_sop: "bg-emerald-500",
    sop_ready: "bg-dvivid-primary",
    revoked: "bg-dvivid-border",
  };

  let title = "";
  let subtitle = "";
  let body: React.ReactNode = null;

  const linkRow = (copyEnabled: boolean) => (
    <div className="mt-3 flex flex-wrap gap-1.5">
      {sentOnce && props.linkLive && (
        <button type="button" onClick={() => send.onSend("reminder")} disabled={!!send.sending} className={secondaryRowBtn}>
          {send.sending === "reminder" ? "Opening…" : "Send Reminder"}
        </button>
      )}
      <button type="button" onClick={props.onCopyLink} disabled={!copyEnabled} className={secondaryRowBtn}>
        {props.linkCopied ? "Link Copied ✓" : "Copy Link"}
      </button>
      <button type="button" onClick={props.onCopyWhatsApp} disabled={!copyEnabled} className={secondaryRowBtn}>
        {props.waCopied ? "Message Copied ✓" : "Copy Message"}
      </button>
      <button type="button" onClick={props.onOpenShare} className={secondaryRowBtn}>Send Shareable Link</button>
    </div>
  );

  if (state === "awaiting_initial_uploads") {
    title = "Send Document Upload Link";
    subtitle = "The student uploads their documents on the link — the AI analyzes them automatically and prepares the questionnaire.";
    body = (<>
      <div className="mt-3" data-slot="send-controls"><StudentPhoneInput send={send} /></div>
      <PrimaryButton onClick={() => send.onSend("initial")} disabled={!!send.sending} className="mt-3 w-full">
        {send.sending === "initial" ? "Opening…" : "Send Upload Link on WhatsApp"}
      </PrimaryButton>
      {linkRow(props.linkLive)}
    </>);
  } else if (state === "analyzing_uploads") {
    const n = props.initialUpload?.fileCount ?? 0;
    const prog = props.initialUpload?.progress;
    const synthesizing = prog?.phase === "synthesizing";
    title = synthesizing ? "Writing the Profile Summary…" : `AI Analyzing ${n} Document${n === 1 ? "" : "s"}…`;
    subtitle = synthesizing
      ? "All documents read — the AI is merging them into the profile and preparing the questionnaire. This page updates automatically."
      : "Reading the documents and preparing the questionnaire — this page updates automatically when it finishes.";
    body = (<>
      <AnalysisProgressLine initialUpload={props.initialUpload} />
      <PrimaryButton disabled className="mt-3 w-full inline-flex items-center justify-center gap-2">
        <Loader2 className="h-4 w-4 animate-spin" />
        {synthesizing ? "Synthesizing Profile…" : "AI Analyzing Documents…"}
      </PrimaryButton>
    </>);
  } else if (state === "analysis_failed") {
    title = "Document Analysis Failed";
    subtitle = `${props.initialUpload?.error || "The AI couldn't finish reading the documents."} The files are safe — retry once, or upload them yourself.`;
    body = (<>
      {props.initialUpload?.error && (
        <p className="mt-2 rounded border border-dvivid-error/30 bg-dvivid-error-light/40 px-2.5 py-1.5 text-[11px] text-dvivid-error">{props.initialUpload.error}</p>
      )}
      <PrimaryButton onClick={props.onRetry} disabled={props.retrying} className="mt-3 w-full">
        {props.retrying ? "Retrying…" : "Retry Analysis"}
      </PrimaryButton>
      {props.retryError && <p className="mt-2 text-xs text-dvivid-error" role="alert">{props.retryError}</p>}
    </>);
  } else if (state === "draft" || state === "waiting_student") {
    title = "Send to Student";
    subtitle = props.initialUpload?.status === "analyzed"
      ? `Analysis complete — ${props.questionCount} question${props.questionCount === 1 ? "" : "s"}${props.pendingDocCount ? ` (and ${props.pendingDocCount} missing doc request${props.pendingDocCount === 1 ? "" : "s"})` : ""} ready.`
      : props.canShare
      ? "One click sends the questionnaire link — AI follows up automatically if any answer is too thin."
      : "Add at least one question in Questions & Answers first.";
    body = (<>
      <div className="mt-3 space-y-2" data-slot="send-controls">
        <StudentPhoneInput send={send} />
        {emailOn && (<>
          <label className="flex items-center gap-1.5 text-[11px] text-dvivid-text-secondary">
            <input type="checkbox" checked={send.emailOn} onChange={e => send.setEmailOn(e.target.checked)} />
            Also send Email
          </label>
          {send.emailOn && (
            <input value={send.email} onChange={e => send.setEmail(e.target.value)} type="email"
              placeholder="student@example.com" aria-label="Student email"
              className="w-full px-2 py-1.5 border border-dvivid-border rounded text-sm bg-white focus:outline-none focus:shadow-focus" />
          )}
        </>)}
      </div>
      <PrimaryButton onClick={() => send.onSend("initial")} disabled={!props.canShare || !!send.sending} className="mt-3 w-full">
        {send.sending === "initial" ? "Opening…" : send.emailOn && emailOn ? "Send on WhatsApp & Email" : "Send on WhatsApp"}
      </PrimaryButton>
      {linkRow(props.canShare)}
    </>);
  } else if (state === "awaiting_followup") {
    title = `Answering ${props.followUpCount} AI Follow-Up${props.followUpCount === 1 ? "" : "s"}`;
    subtitle = "Student finished Step 1 — AI asked quick follow-ups for stronger details. No action needed from you.";
    body = (<>
      <div className="mt-3" data-slot="send-controls"><StudentPhoneInput send={send} /></div>
      <PrimaryButton onClick={() => send.onSend("reminder")} disabled={!!send.sending} className="mt-3 w-full">
        {send.sending === "reminder" ? "Opening…" : "Send Follow-Up Reminder"}
      </PrimaryButton>
      {linkRow(true)}
    </>);
  } else if (state === "ready_for_sop") {
    title = "Ready for SOP — All Student Details Collected";
    subtitle = "Every answer and follow-up is saved. Generate the calibrated draft in one click.";
    body = (
      <PrimaryButton onClick={props.onGenerate} disabled={props.generating}
        className="mt-3 w-full !bg-emerald-600 hover:!bg-emerald-700">
        {props.generating ? "Generating…" : "Generate Calibrated SOP"}
      </PrimaryButton>
    );
  } else if (state === "sop_ready") {
    title = "SOP Ready";
    subtitle = "Review, edit or export the calibrated draft.";
    body = (
      <PrimaryButton onClick={props.onOpenSop} className="mt-3 w-full">Open Calibrated SOP</PrimaryButton>
    );
  } else {
    // revoked — no active step, keep link management accessible
    title = "Student link revoked";
    subtitle = "Generate a fresh link to share the questionnaire again.";
    body = <PrimaryButton onClick={props.onOpenShare} className="mt-3 w-full">Manage Link</PrimaryButton>;
  }

  return (
    <div className="overflow-hidden rounded-card border border-dvivid-border bg-white shadow-card" role="status" data-autopilot={state}>
      <div className={`h-1 ${ACCENT[state]}`} />
      <div className="p-4">
        <p className="text-sm font-semibold text-dvivid-text-primary">{title}</p>
        <p className="mt-0.5 text-xs text-dvivid-text-secondary leading-relaxed">{subtitle}</p>
        <div className="mt-2"><DeliveryChips delivery={send.delivery} /></div>
        {body}
        {send.error && <p className="mt-2 text-xs text-dvivid-error" role="alert">{send.error}</p>}
        {state !== "sop_ready" && state !== "revoked" && <CounselorPhoneHint phone={send.counselorPhone} />}
        {docsNote}
      </div>
    </div>
  );
}

// ---------- card 2: english calibration + score bars ----------

interface ScoreRow { label: string; value: number; max: number }

export function scoreRowsFor(sub: any): ScoreRow[] | null {
  if (!sub) return null;
  const parts: [string, any][] = [
    ["L", sub.listening], ["R", sub.reading], ["W", sub.writing], ["S", sub.speaking],
  ];
  const nums = parts.filter(([, v]) => typeof v === "number" && Number.isFinite(v));
  const overall = typeof sub.overall === "number" && Number.isFinite(sub.overall) ? sub.overall : null;
  if (!nums.length && overall == null) return null;

  const test = String(sub.test ?? "").toLowerCase();
  const toefl = test.includes("toefl");
  // New 1–6 TOEFL scale: trust overall when present; otherwise infer it from
  // the section scores themselves (a real max section ≤ 6 means the new scale).
  const topSection = nums.length ? Math.max(...nums.map(([, v]) => Number(v))) : null;
  const toeflNewScale = toefl && (overall != null
    ? overall <= 6
    : topSection != null && topSection > 0 && topSection <= 6);
  let sectionMax = 9;
  let overallMax = 9;
  if (toefl) { sectionMax = toeflNewScale ? 6 : 30; overallMax = toeflNewScale ? 6 : 120; }
  else if (test.includes("pte")) { sectionMax = 90; overallMax = 90; }
  else if (test.includes("duolingo") || test.includes("det")) { sectionMax = 160; overallMax = 160; }
  else if (!test.includes("ielts")) {
    // Unknown scale — pick a sane ceiling from the largest value shown.
    const top = Math.max(overall ?? 0, ...nums.map(([, v]) => Number(v)));
    const cap = top <= 9 ? 9 : top <= 30 ? 30 : top <= 90 ? 90 : top <= 160 ? 160 : 120;
    sectionMax = cap === 120 ? 30 : cap;
    overallMax = cap;
  }

  const rows: ScoreRow[] = nums.map(([label, v]) => ({ label, value: Number(v), max: sectionMax }));
  if (overall != null) rows.push({ label: "O", value: overall, max: overallMax });
  return rows;
}

function ScoreBar({ row }: { row: ScoreRow }) {
  const pct = Math.max(2, Math.min(100, (row.value / row.max) * 100));
  return (
    <div className="flex items-center gap-2">
      <span className="w-3 text-[10px] font-semibold text-dvivid-text-muted">{row.label}</span>
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-dvivid-surface-alt">
        <div className="h-full rounded-full bg-dvivid-primary" style={{ width: `${pct}%` }} />
      </div>
      <span className="w-12 text-right text-[11px] font-medium text-dvivid-text-secondary">{row.value}<span className="text-dvivid-text-muted">/{row.max}</span></span>
    </div>
  );
}

function EnglishCalibrationCard({ cal, onOverride }: { cal: any; onOverride: (v: ManualOverride) => void }) {
  const disp = englishTestDisplay(cal?.subScores);
  const noTest = !disp?.parts;
  const autoLabel = noTest
    ? "Auto (no test → B2+ default)"
    : `Auto (from ${cal?.sourceSummary ?? cal?.basis ?? "test"} → ${TIER_SHORT[cal?.tier] ?? ""})`;
  const selectValue = cal?.manualOverride && cal.manualOverride !== "Auto"
    ? (CANONICAL_OVERRIDE_VALUE[cal.manualOverride] ?? "Auto")
    : "Auto";
  const rows = scoreRowsFor(cal?.subScores);
  return (
    <div className="rounded-card border border-dvivid-border bg-white p-4 shadow-card">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-semibold uppercase tracking-wide text-dvivid-text-muted">English Calibration</p>
        {cal?.gapNote && <span className="text-[11px] text-dvivid-warning" title={cal.gapNote}>⚠ writing gap</span>}
      </div>
      <div className="mt-2 flex items-center gap-2">
        <span className="inline-flex items-center px-3 py-1.5 rounded-full bg-dvivid-primary-light text-dvivid-primary text-sm font-semibold"
          title={calibrationDisplayBasis(cal)}>
          {cal?.tier ? `${TIER_SHORT[cal.tier] ?? ""} — ${TIER_LABEL[cal.tier] ?? ""}` : "—"}
        </span>
      </div>
      {rows ? (
        <div className="mt-3 space-y-1.5">
          <p className="text-[11px] text-dvivid-text-muted">{sub_test(cal)}</p>
          {rows.map(r => <ScoreBar key={r.label} row={r} />)}
        </div>
      ) : (
        <p className="mt-2 text-[11px] text-dvivid-text-secondary">
          {noTest ? "No test score extracted — the calibrated default (B2+) applies until a score document is uploaded."
            : `${disp.label}: ${disp.parts}`}
        </p>
      )}
      <select value={selectValue} onChange={e => onOverride(e.target.value as ManualOverride)}
        className="mt-3 w-full px-2 py-1.5 border border-dvivid-border rounded text-[11px] text-dvivid-text-secondary focus:outline-none"
        title="Override the detected English level" aria-label="English level override">
        <option value="Auto">{autoLabel}</option>
        {OVERRIDE_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </div>
  );
}
const sub_test = (cal: any) => String(cal?.subScores?.test ?? "");

// ---------- card 3: documents summary ----------

function DocumentsCard({ fileResults, requestedDocs, onViewFiles, onUploadDocs }: {
  fileResults: any[];
  requestedDocs: any[];
  onViewFiles: () => void;
  onUploadDocs: () => void;
}) {
  const byStudent = fileResults.filter(f => f?.uploadedBy === "student").length;
  const pending = requestedDocs.filter(d => d.status === "pending").length;
  const uploaded = requestedDocs.filter(d => d.status === "uploaded").length;
  const processing = requestedDocs.filter(d => d.status === "processing").length;
  const unavailable = requestedDocs.filter(d => d.status === "unavailable").length;
  return (
    <div className="rounded-card border border-dvivid-border bg-white p-4 shadow-card">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-semibold uppercase tracking-wide text-dvivid-text-muted">Documents</p>
        <span className="inline-flex items-center gap-1 text-xs font-semibold text-dvivid-text-primary">
          <FileText className="h-3.5 w-3.5 text-dvivid-primary" />{fileResults.length} file{fileResults.length === 1 ? "" : "s"}
        </span>
      </div>
      {fileResults.length > 0 && (
        <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-dvivid-text-secondary">
          <span className="inline-flex items-center gap-1"><User className="h-3 w-3" />{byStudent} by student</span>
          <span aria-hidden>·</span>
          <span>{fileResults.length - byStudent} by counselor</span>
        </p>
      )}
      {requestedDocs.length > 0 && (
        <p className="mt-1 text-[11px] text-dvivid-text-secondary">
          Requested: {uploaded} uploaded{processing ? ` · ${processing} checking` : ""}{pending ? ` · ${pending} pending` : ""}{unavailable ? ` · ${unavailable} unavailable` : ""}
        </p>
      )}
      <div className="mt-3 flex gap-1.5">
        <SecondaryButton onClick={onViewFiles} disabled={!fileResults.length} className="!px-2.5 !py-1.5 !text-[11px]">View files</SecondaryButton>
        <SecondaryButton onClick={onUploadDocs} className="!px-2.5 !py-1.5 !text-[11px] inline-flex items-center gap-1">
          <UploadCloud className="h-3 w-3" /> Upload
        </SecondaryButton>
      </div>
    </div>
  );
}

// ---------- the rail ----------

export default function ProfilerActionRail(props: {
  state: AutopilotState; followUpCount: number; canShare: boolean; linkLive: boolean;
  linkCopied: boolean; waCopied: boolean; generating: boolean;
  questionCount: number; pendingDocCount: number;
  initialUpload: InitialUploadData | undefined; retrying: boolean; retryError: string; onRetry: () => void;
  onCopyLink: () => void; onCopyWhatsApp: () => void;
  onGenerate: () => void; onOpenSop: () => void; onOpenShare: () => void;
  send: SendControls; docsNote?: string | null;
  cal: any; onOverride: (v: ManualOverride) => void;
  fileResults: any[]; requestedDocs: any[];
  onViewFiles: () => void; onUploadDocs: () => void;
}) {
  return (
    <div className="space-y-4 lg:sticky lg:top-6 lg:self-start">
      <NextActionCard {...props} />
      <EnglishCalibrationCard cal={props.cal} onOverride={props.onOverride} />
      <DocumentsCard fileResults={props.fileResults} requestedDocs={props.requestedDocs}
        onViewFiles={props.onViewFiles} onUploadDocs={props.onUploadDocs} />
    </div>
  );
}
