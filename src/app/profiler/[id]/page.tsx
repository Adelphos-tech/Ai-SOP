"use client";

// ============================================================
// /profiler/[id] — Profile Review & Question Builder
// 2-column CRM workspace: main tabs + sticky right action rail,
// slim top stepper. Tab 1: Editable Profile · Tab 2: AI Profile
// Brief · Tab 3: Questions & Answers · Tab 4: Calibrated SOP
// ============================================================

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { CheckCircle2, FileCheck2, FileText, MessagesSquare, PenLine } from "lucide-react";
import {
  PageContainer, PrimaryButton, SecondaryButton, DangerButton, LoadingRows, ErrorState,
} from "@/components/ui";
import { calibrationDisplayBasis } from "@/lib/profiler/ielts-calibration";
import { openHumanizerInNewTab } from "@/lib/writing-review/humanizer-handoff";
import MergeDocumentsPanel from "@/components/profiler/MergeDocumentsPanel";
import MoreActionsMenu from "@/components/profiler/MoreActionsMenu";
import ProfilerStepper, { type StepperStep } from "@/components/profiler/ProfilerStepper";
import ProfilerActionRail, { TIER_LABEL, type DeliveryConfig } from "@/components/profiler/ProfilerActionRail";
import ProfileSectionCard from "@/components/profiler/ProfileSectionCard";
import QuestionCard from "@/components/profiler/QuestionCard";
import { useVisibilityPolling } from "@/lib/profiler/use-visibility-polling";
import { UniversityCombobox } from "@/components/profiler/UniversityCombobox";
import { autopilotStateFor, readAutopilot, GAP_STATUS_LABEL } from "@/lib/profiler/autopilot-state";
import {
  DEFAULT_WHATSAPP_REMINDER_TEMPLATE, DEFAULT_WHATSAPP_TEMPLATE,
  DEFAULT_WHATSAPP_UPLOAD_REMINDER_TEMPLATE, DEFAULT_WHATSAPP_UPLOAD_TEMPLATE,
  renderWhatsAppTemplate,
} from "@/lib/settings/whatsapp-template";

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

function fmtElapsed(totalSec: number): string {
  return `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, "0")}`;
}

const fmt = (v: any) => (v == null || v === "" ? "—" : String(v));
const joinMeta = (...parts: (any)[]) => parts.filter(Boolean).join(" · ");

// ---------- small editable field ----------

