"use client";

// ============================================================
// /profiler/[id] — Profile Review & Question Builder
// Tab 1: Editable Profile · Tab 2: AI Profile Brief ·
// Tab 3: Student Questions & Answers · Tab 4: Calibrated SOP
// ============================================================

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import {
  PageContainer, PrimaryButton, SecondaryButton, DangerButton, LoadingRows, ErrorState,
} from "@/components/ui";
import { calibrationDisplayBasis, englishTestDisplay, CANONICAL_OVERRIDE_VALUE, OVERRIDE_OPTIONS, type ManualOverride } from "@/lib/profiler/ielts-calibration";
import MergeDocumentsPanel from "@/components/profiler/MergeDocumentsPanel";
import { useVisibilityPolling } from "@/lib/profiler/use-visibility-polling";
import { UniversityCombobox } from "@/components/profiler/UniversityCombobox";
import { autopilotStateFor, readAutopilot, GAP_STATUS_LABEL, type AutopilotState, type DeliveryData, type InitialUploadData } from "@/lib/profiler/autopilot-state";
import {
  DEFAULT_WHATSAPP_REMINDER_TEMPLATE, DEFAULT_WHATSAPP_TEMPLATE,
  DEFAULT_WHATSAPP_UPLOAD_REMINDER_TEMPLATE, DEFAULT_WHATSAPP_UPLOAD_TEMPLATE,
  formatPhoneForDisplay, renderWhatsAppTemplate,
} from "@/lib/settings/whatsapp-template";

const TIER_LABEL: Record<string, string> = {
  BAND_5_5_6_0: "Modest–Competent (B1–B2)", BAND_6_5: "Competent (B2+)",
  BAND_7_0_7_5: "Strong Academic (C1)", BAND_8_0_PLUS: "Advanced–Expert (C1–C2)",
};
type Tab = "profile" | "brief" | "questions" | "sop";

const INTAKE_STATUS_LABEL: Record<string, string> = {
  DRAFT: "Draft", AWAITING_STUDENT: "Waiting for Student",
  SUBMITTED: "Submitted", SOP_READY: "SOP Ready", REVOKED: "Revoked",
};
const INTAKE_STATUS_TONE: Record<string, string> = {
  DRAFT: "bg-dvivid-surface-alt text-dvivid-text-secondary",
  AWAITING_STUDENT: "bg-dvivid-warning-light text-dvivid-warning",
  SUBMITTED: "bg-dvivid-primary-light text-dvivid-primary",
  SOP_READY: "bg-dvivid-success-light text-dvivid-success",
  REVOKED: "bg-dvivid-error-light/60 text-dvivid-error",
};

const WORD_LIMITS = [600, 800, 900, 1000, 1200];
const HUMANIZER_HANDOFF_KEY = "profiler_sop_draft";

function fmtElapsed(totalSec: number): string {
  return `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, "0")}`;
}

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

// ---------- autopilot action banner ----------

interface DeliveryConfig { whatsappConfigured: boolean; whatsappProvider: string | null; emailConfigured: boolean }
interface SendControls {
  config: DeliveryConfig | null;
  delivery: DeliveryData | undefined;
  phone: string; setPhone: (v: string) => void;
  emailOn: boolean; setEmailOn: (v: boolean) => void;
  email: string; setEmail: (v: string) => void;
  sending: "initial" | "reminder" | null;
  error: string;
  onSend: (mode: "initial" | "reminder") => void;
  /** Counselor's own number from /settings (null = not set yet). */
  counselorPhone: string | null;
}

const isWaDone = (s?: string) => s === "sent" || s === "opened_whatsapp";