function Ed({ label, value, onChange, multiline, className = "" }: { label: string; value: string; onChange: (v: string) => void; multiline?: boolean; className?: string }) {
  return (
    <label className={`block ${className}`}>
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

const SECTIONS: { key: string; title: string; fields: string[]; labels: string[]; blank: any; subtitle: (item: any) => string }[] = [
  { key: "education", title: "Education",
    fields: ["degree", "institution", "field", "startYear", "endYear", "score"],
    labels: ["Degree", "Institution", "Field", "Start", "End", "Score"],
    blank: { degree: "", institution: "", field: "", startYear: "", endYear: "", score: "" },
    subtitle: i => joinMeta(i.institution, joinMeta(i.startYear, i.endYear) && `${i.startYear ?? ""}–${i.endYear ?? ""}`, i.score) },
  { key: "workExperience", title: "Work Experience",
    fields: ["title", "organization", "startDate", "endDate", "description"],
    labels: ["Title", "Organization", "Start", "End", "Description"],
    blank: { title: "", organization: "", startDate: "", endDate: "", description: "" },
    subtitle: i => joinMeta(i.organization, joinMeta(i.startDate, i.endDate) && `${i.startDate ?? ""} – ${i.endDate ?? ""}`) },
  { key: "projects", title: "Projects",
    fields: ["name", "role", "technologies", "description"],
    labels: ["Name", "Role", "Technologies", "Description"],
    blank: { name: "", role: "", technologies: "", description: "" },
    subtitle: i => joinMeta(i.role, i.technologies) },
  { key: "testScores", title: "Test Scores",
    fields: ["test", "score", "date"],
    labels: ["Test", "Score", "Date"],
    blank: { test: "", score: "", date: "" },
    subtitle: i => joinMeta(i.score, i.date) },
];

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
  const [openItem, setOpenItem] = useState<string | null>(null);
  const [editingQ, setEditingQ] = useState<string | null>(null);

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
    if (curAp === "analyzing_uploads" && freshAp === "analyzing_uploads") {
      // Same run still in flight — sync only progress + timing fields.
      const progKey = (p: any) => JSON.stringify(p?.profile?.autopilot?.initialUpload?.progress ?? null)
        + (p?.profile?.autopilot?.initialUpload?.analysisStartedAt ?? "");
      if (progKey(cur.rec) !== progKey(fresh)) {
        setRec((r: any) => r ? { ...r, profile: { ...(r.profile ?? {}), autopilot: fresh.profile?.autopilot } } : r);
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
    // Poll fast while an analysis run is in flight (progress ticks live in
    // initialUpload.progress) — counselor uploads stay DRAFT, so this is the
    // only way the rail ever updates for them.
    enabled: (!!rec && autopilotStateFor(rec) === "analyzing_uploads")
      || rec?.status === "AWAITING_STUDENT"
      || (rec?.profile?.autopilot?.requestedDocuments ?? []).some((d: any) => d?.status === "processing"),
    intervalMs: rec && autopilotStateFor(rec) === "analyzing_uploads" ? 4_000 : undefined,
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
  const updateQuestion = (i: number, field: string, v: any) =>
    setP(r => { const q2 = [...r.questions]; q2[i] = { ...q2[i], [field]: v }; r.questions = q2; return r; });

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
    openHumanizerInNewTab({
      text,
      profilerProfileId: rec?.id,
      applicantName: rec?.candidateName,
      targetUniversity: rec?.targetUniversity ?? undefined,
      program: rec?.targetProgram ?? undefined,
    });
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

  const scrollToFiles = () => {
    setTab("profile");
    requestAnimationFrame(() =>
      document.getElementById("profile-analyzed-files")?.scrollIntoView({ behavior: "smooth", block: "center" }));
  };
  const openMergePanel = () => { setMergeOpen(true); window.scrollTo({ top: 0, behavior: "smooth" }); };
  const onStepClick = (s: StepperStep) => {
    if (s === "docs") scrollToFiles();
    else if (s === "link") openShare();
    else if (s === "followup") setTab("questions");
    else setTab("sop");
  };

  if (loading) return <PageContainer><LoadingRows /></PageContainer>;
  if (loadError || !rec) return <PageContainer><ErrorState description={loadError || "Profile not found."} onRetry={load} /></PageContainer>;

  const tierBadge = rec.englishCalibration?.tier
    ? TIER_LABEL[rec.englishCalibration.tier]
    : null;

  return (
    <PageContainer className="max-w-[1440px]">
      {/* ---- Row 1: identity + primary actions ---- */}
      <div className="mb-2 flex flex-wrap items-center gap-3">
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
        <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-dvivid-primary-light text-dvivid-primary text-xs font-medium"
          title={calibrationDisplayBasis(rec.englishCalibration)}>
          English Level: {tierBadge ?? "—"}
        </span>
        <PrimaryButton onClick={save} disabled={!dirty || saving} className="!px-4 !py-2">
          {saving ? "Saving…" : dirty ? "Save Changes ●" : "Save Changes"}
        </PrimaryButton>
        <MoreActionsMenu
          onUploadDocs={openMergePanel}
          onDelete={() => { setConfirmDelete(true); setDeleteError(""); }} />
      </div>
      {notice && <p className={`text-sm mb-2 ${notice === "Saved." ? "text-dvivid-success" : "text-dvivid-error"}`} role="status">{notice}</p>}

      {/* ---- Row 2: slim progress stepper ---- */}
      <ProfilerStepper state={autopilotState} delivery={autopilot.delivery} onStepClick={onStepClick} />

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
                  setEditingQ(q.id);
                }} className="text-xs font-medium text-dvivid-primary hover:underline shrink-0">+ Add to Questions</button>
              </li>
            ))}
          </ul>
          <button type="button" onClick={() => setNewSuggestions([])} className="mt-2 text-[11px] text-dvivid-text-muted hover:underline">Dismiss all</button>
        </div>
      )}

      {/* ---- 2-column workspace: tabs (left) + sticky rail (right) ---- */}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_350px]">
        <aside className="order-1 lg:order-2">
          <ProfilerActionRail
            state={autopilotState} followUpCount={followUps.length}
            canShare={questions.length > 0} linkLive={!!intakeLive}
            linkCopied={linkCopied} waCopied={waCopied} generating={generating}
            questionCount={questions.length}
            pendingDocCount={requestedDocs.filter(d => d.status === "pending").length}
            initialUpload={autopilot.initialUpload}
            retrying={retrying} retryError={retryError} onRetry={retryAnalysis}
            onCopyLink={copyLinkEnsured}
            onCopyWhatsApp={copyWhatsAppEnsured}
            onGenerate={() => { setTab("sop"); generateSopDraft(); }}
            onOpenSop={() => setTab("sop")}
            onOpenShare={openShare}
            send={{
              config: deliveryConfig, delivery: autopilot.delivery,
              phone: sendPhone, setPhone: setSendPhone,
              emailOn: sendEmailOn, setEmailOn: setSendEmailOn,
              email: sendEmailAddr, setEmail: setSendEmailAddr,
              sending, error: sendError, onSend: sendToStudent,
              counselorPhone: counselorWa.phone,
            }}
            docsNote={docsNote}
            cal={rec.englishCalibration}
            onOverride={v => setP(r => { r.englishCalibration = { ...r.englishCalibration, manualOverride: v }; return r; })}
            fileResults={fileResults} requestedDocs={requestedDocs}
            onViewFiles={scrollToFiles} onUploadDocs={openMergePanel} />
        </aside>

        <div className="order-2 min-w-0 lg:order-1">
          {/* ---- underline tabs ---- */}
          <div className="flex gap-1 border-b border-dvivid-border-light mb-5" role="tablist">
            {([
              ["profile", "Editable Profile", FileText, null],
              ["brief", "AI Profile Brief", FileCheck2, null],
              ["questions", "Questions & Answers", MessagesSquare, questions.length],
              ["sop", "Calibrated SOP", PenLine, null],
            ] as [Tab, string, typeof FileText, number | null][]).map(([t, label, Icon, count]) => (
              <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}
                className={`inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium border-b-2 -mb-px transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-dvivid-primary/40 rounded-t ${tab === t ? "border-dvivid-primary text-dvivid-primary" : "border-transparent text-dvivid-text-secondary hover:text-dvivid-primary"}`}>
                <Icon className="h-3.5 w-3.5" />
                {label}
                {count != null && <span className="rounded-full bg-dvivid-surface-alt px-1.5 py-0.5 text-[10px] font-semibold text-dvivid-text-secondary">{count}</span>}
              </button>
            ))}
          </div>

          {/* ================= TAB 1: Editable Profile ================= */}
          {tab === "profile" && (
            <div className="space-y-5">
              <div className="bg-white border border-dvivid-border rounded-card p-4">
                <h3 className="text-sm font-semibold text-dvivid-text-primary mb-2.5">Contact &amp; Target</h3>
                <div className="grid sm:grid-cols-2 gap-2.5">
                  <Ed label="Email" value={profile.email ?? ""} onChange={v => setP(r => { r.profile = { ...r.profile, email: v }; return r; })} />
                  <Ed label="Phone" value={profile.phone ?? ""} onChange={v => setP(r => { r.profile = { ...r.profile, phone: v }; return r; })} />
                  <Ed label="Detected target program" value={profile.detectedTargetProgram ?? ""} className="sm:col-span-2"
                    onChange={v => setP(r => { r.profile = { ...r.profile, detectedTargetProgram: v }; return r; })} />
                </div>
              </div>

              {SECTIONS.map(sec => (
                <section key={sec.key}>
                  <div className="flex items-center justify-between mb-2">
                    <h3 className="text-sm font-semibold text-dvivid-text-primary">{sec.title}</h3>
                    <button type="button" onClick={() => {
                      const idx = (profile[sec.key] ?? []).length;
                      addArrayItem(sec.key, { ...sec.blank });
                      setOpenItem(`${sec.key}:${idx}`);
                    }} className="text-xs text-dvivid-primary hover:underline">+ Add</button>
                  </div>
                  <div className="space-y-2">
                    {(profile[sec.key] ?? []).map((item: any, i: number) => {
                      const k = `${sec.key}:${i}`;
                      return (
                        <ProfileSectionCard key={k} title={fmt(item[sec.fields[0]])} subtitle={sec.subtitle(item) || undefined}
                          source={item.source} open={openItem === k}
                          onToggle={() => setOpenItem(openItem === k ? null : k)}
                          onRemove={() => removeArrayItem(sec.key, i)}>
                          {sec.fields.map((f, fi) => (
                            <Ed key={f} label={sec.labels[fi]} value={fmt(item[f]) === "—" ? "" : String(item[f])}
                              multiline={f === "description"} className={f === "description" ? "sm:col-span-2" : ""}
                              onChange={v => updateArrayItem(sec.key, i, f, v)} />
                          ))}
                        </ProfileSectionCard>
                      );
                    })}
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
                          className="flex-1 px-2 py-1.5 border border-dvivid-border-light rounded text-sm focus:outline-none" />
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
                <section id="profile-analyzed-files">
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
            <div className="space-y-6">
              <section className="bg-white border border-dvivid-border border-l-4 border-l-dvivid-primary rounded-card p-5">
                <h3 className="text-sm font-semibold text-dvivid-text-primary mb-2">Executive Summary</h3>
                <p className="text-sm text-dvivid-text-secondary leading-relaxed">{brief.executiveSummary || "—"}</p>
              </section>

              <section>
                <h3 className="text-sm font-semibold text-dvivid-text-primary mb-2">Strengths</h3>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                  {(brief.strengths ?? []).map((s: any, i: number) => (
                    <div key={i} className={`border border-dvivid-success/30 bg-dvivid-success-light/30 rounded-card p-3.5 ${(brief.strengths?.length ?? 0) % 2 === 1 && i === (brief.strengths?.length ?? 0) - 1 ? "md:col-span-2" : ""}`}>
                      <p className="flex items-start gap-1.5 text-sm font-medium text-dvivid-text-primary">
                        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-dvivid-success" />{s.title}
                      </p>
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
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`inline-flex px-2.5 py-1 rounded-full text-[11px] font-medium ${INTAKE_STATUS_TONE[rec.status] ?? INTAKE_STATUS_TONE.DRAFT}`}>
                  {INTAKE_STATUS_LABEL[rec.status] ?? rec.status}
                  {(rec.status === "SUBMITTED" || rec.status === "SOP_READY") && rec.submittedAt && ` on ${new Date(rec.submittedAt).toLocaleDateString()}`}
                </span>
                {intakeLive && rec.intakeExpiresAt && (
                  <span className="text-[11px] text-dvivid-text-muted">link valid until {new Date(rec.intakeExpiresAt).toLocaleDateString()}</span>
                )}
                <span className="text-[11px] text-dvivid-text-secondary">
                  {questions.filter((q: any) => q.required).length} of {questions.length} marked required for a strong SOP — adjust anytime before sending
                </span>
                {(rec.status === "SUBMITTED" || rec.status === "SOP_READY") && (
                  <SecondaryButton onClick={() => lifecycle("REOPEN")} disabled={shareBusy}>Reopen for Student</SecondaryButton>
                )}
              </div>
              {questions.map((q: any, i: number) => (
                <QuestionCard key={q.id} q={q} index={i} total={questions.length}
                  answer={answersByQid.get(q.id)}
                  editing={editingQ === q.id}
                  onToggleEdit={() => setEditingQ(editingQ === q.id ? null : q.id)}
                  onChange={(f, v) => updateQuestion(i, f, v)}
                  onMove={dir => moveQ(i, dir)}
                  onDelete={() => setP(r => { r.questions = r.questions.filter((_: any, j: number) => j !== i); return r; })} />
              ))}

              <div className="flex gap-2">
                <input value={newQ} onChange={e => setNewQ(e.target.value)} placeholder="Add a custom question…"
                  className="flex-1 px-3 py-2 border border-dvivid-border rounded-input text-sm focus:outline-none focus:shadow-focus" />
                <SecondaryButton onClick={() => {
                  if (!newQ.trim()) return;
                  const qid = crypto.randomUUID();
                  setP(r => { r.questions = [...r.questions, { id: qid, prompt: newQ.trim(), helperText: null, category: "Custom", source: "counselor", required: false }]; return r; });
                  setNewQ("");
                  setEditingQ(qid);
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
            <div className="space-y-4">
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
        </div>
      </div>

      {/* ================= Delete confirmation ================= */}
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

      {/* ================= Share Student Questionnaire ================= */}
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