function StudentPhoneInput({ send, tone }: { send: SendControls; tone: "amber" | "orange" | "indigo" }) {
  const textCls = tone === "amber" ? "text-amber-900" : tone === "orange" ? "text-orange-900" : "text-indigo-900";
  const borderCls = tone === "amber" ? "border-amber-300" : tone === "orange" ? "border-orange-300" : "border-indigo-300";
  return (
    <label className={`text-[11px] ${textCls}`}>
      <span className="block mb-0.5">Student WhatsApp (To)</span>
      <input value={send.phone} onChange={e => send.setPhone(e.target.value)} inputMode="tel"
        placeholder="98765 43210 or +1 415 555 0100" aria-label="Student WhatsApp number"
        className={`w-52 px-2 py-1.5 border ${borderCls} rounded text-sm bg-white focus:outline-none focus:shadow-focus`} />
    </label>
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

function AutopilotBanner({ state, followUpCount, canShare, linkLive, linkCopied, waCopied, generating,
  questionCount, pendingDocCount, initialUpload, retrying, onRetry,
  onCopyLink, onCopyWhatsApp, onGenerate, onOpenSop, send, docsNote }: {
  state: AutopilotState; followUpCount: number; canShare: boolean; linkLive: boolean;
  linkCopied: boolean; waCopied: boolean; generating: boolean;
  questionCount: number; pendingDocCount: number;
  initialUpload: InitialUploadData | undefined; retrying: boolean; onRetry: () => void;
  onCopyLink: () => void; onCopyWhatsApp: () => void;
  onGenerate: () => void; onOpenSop: () => void; send: SendControls; docsNote?: string | null;
}) {
  if (state === "revoked") return null;
  const docsLine = docsNote
    ? <p className="w-full mt-2 inline-flex text-[11px] font-medium text-dvivid-primary" data-testid="student-docs-note">{docsNote}</p>
    : null;
  const shell = "mb-4 rounded-card border-2 px-4 py-3.5";
  const emailOn = !!send.config?.emailConfigured;
  const sentOnce = isWaDone(send.delivery?.whatsapp?.status) || send.delivery?.email?.status === "sent";
  if (state === "awaiting_initial_uploads") {
    const label = send.sending === "initial" ? "Opening…" : "Send Upload Link on WhatsApp";
    return (
      <div className={`${shell} border-indigo-300 bg-indigo-50`} role="status" data-autopilot="awaiting_initial_uploads">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="text-sm font-semibold text-indigo-900">Step 1: Send Document Upload Link</p>
            <p className="text-xs text-indigo-800 mt-0.5">
              The student uploads their documents on the link — the AI analyzes them automatically and prepares the questionnaire.
            </p>
          </div>
          <DeliveryChips delivery={send.delivery} />
        </div>
        <div className="mt-3 flex flex-wrap items-end gap-2" data-slot="send-controls">
          <StudentPhoneInput send={send} tone="indigo" />
          <PrimaryButton onClick={() => send.onSend("initial")} disabled={!!send.sending}>{label}</PrimaryButton>
          {sentOnce && linkLive && (
            <SecondaryButton onClick={() => send.onSend("reminder")} disabled={!!send.sending}>
              {send.sending === "reminder" ? "Opening…" : "Send Reminder"}
            </SecondaryButton>
          )}
          <SecondaryButton onClick={onCopyLink} disabled={!linkLive}>{linkCopied ? "Link Copied ✓" : "Copy Link"}</SecondaryButton>
          <SecondaryButton onClick={onCopyWhatsApp} disabled={!linkLive}>{waCopied ? "Message Copied ✓" : "Copy Message"}</SecondaryButton>
        </div>
        {send.error && <p className="mt-2 text-xs text-dvivid-error" role="alert">{send.error}</p>}
        <CounselorPhoneHint phone={send.counselorPhone} />
        {docsLine}
      </div>
    );
  }
  if (state === "analyzing_uploads") {
    const n = initialUpload?.fileCount ?? 0;
    return (
      <div className={`${shell} border-indigo-300 bg-indigo-50 animate-pulse`} role="status" data-autopilot="analyzing_uploads">
        <div className="flex items-center gap-3">
          <span className="inline-block h-4 w-4 shrink-0 border-2 border-indigo-500 border-t-transparent rounded-full animate-spin" />
          <div>
            <p className="text-sm font-semibold text-indigo-900">
              Student Uploaded {n} Doc{n === 1 ? "" : "s"} · AI Analyzing…
            </p>
            <p className="text-xs text-indigo-800 mt-0.5">
              Reading the documents and preparing the questionnaire — this page updates automatically when it finishes.
            </p>
          </div>
        </div>
      </div>
    );
  }
  if (state === "analysis_failed") {
    return (
      <div className={`${shell} border-dvivid-error/50 bg-dvivid-error-light/40`} role="status" data-autopilot="analysis_failed">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-dvivid-error">Document Analysis Failed</p>
            <p className="text-xs text-dvivid-text-secondary mt-0.5">
              {initialUpload?.error || "The AI couldn't finish reading the student's documents."} The student's files are safe — retry once, or upload them yourself from the Profiler desk.
            </p>
          </div>
          <PrimaryButton onClick={onRetry} disabled={retrying}>{retrying ? "Retrying…" : "Retry Analysis"}</PrimaryButton>
        </div>
        {docsLine}
      </div>
    );
  }
  if (state === "draft" || state === "waiting_student") {
    const label = send.sending === "initial" ? "Opening…" : send.emailOn && emailOn ? "Send on WhatsApp & Email" : "Send on WhatsApp";
    return (
      <div className={`${shell} border-amber-300 bg-amber-50`} role="status" data-autopilot="waiting_student">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="text-sm font-semibold text-amber-900">Step 1: Send to Student</p>
            <p className="text-xs text-amber-800 mt-0.5">
              {initialUpload?.status === "analyzed"
                ? `Analysis complete — ${questionCount} question${questionCount === 1 ? "" : "s"}${pendingDocCount ? ` (and ${pendingDocCount} missing doc request${pendingDocCount === 1 ? "" : "s"})` : ""} ready.`
                : canShare
                ? "One click sends the questionnaire link — AI follows up automatically if any answer is too thin."
                : "Add at least one question in Questions & Answers first."}
            </p>
          </div>
          <DeliveryChips delivery={send.delivery} />
        </div>
        <div className="mt-3 flex flex-wrap items-end gap-2" data-slot="send-controls">
          <StudentPhoneInput send={send} tone="amber" />
          {emailOn && (
            <label className="flex items-center gap-1.5 text-[11px] text-amber-900 pb-2">
              <input type="checkbox" checked={send.emailOn} onChange={e => send.setEmailOn(e.target.checked)} />
              Also send Email
            </label>
          )}
          {emailOn && send.emailOn && (
            <label className="text-[11px] text-amber-900">
              <span className="block mb-0.5">Student Email</span>
              <input value={send.email} onChange={e => send.setEmail(e.target.value)} type="email"
                placeholder="student@example.com"
                className="w-56 px-2 py-1.5 border border-amber-300 rounded text-sm bg-white focus:outline-none focus:shadow-focus" />
            </label>
          )}
          <PrimaryButton onClick={() => send.onSend("initial")} disabled={!canShare || !!send.sending}>{label}</PrimaryButton>
          {sentOnce && linkLive && (
            <SecondaryButton onClick={() => send.onSend("reminder")} disabled={!!send.sending}>
              {send.sending === "reminder" ? "Opening…" : "Send Reminder"}
            </SecondaryButton>
          )}
          <SecondaryButton onClick={onCopyLink} disabled={!canShare}>{linkCopied ? "Link Copied ✓" : "Copy Link"}</SecondaryButton>
          <SecondaryButton onClick={onCopyWhatsApp} disabled={!canShare}>{waCopied ? "Message Copied ✓" : "Copy Message"}</SecondaryButton>
        </div>
        {send.error && <p className="mt-2 text-xs text-dvivid-error" role="alert">{send.error}</p>}
        <CounselorPhoneHint phone={send.counselorPhone} />
        {docsLine}
      </div>
    );
  }
  if (state === "awaiting_followup") {
    return (
      <div className={`${shell} border-orange-300 bg-orange-50`} role="status" data-autopilot="awaiting_followup">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-orange-900">Student Finished Step 1 · Answering AI Follow-Ups</p>
            <p className="text-xs text-orange-800 mt-0.5">
              AI asked {followUpCount} quick follow-up question{followUpCount === 1 ? "" : "s"} for stronger details. No action needed from you.
            </p>
          </div>
          <DeliveryChips delivery={send.delivery} />
        </div>
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <StudentPhoneInput send={send} tone="orange" />
          <PrimaryButton onClick={() => send.onSend("reminder")} disabled={!!send.sending}>
            {send.sending === "reminder" ? "Opening…" : "Send Follow-Up Reminder"}
          </PrimaryButton>
          <SecondaryButton onClick={onCopyLink}>{linkCopied ? "Link Copied ✓" : "Copy Link"}</SecondaryButton>
          <SecondaryButton onClick={onCopyWhatsApp}>{waCopied ? "Message Copied ✓" : "Copy Message"}</SecondaryButton>
        </div>
        {send.error && <p className="mt-2 text-xs text-dvivid-error" role="alert">{send.error}</p>}
        <CounselorPhoneHint phone={send.counselorPhone} />
        {docsLine}
      </div>
    );
  }
  if (state === "ready_for_sop") {
    return (
      <div className={`${shell} border-dvivid-success/60 bg-dvivid-success-light/50 flex flex-wrap items-center justify-between gap-3`} role="status" data-autopilot="ready_for_sop">
        <div>
          <p className="text-sm font-semibold text-dvivid-success">Ready for SOP — All Student Details Collected</p>
          <p className="text-xs text-dvivid-text-secondary mt-0.5">Every answer and follow-up is saved. Generate the calibrated draft in one click.</p>
        </div>
        <PrimaryButton onClick={onGenerate} disabled={generating}>{generating ? "Generating…" : "Generate Calibrated SOP"}</PrimaryButton>
        {docsLine}
      </div>
    );
  }
  return (
    <div className={`${shell} border-dvivid-primary/40 bg-dvivid-primary-light/30 flex flex-wrap items-center justify-between gap-3`} role="status" data-autopilot="sop_ready">
      <p className="text-sm font-semibold text-dvivid-primary">SOP Ready — review, edit or export the draft</p>
      <SecondaryButton onClick={onOpenSop}>Open Calibrated SOP</SecondaryButton>
      {docsLine}
    </div>
  );
}

// ---------- calibration pill ----------

function CalibrationPill({ cal, onOverride }: { cal: any; onOverride: (v: ManualOverride) => void }) {
  const disp = englishTestDisplay(cal?.subScores);
  const noTest = !disp?.parts;
  const autoLabel = noTest
    ? "Auto (no test → B2+ default)"
    : `Auto (from ${cal?.sourceSummary ?? cal?.basis ?? "test"} → ${({ BAND_5_5_6_0: "B1–B2", BAND_6_5: "B2+", BAND_7_0_7_5: "C1", BAND_8_0_PLUS: "C1–C2" } as Record<string, string>)[cal?.tier] ?? ""})`;
  const selectValue = cal?.manualOverride && cal.manualOverride !== "Auto"
    ? (CANONICAL_OVERRIDE_VALUE[cal.manualOverride] ?? "Auto")
    : "Auto";
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-dvivid-primary-light text-dvivid-primary text-xs font-medium"
        title={calibrationDisplayBasis(cal)}>
        English Level: {TIER_LABEL[cal?.tier] ?? "—"}
        {noTest && cal?.manualOverride === "Auto" && <span className="text-dvivid-text-muted">(default)</span>}
      </span>
      {disp?.parts && <span className="text-[11px] text-dvivid-text-secondary">{disp.label}: {disp.parts}</span>}
      {cal?.gapNote && <span className="text-[11px] text-dvivid-warning" title={cal.gapNote}>⚠ writing gap</span>}
      <select value={selectValue} onChange={e => onOverride(e.target.value as ManualOverride)}
        className="px-2 py-1 border border-dvivid-border rounded text-[11px] text-dvivid-text-secondary focus:outline-none"
        title="Override the detected English level">
        <option value="Auto">{autoLabel}</option>
        {OVERRIDE_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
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

  // ---- Phase 2: shareable link ----
  const [shareOpen, setShareOpen] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const [deliveryConfig, setDeliveryConfig] = useState<DeliveryConfig | null>(null);
  const [sendPhone, setSendPhone] = useState("");
  const [sendEmailOn, setSendEmailOn] = useState(false);
  const [sendEmailAddr, setSendEmailAddr] = useState("");
  const [sending, setSending] = useState<"initial" | "reminder" | null>(null);
  const [sendError, setSendError] = useState("");
  const [counselorWa, setCounselorWa] = useState<{ phone: string | null; template: string }>({ phone: null, template: DEFAULT_WHATSAPP_TEMPLATE });
  useEffect(() => {
    fetch("/api/settings/whatsapp").then(r => (r.ok ? r.json() : null)).then(d => {
      if (d) setCounselorWa({ phone: d.whatsappPhone ?? null, template: d.whatsappTemplate || DEFAULT_WHATSAPP_TEMPLATE });
    }).catch(() => { /* settings are optional */ });
  }, []);
  const [shareError, setShareError] = useState("");

  // ---- Phase 2: calibrated SOP ----
  const [sopDraft, setSopDraft] = useState<string | null>(null);
  const [sopDirty, setSopDirty] = useState(false);
  const [sopSaving, setSopSaving] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [genElapsed, setGenElapsed] = useState(0);
  const [genError, setGenError] = useState("");
  const [wordLimit, setWordLimit] = useState(900);
  const [customInstructions, setCustomInstructions] = useState("");
  const [includeAnswers, setIncludeAnswers] = useState(true);
  const [sopCopied, setSopCopied] = useState(false);
  const genTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  // ---- University guidelines preview (Tab 4) ----
  const [guideline, setGuideline] = useState<any>(null);
  const [guidelineBusy, setGuidelineBusy] = useState(false);
  const [guidelineExpanded, setGuidelineExpanded] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [rulesBusy, setRulesBusy] = useState(false);
  const [rulesError, setRulesError] = useState("");
  const [rulesForm, setRulesForm] = useState({
    wordLimitMin: "", wordLimitMax: "", pageLimit: "",
    requiredTopics: "", formattingRules: "", explicitDonts: "", summary: "", links: "",
  });

  // ---- Merge follow-up documents + live student submission ----
  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergeBanner, setMergeBanner] = useState("");
  const [newSuggestions, setNewSuggestions] = useState<any[]>([]);
  const [submittedBanner, setSubmittedBanner] = useState<"clean" | "dirty" | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const pendingFresh = useRef<any>(null);
  const stateRef = useRef({ rec: null as any, dirty: false, sopDirty: false });
  stateRef.current = { rec, dirty, sopDirty };

  const load = useCallback(async () => {
    setLoading(true); setLoadError("");
    try {
      const res = await fetch(`/api/profiler/profiles/${id}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to load profile.");
      setRec(data.profile); setDirty(false);
      if (data.deliveryConfig) setDeliveryConfig(data.deliveryConfig);
      setSendPhone(p => p || data.profile?.profile?.autopilot?.delivery?.whatsapp?.to || data.profile?.profile?.phone || "");
      setSendEmailAddr(e => e || data.profile?.profile?.autopilot?.delivery?.email?.to || data.profile?.profile?.email || "");
    } catch (e: any) { setLoadError(e?.message ?? "Failed to load profile."); }
    finally { setLoading(false); }
  }, [id]);
  useEffect(() => { load(); }, [load]);

  // Silent poll while the student still has an open link — catches the
  // SUBMITTED flip without the counselor refreshing. Never clobbers
  // unsaved edits: a dirty workspace gets a non-destructive banner.
  useVisibilityPolling(async (signal) => {
    const res = await fetch(`/api/profiler/profiles/${id}`, { signal });
    if (!res.ok) return;
    const data = await res.json().catch(() => ({}));
    const fresh = data.profile;
    if (!fresh) return;
    const cur = stateRef.current;
    const curAp = cur.rec ? autopilotStateFor(cur.rec) : null;
    const freshAp = autopilotStateFor(fresh);
    if (curAp === "analyzing_uploads" && freshAp !== "analyzing_uploads") {
      // Background initial-upload analysis finished — the whole profile changed.
      if (!cur.dirty && !cur.sopDirty) {
        setRec(fresh); setSopDraft(null);
      } else {
        setRec((r: any) => r ? { ...r, status: fresh.status, intakeToken: fresh.intakeToken, intakeExpiresAt: fresh.intakeExpiresAt, profile: { ...(r.profile ?? {}), autopilot: fresh.profile?.autopilot } } : r);
      }
      return;
    }
    if (cur.rec?.status === "AWAITING_STUDENT" && fresh.status === "SUBMITTED") {
      if (!cur.dirty && !cur.sopDirty) {
        pendingFresh.current = null;
        setRec(fresh); setSopDraft(null);
        setSubmittedBanner("clean");
      } else {
        pendingFresh.current = fresh;
        setSubmittedBanner("dirty");
      }
    } else if ((fresh.profile?.fileResults?.length ?? 0) > (cur.rec?.profile?.fileResults?.length ?? 0)) {
      // A student upload was merged in the background — the profile and brief changed.
      if (!cur.dirty && !cur.sopDirty) {
        setRec(fresh);
        setMergeBanner("Student uploaded a document — the profile and brief were updated automatically.");
      } else {
        setRec((r: any) => r ? { ...r, status: fresh.status, answers: fresh.answers, profile: { ...(r.profile ?? {}), autopilot: fresh.profile?.autopilot } } : r);
        setMergeBanner("Student uploaded a document and the profile was updated — reload the page after saving to see the merged details.");
      }
    } else if (fresh.status === "AWAITING_STUDENT"
      && JSON.stringify(fresh.profile?.autopilot ?? null) !== JSON.stringify(cur.rec?.profile?.autopilot ?? null)) {
      // Student finished Round 1 and AI asked follow-ups — sync only the
      // server-owned autopilot + answers, never the counselor's edits.
      setRec((r: any) => r ? { ...r, answers: fresh.answers, profile: { ...(r.profile ?? {}), autopilot: fresh.profile?.autopilot } } : r);
    }
  }, {
    enabled: rec?.status === "AWAITING_STUDENT"
      || (rec?.profile?.autopilot?.requestedDocuments ?? []).some((d: any) => d?.status === "processing"),
  });

  // Apply ONLY the intake fields from a detected submission — local
  // unsaved edits to profile/questions stay untouched.
  const loadAnswers = () => {
    const fresh = pendingFresh.current;
    if (!fresh) return;
    setRec((r: any) => r ? {
      ...r,
      status: fresh.status,
      answers: fresh.answers,
      submittedAt: fresh.submittedAt,
      intakeToken: fresh.intakeToken,
      intakeExpiresAt: fresh.intakeExpiresAt,
      profile: { ...(r.profile ?? {}), autopilot: fresh.profile?.autopilot },
    } : r);
    pendingFresh.current = null;
    setSubmittedBanner(null);
  };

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
          targetUniversity: rec.targetUniversity,
          targetUniversityDomain: rec.profile?.targetUniversityDomain ?? null,
          targetProgram: rec.targetProgram,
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

  // ---------- Phase 2 handlers ----------

  const answersByQid = useMemo(() => {
    const m = new Map<string, string>();
    (Array.isArray(rec?.answers) ? rec.answers : []).forEach((a: any) => {
      if (a?.questionId && typeof a?.answer === "string") m.set(a.questionId, a.answer);
    });
    return m;
  }, [rec]);

  const intakeLive = rec?.status === "AWAITING_STUDENT" && rec?.intakeToken
    && rec?.intakeExpiresAt && new Date(rec.intakeExpiresAt).getTime() > Date.now();

  async function callIntake(method: "POST" | "PATCH", body?: any) {
    setShareBusy(true); setShareError("");
    try {
      const res = await fetch(`/api/profiler/profiles/${id}/intake`, {
        method, headers: { "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Request failed.");
      // Refresh the record so status/token/expiry stay in sync everywhere.
      await load();
      return data;
    } catch (e: any) {
      setShareError(e?.message ?? "Request failed.");
      return null;
    } finally { setShareBusy(false); }
  }

  const openShare = () => { setShareOpen(true); setShareError(""); };
  const generateLink = (regenerate = false) => callIntake("POST", regenerate ? { regenerate: true } : undefined);
  const lifecycle = (action: "REOPEN" | "REVOKE" | "REGENERATE") => callIntake("PATCH", { action });

  const shareUrl = rec?.intakeToken ? `${window.location.origin}/intake/${rec.intakeToken}` : null;
  const buildWaMessage = (url: string, reminder = false) => {
    // Link 1 asks for document uploads; Link 2 asks the questionnaire questions.
    const uploadStage = !!rec && autopilotStateFor(rec) === "awaiting_initial_uploads";
    const template = uploadStage
      ? (reminder ? DEFAULT_WHATSAPP_UPLOAD_REMINDER_TEMPLATE : DEFAULT_WHATSAPP_UPLOAD_TEMPLATE)
      : (reminder ? DEFAULT_WHATSAPP_REMINDER_TEMPLATE : counselorWa.template);
    return renderWhatsAppTemplate(template,
      { student_name: rec?.candidateName?.trim().split(/\s+/)[0] ?? "", link: url, counselor_phone: counselorWa.phone });
  };
  const whatsappMessage = shareUrl ? buildWaMessage(shareUrl) : null;
  const whatsappUrl = whatsappMessage ? `https://wa.me/?text=${encodeURIComponent(whatsappMessage)}` : null;
  const [waCopied, setWaCopied] = useState(false);
  // Pull only server-owned fields (link, status, autopilot, contact) — unsaved counselor edits stay intact.
  async function syncServerOwned() {
    const res = await fetch(`/api/profiler/profiles/${id}`);
    const data = await res.json().catch(() => ({}));
    const fresh = data.profile;
    if (!res.ok || !fresh) return;
    setRec((r: any) => r ? {
      ...r, status: fresh.status, intakeToken: fresh.intakeToken, intakeExpiresAt: fresh.intakeExpiresAt,
      profile: { ...(r.profile ?? {}), autopilot: fresh.profile?.autopilot, phone: fresh.profile?.phone ?? r.profile?.phone, email: fresh.profile?.email ?? r.profile?.email },
    } : r);
  }

  async function sendToStudent(mode: "initial" | "reminder") {
    setSendError("");
    if (!sendPhone.trim()) { setSendError("Add the student's WhatsApp number first."); return; }
    const apiMode = !!deliveryConfig?.whatsappConfigured;
    // wa.me mode: open the tab inside the click so popup blockers allow it,
    // then point it at the chat once the server returns the URL.
    const tab = apiMode ? null : window.open("about:blank", "_blank");
    setSending(mode);
    try {
      const emailWanted = mode === "initial" && !!deliveryConfig?.emailConfigured && sendEmailOn;
      const res = await fetch(`/api/profiler/profiles/${id}/send-intake`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode, sendWhatsApp: true, phone: sendPhone,
          ...(apiMode ? {} : { deliveryMode: "whatsapp_web" }),
          sendEmail: emailWanted,
          ...(emailWanted ? { email: sendEmailAddr } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.error) setSendError(data.error);
      if (data.whatsappUrl) {
        if (tab) { tab.opener = null; tab.location.href = data.whatsappUrl; }
        else window.open(data.whatsappUrl, "_blank", "noopener,noreferrer");
      } else tab?.close();
      if (res.ok || res.status === 502) await syncServerOwned();
    } catch {
      tab?.close();
      setSendError("Could not send — check your connection and try again.");
    } finally { setSending(null); }
  }

  const ensureShareUrl = async (): Promise<string | null> => {
    if (intakeLive && shareUrl) return shareUrl;
    const data = await generateLink(rec?.status === "AWAITING_STUDENT");
    return data?.shareUrl ?? null;
  };
  const copyLinkEnsured = async () => {
    const url = await ensureShareUrl();
    if (!url) return;
    try { await navigator.clipboard.writeText(url); setLinkCopied(true); setTimeout(() => setLinkCopied(false), 2000); } catch { /* clipboard denied */ }
  };
  const copyWhatsAppEnsured = async () => {
    const url = await ensureShareUrl();
    if (!url) return;
    const reminder = !!rec && autopilotStateFor(rec) === "awaiting_followup";
    try { await navigator.clipboard.writeText(buildWaMessage(url, reminder)); setWaCopied(true); setTimeout(() => setWaCopied(false), 2000); } catch { /* clipboard denied */ }
  };

  const autopilot = readAutopilot(rec ?? {});
  const autopilotState = rec ? autopilotStateFor(rec) : "draft";
  const followUps = autopilot.followUpQuestions ?? [];
  const followUpIds = new Set(followUps.map(q => q.id));
  const gapStatusByTitle = new Map((autopilot.gapStatuses ?? []).map(g => [g.title.trim().toLowerCase(), g]));
  const requestedDocs = autopilot.requestedDocuments ?? [];
  const docsNote = (() => {
    const up = requestedDocs.filter(d => d.status === "uploaded").length;
    const proc = requestedDocs.filter(d => d.status === "processing").length;
    const na = requestedDocs.filter(d => d.status === "unavailable").map(d => d.label);
    const parts: string[] = [];
    if (up) parts.push(`Student uploaded ${up} verification doc${up === 1 ? "" : "s"} — merged automatically`);
    if (proc) parts.push(`${proc} upload${proc === 1 ? "" : "s"} being checked`);
    if (na.length) parts.push(`Not available: ${na.join(", ")}`);
    return parts.length ? parts.join(" · ") : null;
  })();
  const copyLink = async () => {
    if (!shareUrl) return;
    try { await navigator.clipboard.writeText(shareUrl); setLinkCopied(true); setTimeout(() => setLinkCopied(false), 2000); } catch { /* clipboard denied */ }
  };

  async function deleteProfile() {
    setDeleting(true); setDeleteError("");
    try {
      const res = await fetch(`/api/profiler/profiles/${id}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Delete failed — please try again.");
      router.push("/profiler");
    } catch (e: any) {
      setDeleteError(e?.message ?? "Delete failed — please try again.");
      setDeleting(false);
    }
  }

  async function retryAnalysis() {
    setRetrying(true); setRetryError("");
    try {
      const res = await fetch(`/api/profiler/profiles/${id}/retry-analysis`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok && res.status !== 202) throw new Error(data.error || "Could not retry — please try again.");
      await syncServerOwned();
    } catch (e: any) {
      setRetryError(e?.message ?? "Could not retry — please try again.");
      setSendError(e?.message ?? "Could not retry — please try again.");
    } finally { setRetrying(false); }
  }

  async function generateSopDraft() {
    setGenError(""); setGenerating(true); setGenElapsed(0);
    genTimer.current = setInterval(() => setGenElapsed(s => s + 1), 1000);
    try {
      const res = await fetch(`/api/profiler/profiles/${id}/generate-sop`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          wordLimit,
          customInstructions: customInstructions.trim() || undefined,
          includeStudentAnswers: includeAnswers,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Generation failed. Please try again.");
      setSopDraft(data.sopText); setSopDirty(false);
      setRec((r: any) => ({ ...r, sopText: data.sopText, sopMeta: data.sopMeta, status: data.status }));
    } catch (e: any) {
      setGenError(e?.message ?? "Generation failed. Please try again.");
    } finally {
      if (genTimer.current) { clearInterval(genTimer.current); genTimer.current = null; }
      setGenerating(false);
    }
  }
  useEffect(() => () => { if (genTimer.current) clearInterval(genTimer.current); }, []);

  // "Check Official Guidelines" — the resolve endpoint hits the cache
  // first (0 tokens) and only searches once on a miss.
  async function checkGuidelines() {
    const uni = rec?.targetUniversity?.trim();
    if (!uni || guidelineBusy) return;
    setGuidelineBusy(true);
    try {
      const res = await fetch("/api/profiler/university-guidelines/resolve", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          universityName: uni,
          officialDomain: rec?.profile?.targetUniversityDomain ?? null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) setGuideline(data.resolution ?? null);
    } catch { /* card stays on its last state */ }
    finally { setGuidelineBusy(false); }
  }

  // "Edit Rules" — counselor-entered official rules saved once to the
  // shared cache row, so every future SOP for this university uses them
  // at 0 tokens.
  async function saveRules(universityId: string, base: any) {
    const lines = (v: string) => v.split("\n").map(x => x.trim()).filter(Boolean);
    const num = (v: string) => (v.trim() && Number.isFinite(Number(v)) ? Number(v) : null);
    const guidelines = {
      wordLimitMin: num(rulesForm.wordLimitMin),
      wordLimitMax: num(rulesForm.wordLimitMax),
      pageLimit: num(rulesForm.pageLimit),
      requiredTopics: lines(rulesForm.requiredTopics),
      formattingRules: lines(rulesForm.formattingRules),
      explicitDonts: lines(rulesForm.explicitDonts),
      summary: rulesForm.summary.trim(),
    };
    const hasRules = guidelines.wordLimitMin || guidelines.wordLimitMax || guidelines.pageLimit
      || guidelines.requiredTopics.length || guidelines.formattingRules.length || guidelines.explicitDonts.length;
    if (!hasRules) { setRulesError("Add at least one rule — a limit, required topic, formatting rule or don't."); return; }
    setRulesBusy(true); setRulesError("");
    try {
      const res = await fetch(`/api/profiler/university-guidelines/${universityId}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lookupStatus: "FOUND",
          guidelines,
          sourceUrls: lines(rulesForm.links).map(url => ({ title: url, url })),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to save rules.");
      const u = data.university;
      setGuideline({
        ...base,
        mode: "official_cached",
        lookupStatus: "FOUND",
        guidelines: u?.guidelines ?? guidelines,
        summary: u?.guidelines?.summary ?? guidelines.summary,
        sourceUrls: u?.sourceUrls ?? [],
      });
      setRulesOpen(false); setGuidelineExpanded(true);
    } catch (e: any) { setRulesError(e?.message ?? "Failed to save rules."); }
    finally { setRulesBusy(false); }
  }

  async function saveSop() {
    const text = sopDraft ?? rec?.sopText ?? "";
    setSopSaving(true); setNotice("");
    try {
      const res = await fetch(`/api/profiler/profiles/${id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sopText: text }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to save the SOP draft.");
      setRec(data.profile); setSopDirty(false); setNotice("SOP draft saved.");
      setTimeout(() => setNotice(""), 2500);
    } catch (e: any) { setNotice(e?.message ?? "Failed to save the SOP draft."); }
    finally { setSopSaving(false); }
  }

  const copySop = async () => {
    const text = sopDraft ?? rec?.sopText ?? "";
    if (!text) return;
    try { await navigator.clipboard.writeText(text); setSopCopied(true); setTimeout(() => setSopCopied(false), 2000); } catch { /* denied */ }
  };

  async function exportSop(format: "docx" | "pdf") {
    const text = sopDraft ?? rec?.sopText ?? "";
    if (!text) return;
    const res = await fetch("/api/standalone-studio/export", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: text, title: `SOP — ${rec.candidateName}`, format }),
    });
    if (!res.ok) { setNotice("Export failed — try again."); return; }
    const blob = await res.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `SOP_${(rec.candidateName ?? "draft").replace(/[^a-z0-9]+/gi, "_")}.${format}`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  const sendToHumanizer = () => {
    const text = sopDraft ?? rec?.sopText ?? "";
    if (!text) return;
    try { sessionStorage.setItem(HUMANIZER_HANDOFF_KEY, text); } catch { /* storage full */ }
    router.push("/humanizer");
  };

  // ---------- merge follow-up documents ----------
  const onMergeComplete = (payload: any) => {
    const fresh = payload.profile;
    const sum = payload.summary ?? {};
    const qs = Array.isArray(payload.newSuggestedQuestions) ? payload.newSuggestedQuestions : [];
    setMergeOpen(false);
    if (qs.length && fresh?.status !== "SUBMITTED" && fresh?.status !== "SOP_READY") setNewSuggestions(qs);
    const parts = [`Merged ${sum.mergedFiles ?? 0} new document${(sum.mergedFiles ?? 0) === 1 ? "" : "s"}`];
    if (sum.ieltsChanged && fresh?.englishCalibration) parts.push(`English level updated to ${TIER_LABEL[fresh.englishCalibration.tier] ?? "a new level"}`);
    if (sum.resolvedGaps > 0) parts.push(`${sum.resolvedGaps} gap${sum.resolvedGaps === 1 ? "" : "s"} resolved`);
    if (sum.warnings > 0) parts.push(`${sum.warnings} file${sum.warnings === 1 ? "" : "s"} skipped`);
    let text = parts.join(" · ");
    if (fresh && !dirty && !sopDirty) {
      setRec(fresh); setSopDraft(null); setDirty(false);
    } else if (fresh) {
      text += " — save your edits to see the refreshed profile";
    }
    setMergeBanner(text);
  };

  const sopReport = rec?.sopMeta?.calibrationReport ?? null;
  const sopTextValue = sopDraft ?? rec?.sopText ?? "";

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
        <div className="w-72">
          <UniversityCombobox
            value={rec.targetUniversity ?? ""}
            onPick={({ name, domain }) => setP(r => {
              r.targetUniversity = name;
              r.profile = { ...(r.profile ?? {}), targetUniversityDomain: domain };
              return r;
            })}
          />
        </div>
        <input value={rec.targetProgram ?? ""} onChange={e => setP(r => { r.targetProgram = e.target.value; return r; })}
          placeholder="Target program" className="px-2 py-1 border border-dvivid-border rounded text-sm focus:outline-none" />
        <div className="flex-1" />
        <CalibrationPill cal={rec.englishCalibration}
          onOverride={v => setP(r => { r.englishCalibration = { ...r.englishCalibration, manualOverride: v }; return r; })} />
        <SecondaryButton onClick={() => setMergeOpen(v => !v)}>+ Upload More Documents</SecondaryButton>
        <span title={!questions.length ? "Add at least one question first" : "Share the questionnaire link with the student"}>
          <SecondaryButton onClick={openShare} disabled={!questions.length}>
            Send Shareable Link
          </SecondaryButton>
        </span>
        <PrimaryButton onClick={save} disabled={!dirty || saving}>
          {saving ? "Saving…" : dirty ? "Save Changes ●" : "Save Changes"}
        </PrimaryButton>
        <button type="button" onClick={() => { setConfirmDelete(true); setDeleteError(""); }}
          className="px-3 py-2 rounded-button border border-dvivid-error/40 text-xs font-medium text-dvivid-error hover:bg-dvivid-error-light/40">
          Delete
        </button>
      </div>
      {notice && <p className={`text-sm mb-3 ${notice === "Saved." ? "text-dvivid-success" : "text-dvivid-error"}`} role="status">{notice}</p>}

      <AutopilotBanner
        state={autopilotState} followUpCount={followUps.length}
        canShare={questions.length > 0} linkLive={!!intakeLive}
        linkCopied={linkCopied} waCopied={waCopied} generating={generating}
        questionCount={questions.length}
        pendingDocCount={requestedDocs.filter(d => d.status === "pending").length}
        initialUpload={autopilot.initialUpload}
        retrying={retrying} onRetry={retryAnalysis}
        onCopyLink={copyLinkEnsured}
        onCopyWhatsApp={copyWhatsAppEnsured}
        onGenerate={() => { setTab("sop"); generateSopDraft(); }}
        onOpenSop={() => setTab("sop")}
        send={{
          config: deliveryConfig, delivery: autopilot.delivery,
          phone: sendPhone, setPhone: setSendPhone,
          emailOn: sendEmailOn, setEmailOn: setSendEmailOn,
          email: sendEmailAddr, setEmail: setSendEmailAddr,
          sending, error: sendError, onSend: sendToStudent,
          counselorPhone: counselorWa.phone,
        }}
        docsNote={docsNote} />

      {submittedBanner === "clean" && (
        <div className="mb-3 flex items-center justify-between gap-3 rounded-input border border-dvivid-success/40 bg-dvivid-success-light/40 px-3 py-2" role="status">
          <p className="text-sm text-dvivid-success">Student just submitted their questionnaire — view in Student Questions &amp; Answers.</p>
          <button type="button" onClick={() => { setTab("questions"); setSubmittedBanner(null); }}
            className="text-xs font-medium text-dvivid-primary hover:underline shrink-0">View answers</button>
        </div>
      )}
      {submittedBanner === "dirty" && (
        <div className="mb-3 flex items-center justify-between gap-3 rounded-input border border-dvivid-warning/40 bg-dvivid-warning-light/40 px-3 py-2" role="status">
          <p className="text-sm text-dvivid-warning">Student just submitted their questionnaire — save your edits or click Load Answers to view.</p>
          <SecondaryButton onClick={loadAnswers}>Load Answers</SecondaryButton>
        </div>
      )}
      {mergeBanner && (
        <div className="mb-3 flex items-center justify-between gap-3 rounded-input border border-dvivid-primary/30 bg-dvivid-primary-light/30 px-3 py-2" role="status">
          <p className="text-sm text-dvivid-primary">{mergeBanner}</p>
          <button type="button" onClick={() => setMergeBanner("")} className="text-dvivid-text-muted hover:text-dvivid-text-primary" aria-label="Dismiss">×</button>
        </div>
      )}
      {mergeOpen && (
        <div className="mb-4">
          {(dirty || sopDirty) && (
            <p className="mb-2 text-xs text-dvivid-warning">You have unsaved edits — merging writes to the saved profile, so save your edits afterwards to see everything together.</p>
          )}
          <MergeDocumentsPanel profileId={id} onComplete={onMergeComplete} onCancel={() => setMergeOpen(false)} />
        </div>
      )}
      {!!newSuggestions.length && rec.status !== "SUBMITTED" && rec.status !== "SOP_READY" && (
        <div className="mb-4 border border-dvivid-primary/30 bg-dvivid-primary-light/20 rounded-card p-3.5">
          <p className="text-xs font-semibold uppercase tracking-wide text-dvivid-primary mb-2">New suggested questions from merged documents</p>
          <ul className="space-y-2">
            {newSuggestions.map((q: any) => (
              <li key={q.id} className="flex items-start justify-between gap-3 text-sm">
                <span className="text-dvivid-text-secondary">{q.prompt} <span className="text-[11px] text-dvivid-text-muted">({q.category})</span></span>
                <button type="button" onClick={() => {
                  setP(r => { r.questions = [...r.questions, { ...q }]; return r; });
                  setNewSuggestions(prev => prev.filter(x => x.id !== q.id));
                }} className="text-xs font-medium text-dvivid-primary hover:underline shrink-0">+ Add to Questions</button>
              </li>
            ))}
          </ul>
          <button type="button" onClick={() => setNewSuggestions([])} className="mt-2 text-[11px] text-dvivid-text-muted hover:underline">Dismiss all</button>
        </div>
      )}

      {/* ---- tabs ---- */}
      <div className="flex gap-1 border-b border-dvivid-border-light mb-5">
        {([["profile", "Editable Profile"], ["brief", "AI Profile Brief"], ["questions", `Questions & Answers (${questions.length})`], ["sop", "Calibrated SOP"]] as [Tab, string][]).map(([t, label]) => (
          <button key={t} onClick={() => setTab(t)}
            className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors ${tab === t ? "border-dvivid-primary text-dvivid-primary" : "border-transparent text-dvivid-text-secondary hover:text-dvivid-primary"}`}>
            {label}
          </button>
        ))}
      </div>

      {/* ================= TAB 1: Editable Profile ================= */}
      {tab === "profile" && (
        <div className="space-y-6">
          <div className="flex justify-end">
            <SecondaryButton onClick={() => setMergeOpen(v => !v)}>+ Upload More Documents</SecondaryButton>
          </div>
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
                    {f.uploadedBy === "student" && <span className="ml-1 px-1.5 rounded bg-dvivid-primary-light text-dvivid-primary font-medium">Uploaded by Student</span>}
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
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-sm font-medium text-dvivid-text-primary">{g.title}</p>
                    {(() => {
                      const st = gapStatusByTitle.get(String(g.title ?? "").trim().toLowerCase());
                      const meta = st ? GAP_STATUS_LABEL[st.status] : null;
                      return meta ? <span className={`shrink-0 px-2 py-0.5 rounded-full text-[10px] font-medium ${meta.tone}`} title={st?.note ?? undefined}>{meta.label}</span> : null;
                    })()}
                  </div>
                  <p className="text-xs text-dvivid-text-secondary mt-1">{g.detail}</p>
                  <p className="text-xs text-dvivid-text-secondary mt-1.5"><b className="text-dvivid-primary">Mitigation:</b> {g.mitigation}</p>
                </div>
              ))}
            </div>
          </section>

          {requestedDocs.length > 0 && (
            <section>
              <h3 className="text-sm font-semibold text-dvivid-text-primary mb-2">Documents Requested from Student</h3>
              <div className="space-y-2">
                {requestedDocs.map(d => {
                  const tone = d.status === "uploaded" ? "bg-dvivid-success-light text-dvivid-success"
                    : d.status === "processing" ? "bg-dvivid-primary-light text-dvivid-primary"
                    : d.status === "unavailable" ? "bg-dvivid-surface-alt text-dvivid-text-secondary"
                    : d.status === "failed" ? "bg-dvivid-error-light/60 text-dvivid-error"
                    : "bg-dvivid-warning-light text-dvivid-warning";
                  const label = d.status === "uploaded" ? "Verified by Student Upload"
                    : d.status === "processing" ? "Uploaded — merging…"
                    : d.status === "unavailable" ? "Not Available — AI Will Write Around It"
                    : d.status === "failed" ? "Upload Couldn't Be Read"
                    : "Waiting on Student";
                  return (
                    <div key={d.id} className="flex items-start justify-between gap-3 bg-white border border-dvivid-border rounded-card p-3">
                      <div>
                        <p className="text-sm text-dvivid-text-primary">{d.label}</p>
                        <p className="text-[11px] text-dvivid-text-muted">{d.reason}{d.note ? ` · Student: “${d.note}”` : ""}{d.fileName && d.status !== "unavailable" ? ` · ${d.fileName}` : ""}</p>
                      </div>
                      <span className={`shrink-0 px-2 py-0.5 rounded-full text-[10px] font-medium ${tone}`} title={d.error ?? undefined}>{label}</span>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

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
          <div className="flex flex-wrap items-center gap-2">
            <span className={`inline-flex px-2.5 py-1 rounded-full text-[11px] font-medium ${INTAKE_STATUS_TONE[rec.status] ?? INTAKE_STATUS_TONE.DRAFT}`}>
              {INTAKE_STATUS_LABEL[rec.status] ?? rec.status}
              {(rec.status === "SUBMITTED" || rec.status === "SOP_READY") && rec.submittedAt && ` on ${new Date(rec.submittedAt).toLocaleDateString()}`}
            </span>
            {intakeLive && rec.intakeExpiresAt && (
              <span className="text-[11px] text-dvivid-text-muted">link valid until {new Date(rec.intakeExpiresAt).toLocaleDateString()}</span>
            )}
            {(rec.status === "SUBMITTED" || rec.status === "SOP_READY") && (
              <SecondaryButton onClick={() => lifecycle("REOPEN")} disabled={shareBusy}>Reopen for Student</SecondaryButton>
            )}
          </div>
          <p className="text-xs text-dvivid-text-muted">
            These questions go to the student via the shareable link. Their answers appear under each question once submitted.
          </p>
          <p className="text-[11px] text-dvivid-text-secondary">
            {questions.filter((q: any) => q.required).length} of {questions.length} marked required for a strong SOP — adjust anytime before sending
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
                  {q.required && <span className="px-1.5 py-0.5 rounded bg-dvivid-primary-light text-dvivid-primary font-medium">Required for SOP</span>}
                </div>
                {answersByQid.has(q.id) && (
                  <div className="mt-1.5 border-l-2 border-dvivid-primary/40 bg-dvivid-primary-light/20 rounded-r px-3 py-2">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-dvivid-primary mb-0.5">Student's answer</p>
                    <p className="text-sm text-dvivid-text-secondary whitespace-pre-wrap">{answersByQid.get(q.id)}</p>
                  </div>
                )}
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

          {followUps.length > 0 && (
            <div className="border border-orange-200 bg-orange-50/50 rounded-card p-3.5 space-y-2.5">
              <p className="text-xs font-semibold uppercase tracking-wide text-orange-800">AI Follow-Up Round</p>
              {followUps.map((q, i) => {
                const ans = answersByQid.get(q.id);
                return (
                  <div key={q.id} className="bg-white border border-dvivid-border rounded-card p-3">
                    <p className="text-sm text-dvivid-text-primary">{i + 1}. {q.prompt}</p>
                    {q.targetsGapTitle && <p className="text-[11px] text-dvivid-text-muted mt-0.5">Targets: {q.targetsGapTitle}</p>}
                    {ans ? (
                      <div className="mt-1.5 border-l-2 border-dvivid-primary/40 bg-dvivid-primary-light/20 rounded-r px-3 py-2">
                        <p className="text-[10px] font-semibold uppercase tracking-wide text-dvivid-primary mb-0.5">Student&apos;s answer</p>
                        <p className="text-sm text-dvivid-text-secondary whitespace-pre-wrap">{ans}</p>
                      </div>
                    ) : (
                      <p className="mt-1 text-[11px] text-dvivid-text-muted">
                        {autopilotState === "awaiting_followup" ? "Waiting for the student…" : "Skipped — AI will write around it"}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* answers whose question was later removed stay visible */}
          {[...answersByQid.entries()].filter(([qid]) => !followUpIds.has(qid) && !questions.some((q: any) => q.id === qid)).length > 0 && (
            <div className="border border-dvivid-border rounded-card p-3.5 bg-dvivid-surface-alt/50">
              <p className="text-xs font-semibold text-dvivid-text-muted mb-2">Answers to removed questions</p>
              {[...answersByQid.entries()].filter(([qid]) => !followUpIds.has(qid) && !questions.some((q: any) => q.id === qid)).map(([qid, ans]) => (
                <p key={qid} className="text-sm text-dvivid-text-secondary whitespace-pre-wrap mb-2">{ans}</p>
              ))}
            </div>
          )}

          <div className="pt-4 border-t border-dvivid-border-light flex items-center justify-between">
            <p className="text-xs text-dvivid-text-muted">
              {dirty ? "Save changes before sharing — the link sends the saved questions." : "Questions are saved on this profile and ready for the student intake link."}
            </p>
            <SecondaryButton onClick={openShare} disabled={!questions.length || dirty}>Send Shareable Link</SecondaryButton>
          </div>
        </div>
      )}

      {/* ================= TAB 4: Calibrated SOP ================= */}
      {tab === "sop" && (
        <div className="space-y-4 max-w-4xl">
          {rec.sopMeta?.staleAfterMerge && (
            <div className="rounded-input border border-dvivid-warning/40 bg-dvivid-warning-light/40 px-3 py-2" role="status">
              <p className="text-sm text-dvivid-warning">New documents were merged after this SOP was generated — click Generate to update the draft.</p>
            </div>
          )}
          {(() => {
            const gr = guideline ?? rec.sopMeta?.guidelineResolution ?? null;
            const official = gr?.mode === "official_cached" || gr?.mode === "official_searched_now";
            const g = gr?.guidelines ?? null;
            const notFound = !!gr?.universityId && (gr?.mode === "universal_fallback_cached" || gr?.mode === "universal_fallback_searched");
            if (!rec.targetUniversity && !gr) return (
              <p className="text-xs text-dvivid-text-muted">No target university set — the draft uses the Universal SOP Format.</p>
            );
            return (
              <div className="border border-dvivid-border rounded-card p-3.5 bg-white">
                <div className="flex flex-wrap items-center gap-2">
                  {official ? (
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-dvivid-success-light text-dvivid-success text-[11px] font-medium">
                      Official Guidelines · {gr.canonicalName}{gr.officialDomain ? ` (${gr.officialDomain})` : ""}
                      {gr.mode === "official_cached" ? " · Cached (0 tokens)" : " · Verified now"}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-dvivid-surface-alt text-dvivid-text-secondary text-[11px] font-medium">
                      Universal SOP Format{gr?.canonicalName ? ` · no official rules found for ${gr.canonicalName}` : ""}
                    </span>
                  )}
                  <div className="flex-1" />
                  {official && (g || (gr.sourceUrls ?? []).length) && (
                    <button type="button" onClick={() => setGuidelineExpanded(v => !v)}
                      className="text-xs text-dvivid-primary hover:underline">
                      {guidelineExpanded ? "Hide details" : "Show details"}
                    </button>
                  )}
                  {notFound && !rulesOpen && (
                    <SecondaryButton onClick={() => { setRulesOpen(true); setRulesError(""); }}>Edit Rules</SecondaryButton>
                  )}
                  {rec.targetUniversity && !official && !notFound && (
                    <SecondaryButton onClick={checkGuidelines} disabled={guidelineBusy}>
                      {guidelineBusy ? "Checking…" : "Check Official Guidelines"}
                    </SecondaryButton>
                  )}
                  {rec.targetUniversity && official && guideline == null && (
                    <SecondaryButton onClick={checkGuidelines} disabled={guidelineBusy}>
                      {guidelineBusy ? "Checking…" : "Refresh preview"}
                    </SecondaryButton>
                  )}
                </div>
                {notFound && (
                  <p className="mt-2 text-xs text-dvivid-text-secondary">
                    No official SOP page was automatically readable from this university's website (some university sites block automated readers). If you have their official rules, click Edit Rules to save them once for the whole team.
                  </p>
                )}
                {notFound && rulesOpen && (
                  <div className="mt-3 space-y-2 border-t border-dvivid-border-light pt-3">
                    <div className="grid grid-cols-3 gap-2">
                      {([["wordLimitMin", "Min words"], ["wordLimitMax", "Max words"], ["pageLimit", "Max pages"]] as const).map(([k, label]) => (
                        <label key={k} className="text-[11px] text-dvivid-text-muted">{label}
                          <input inputMode="numeric" value={rulesForm[k]} disabled={rulesBusy}
                            onChange={e => setRulesForm(f => ({ ...f, [k]: e.target.value }))}
                            className="mt-0.5 w-full px-2 py-1.5 border border-dvivid-border rounded-input text-xs focus:outline-none focus:shadow-focus" />
                        </label>
                      ))}
                    </div>
                    {([
                      ["requiredTopics", "Required topics / prompts (one per line)"],
                      ["formattingRules", "Formatting rules (one per line)"],
                      ["explicitDonts", "Don'ts (one per line)"],
                      ["summary", "Short note (optional)"],
                      ["links", "Official page links (optional, one per line)"],
                    ] as const).map(([k, label]) => (
                      <label key={k} className="block text-[11px] text-dvivid-text-muted">{label}
                        <textarea rows={k === "summary" || k === "links" ? 2 : 3} value={rulesForm[k]} disabled={rulesBusy}
                          onChange={e => setRulesForm(f => ({ ...f, [k]: e.target.value }))}
                          className="mt-0.5 w-full px-2 py-1.5 border border-dvivid-border rounded-input text-xs focus:outline-none focus:shadow-focus" />
                      </label>
                    ))}
                    {gr.officialDomain && (
                      <p className="text-[11px] text-dvivid-text-muted">Only links on {gr.officialDomain} are kept.</p>
                    )}
                    {rulesError && <p className="text-xs text-dvivid-error" role="alert">{rulesError}</p>}
                    <div className="flex items-center gap-2">
                      <PrimaryButton onClick={() => saveRules(gr.universityId, gr)} disabled={rulesBusy}>
                        {rulesBusy ? "Saving…" : "Save Rules for Team"}
                      </PrimaryButton>
                      <SecondaryButton onClick={() => setRulesOpen(false)} disabled={rulesBusy}>Cancel</SecondaryButton>
                    </div>
                  </div>
                )}
                {official && guidelineExpanded && (
                  <div className="mt-3 space-y-1.5 text-xs text-dvivid-text-secondary">
                    {g?.wordLimitMin || g?.wordLimitMax ? <p>• Word limit: {g.wordLimitMin ?? "?"}–{g.wordLimitMax ?? "?"}</p> : null}
                    {g?.pageLimit ? <p>• Page limit: {g.pageLimit}</p> : null}
                    {(g?.requiredTopics ?? []).map((s: string, i: number) => <p key={`t${i}`}>• Required: {s}</p>)}
                    {(g?.formattingRules ?? []).map((s: string, i: number) => <p key={`f${i}`}>• Formatting: {s}</p>)}
                    {(g?.explicitDonts ?? []).map((s: string, i: number) => <p key={`d${i}`}>• Don't: {s}</p>)}
                    {gr.summary && <p className="text-dvivid-text-muted">{gr.summary}</p>}
                    <div className="pt-1 space-y-0.5">
                      {(gr.sourceUrls ?? []).map((s: any, i: number) => (
                        <a key={i} href={s.url} target="_blank" rel="noopener noreferrer"
                          className="block truncate text-dvivid-primary hover:underline">{s.title}</a>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })()}
          <div className="bg-white border border-dvivid-border rounded-card p-4 sm:p-5">
            <div className="flex flex-wrap items-center gap-3">
              <label className="text-xs text-dvivid-text-secondary">
                Word limit{" "}
                <select value={wordLimit} onChange={e => setWordLimit(Number(e.target.value))} disabled={generating}
                  className="ml-1 px-2 py-1 border border-dvivid-border rounded text-sm focus:outline-none">
                  {WORD_LIMITS.map(w => <option key={w} value={w}>{w}</option>)}
                </select>
              </label>
              <label className="flex items-center gap-1.5 text-xs text-dvivid-text-secondary">
                <input type="checkbox" checked={includeAnswers} onChange={e => setIncludeAnswers(e.target.checked)} disabled={generating || !rec.answers?.length} />
                Include submitted student answers{rec.answers?.length ? ` (${rec.answers.length})` : " (none yet)"}
              </label>
              <span className="inline-flex px-2.5 py-1 rounded-full bg-dvivid-primary-light text-dvivid-primary text-[11px] font-medium" title={calibrationDisplayBasis(rec.englishCalibration)}>
                Writing at {TIER_LABEL[rec.englishCalibration?.tier] ?? "—"}
              </span>
            </div>
            <textarea value={customInstructions} onChange={e => setCustomInstructions(e.target.value)} rows={2}
              placeholder="Counselor instructions (optional) — e.g. emphasize the internship at TCS, keep the career-goal paragraph short"
              disabled={generating}
              className="mt-3 w-full px-3 py-2 border border-dvivid-border rounded-input text-sm focus:outline-none focus:shadow-focus disabled:opacity-60" />
            <div className="mt-3 flex items-center gap-3">
              <PrimaryButton onClick={generateSopDraft} disabled={generating}>
                {generating ? `Generating… ${fmtElapsed(genElapsed)}` : rec.sopText || sopDraft ? "Regenerate Calibrated SOP" : "Generate Calibrated SOP"}
              </PrimaryButton>
              {generating && <span className="text-xs text-dvivid-text-muted">Drafting at the calibrated register — typically 30–90s.</span>}
            </div>
            {genError && <p className="mt-3 text-sm text-dvivid-error" role="alert">{genError}</p>}
          </div>

          {(sopTextValue || rec.sopText != null) && (
            <>
              <textarea value={sopTextValue} rows={18}
                onChange={e => { setSopDraft(e.target.value); setSopDirty(true); }}
                className="w-full px-4 py-3 border border-dvivid-border rounded-card text-sm leading-relaxed focus:outline-none focus:shadow-focus font-[inherit]"
                aria-label="SOP draft" />
              <div className="flex flex-wrap items-center gap-2">
                <PrimaryButton onClick={saveSop} disabled={sopSaving || !sopDirty}>{sopSaving ? "Saving…" : "Save Draft"}</PrimaryButton>
                <SecondaryButton onClick={copySop}>{sopCopied ? "Copied ✓" : "Copy SOP"}</SecondaryButton>
                <SecondaryButton onClick={() => exportSop("docx")}>Export DOCX</SecondaryButton>
                <SecondaryButton onClick={() => exportSop("pdf")}>Export PDF</SecondaryButton>
                <SecondaryButton onClick={sendToHumanizer}>Send to Humanizer &amp; AI Check</SecondaryButton>
              </div>

              {sopReport && (
                <div className={`border rounded-card p-4 ${sopReport.aligned ? "border-dvivid-success/40 bg-dvivid-success-light/30" : "border-dvivid-warning/40 bg-dvivid-warning-light/30"}`}>
                  <p className="text-xs font-semibold uppercase tracking-wide mb-2 text-dvivid-text-secondary">English-Level Calibration</p>
                  <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-dvivid-text-secondary">
                    <span>Target: <b>{TIER_LABEL[rec.englishCalibration?.tier] ?? "—"}</b></span>
                    <span>Words: <b>{sopReport.wordCount}</b>{rec.sopMeta?.wordLimit ? ` / ${rec.sopMeta.wordLimit}` : ""}</span>
                    <span>Avg sentence: <b>{sopReport.avgSentenceLength} words</b>{sopReport.targetAvgSentenceRange ? ` (target ${sopReport.targetAvgSentenceRange[0]}–${sopReport.targetAvgSentenceRange[1]})` : ""}</span>
                    {sopReport.bannedWordHits?.length > 0 && <span className="text-dvivid-warning">Ornate words: {sopReport.bannedWordHits.join(", ")}</span>}
                  </div>
                  <ul className="mt-2 space-y-0.5">
                    {(sopReport.notes ?? []).map((n: string, i: number) => (
                      <li key={i} className="text-xs text-dvivid-text-secondary">• {n}</li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}

          {!sopTextValue && rec.sopText == null && !generating && (
            <p className="text-xs text-dvivid-text-muted">No SOP draft yet — choose a word limit and generate. The draft is grounded only in the verified profile and the student's answers.</p>
          )}
        </div>
      )}

      {/* ================= Share Student Questionnaire ================= */}
      {confirmDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Delete profile">
          <div className="absolute inset-0 bg-black/40" onClick={deleting ? undefined : () => setConfirmDelete(false)} />
          <div className="relative bg-white rounded-card shadow-card w-full max-w-md p-5 sm:p-6">
            <h2 className="text-base font-semibold text-dvivid-text-primary mb-3">Delete profile?</h2>
            <p className="text-sm text-dvivid-text-secondary">
              Delete profile for <b>{rec.candidateName}</b>{profile.email ? ` (${profile.email})` : ""}? This permanently removes the profile and disables its student link.
            </p>
            {deleteError && <p className="mt-3 text-sm text-dvivid-error" role="alert">{deleteError}</p>}
            <div className="mt-5 flex items-center gap-3">
              <DangerButton onClick={deleteProfile} disabled={deleting}>{deleting ? "Deleting…" : "Delete Profile"}</DangerButton>
              <SecondaryButton onClick={() => setConfirmDelete(false)} disabled={deleting}>Cancel</SecondaryButton>
            </div>
          </div>
        </div>
      )}

      {shareOpen && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/30 px-4" role="dialog" aria-modal="true" aria-label="Share student questionnaire">
          <div className="w-full max-w-lg bg-white border border-dvivid-border rounded-card shadow-card p-5">
            <div className="flex items-start justify-between mb-3">
              <div>
                <h3 className="text-base font-semibold text-dvivid-text-primary">Share Student Questionnaire</h3>
                <p className="text-xs text-dvivid-text-muted mt-0.5">Send {rec.candidateName} the link — they answer {questions.length} question{questions.length === 1 ? "" : "s"}, no login needed.</p>
              </div>
              <button onClick={() => setShareOpen(false)} className="text-dvivid-text-muted hover:text-dvivid-text-primary text-lg leading-none" aria-label="Close">×</button>
            </div>

            {shareError && <p className="mb-3 text-sm text-dvivid-error" role="alert">{shareError}</p>}

            {rec.intakeToken && rec.status !== "DRAFT" && rec.status !== "REVOKED" ? (
              <>
                <div className="flex items-center gap-2 border border-dvivid-border rounded-input px-3 py-2 bg-dvivid-surface-alt/60">
                  <span className="flex-1 truncate text-xs text-dvivid-text-secondary font-mono">{shareUrl}</span>
                  <SecondaryButton onClick={copyLink}>{linkCopied ? "Copied ✓" : "Copy Link"}</SecondaryButton>
                </div>
                <p className="mt-2 text-[11px] text-dvivid-text-muted">
                  {rec.status === "AWAITING_STUDENT" && rec.intakeExpiresAt
                    ? `Active · expires ${new Date(rec.intakeExpiresAt).toLocaleDateString()}`
                    : `${INTAKE_STATUS_LABEL[rec.status] ?? rec.status}${rec.submittedAt ? ` · submitted ${new Date(rec.submittedAt).toLocaleDateString()}` : ""}`}
                </p>
                <div className="mt-4 flex flex-wrap gap-2">
                  <a href={whatsappUrl ?? "#"} target="_blank" rel="noopener noreferrer"
                    className="inline-flex items-center px-4 py-2 rounded-button bg-dvivid-success text-white text-sm font-medium hover:opacity-90">
                    Share on WhatsApp
                  </a>
                  {(rec.status === "SUBMITTED" || rec.status === "SOP_READY") && (
                    <SecondaryButton onClick={() => lifecycle("REOPEN")} disabled={shareBusy}>Reopen (+7 days, keeps answers)</SecondaryButton>
                  )}
                  <SecondaryButton onClick={() => lifecycle("REVOKE")} disabled={shareBusy}>Revoke Link</SecondaryButton>
                  <SecondaryButton onClick={() => generateLink(true)} disabled={shareBusy}>New Link</SecondaryButton>
                </div>
              </>
            ) : (
              <>
                <p className="text-sm text-dvivid-text-secondary mb-4">
                  {rec.status === "REVOKED"
                    ? "The previous link was revoked. Generate a fresh link to share again."
                    : "No link yet — generate one and share it by WhatsApp, email or SMS."}
                </p>
                <div className="flex gap-2">
                  <PrimaryButton onClick={() => generateLink(false)} disabled={shareBusy}>
                    {shareBusy ? "Working…" : "Generate Link"}
                  </PrimaryButton>
                  {rec.status === "REVOKED" && (
                    <SecondaryButton onClick={() => lifecycle("REGENERATE")} disabled={shareBusy}>Regenerate</SecondaryButton>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </PageContainer>
  );
}
