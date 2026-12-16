// ============================================================
// Smart Profiler — autopilot state (client-safe, no server deps)
// ============================================================
// Lives in profile_json.autopilot — absent on rows created before
// autopilot, so every reader derives a sensible state from status.

export type AutopilotState =
  | "awaiting_initial_uploads" | "analyzing_uploads" | "analysis_failed"
  | "draft" | "waiting_student" | "awaiting_followup" | "ready_for_sop" | "sop_ready" | "revoked";

/** Student-first flow: Link 1 collects documents, the AI analyzes, Link 2 collects answers. */
export interface InitialUploadData {
  status: "awaiting" | "analyzing" | "analyzed" | "failed";
  /** Who uploaded the batch — "student" (Link 1) or "counselor" (desk upload). */
  source?: "student" | "counselor";
  fileCount?: number;
  /** File names/sizes the student sent (bytes are never persisted). */
  files?: { name: string; size: number }[];
  submittedAt?: string | null;
  analyzedAt?: string | null;
  /** Plain-English reason when status is "failed". */
  error?: string | null;
  /** When the current analysis run started — drives the elapsed display. */
  analysisStartedAt?: string | null;
  /** Live progress persisted while a run is in flight (null once finished). */
  progress?: { phase: "reading" | "synthesizing"; filesDone: number; filesTotal: number } | null;
}
export type GapStatusValue =
  | "resolved_by_answer" | "needs_followup" | "needs_document"
  | "counselor_check" | "unavailable_write_around" | "verified_by_upload";

export interface FollowUpQuestion {
  id: string;
  prompt: string;
  hint: string | null;
  category: string;
  targetsGapTitle: string | null;
  required: true;
}

export interface GapStatus { title: string; status: GapStatusValue; note: string | null }

export interface WhatsAppDelivery {
  /** opened_whatsapp = wa.me link opened on the counselor's device (no API). */
  status: "sent" | "failed" | "not_configured" | "opened_whatsapp";
  to: string | null;
  /** Counselor's own WhatsApp number (wa.me mode). */
  from?: string | null;
  provider: string | null;
  messageId: string | null;
  sentAt: string | null;
  lastReminderAt: string | null;
  reminderCount: number;
  lastAttemptAt?: string | null;
  error?: string | null;
}
export interface EmailDelivery {
  status: "sent" | "failed" | "not_configured";
  to: string | null;
  sentAt: string | null;
  lastReminderAt?: string | null;
  error?: string | null;
}
export interface DeliveryData { whatsapp?: WhatsAppDelivery; email?: EmailDelivery }

export interface RequestedDocumentState {
  id: string;
  label: string;
  reason: string;
  required: false;
  targetsGapTitle: string | null;
  status: "pending" | "processing" | "uploaded" | "unavailable" | "failed";
  note?: string | null;
  fileName?: string | null;
  updatedAt?: string | null;
  error?: string | null;
}

export interface AutopilotData {
  /** Link 1 — the student's initial document upload (student-first flow). */
  initialUpload?: InitialUploadData;
  /** Official documents the student is asked to upload on the intake link (Commit 3). */
  requestedDocuments?: RequestedDocumentState[];
  /** Counselor send-outs of the intake link (Commit 2). */
  delivery?: DeliveryData;
  autopilotState?: AutopilotState;
  /** 0 = Round 1 only; 1 = a follow-up round was asked. Never exceeds 1. */
  followUpRound?: 0 | 1;
  followUpQuestions?: FollowUpQuestion[];
  gapStatuses?: GapStatus[];
  /** Set once the AI gate has run (or failed open) — no further AI calls from this link. */
  evaluatedAt?: string | null;
  evaluation?: "passed" | "followup" | "failed_open" | "skipped_already_evaluated" | null;
  completedAt?: string | null;
}

export function readAutopilot(rec: { profile?: any }): AutopilotData {
  const a = rec?.profile?.autopilot;
  return a && typeof a === "object" ? a : {};
}

/** Effective state for the UI — derived from status for rows created before autopilot. */
export function autopilotStateFor(rec: { status: string; profile?: any }): AutopilotState {
  const a = readAutopilot(rec);
  if (rec.status === "SOP_READY") return "sop_ready";
  if (rec.status === "REVOKED") return "revoked";
  if (rec.status === "DRAFT") {
    // Counselor-upload shells stay DRAFT while the background analysis runs —
    // surface the transient analyzing/failed states so the UI can react.
    const s = a.autopilotState;
    if (s === "analyzing_uploads" || s === "analysis_failed") return s;
    return "draft";
  }
  if (rec.status === "SUBMITTED") return "ready_for_sop";
  if (rec.status === "AWAITING_STUDENT") {
    const s = a.autopilotState;
    if (s === "awaiting_followup" || s === "awaiting_initial_uploads" || s === "analyzing_uploads" || s === "analysis_failed") return s;
    return "waiting_student";
  }
  return "draft";
}

export const AUTOPILOT_PILL: Record<AutopilotState, { label: string; tone: string } | null> = {
  awaiting_initial_uploads: { label: "Waiting for Docs", tone: "bg-indigo-100 text-indigo-700" },
  analyzing_uploads: { label: "Analyzing Docs", tone: "bg-indigo-100 text-indigo-700" },
  analysis_failed: { label: "Analysis Failed", tone: "bg-dvivid-error-light/60 text-dvivid-error" },
  draft: null,
  waiting_student: { label: "Waiting on Student", tone: "bg-dvivid-warning-light text-dvivid-warning" },
  awaiting_followup: { label: "AI Follow-Up", tone: "bg-orange-100 text-orange-700" },
  ready_for_sop: { label: "Ready for SOP", tone: "bg-dvivid-success-light text-dvivid-success" },
  sop_ready: { label: "SOP Ready", tone: "bg-dvivid-primary-light text-dvivid-primary" },
  revoked: null,
};

export const GAP_STATUS_LABEL: Record<GapStatusValue, { label: string; tone: string }> = {
  resolved_by_answer: { label: "Resolved by Student", tone: "bg-dvivid-success-light text-dvivid-success" },
  needs_followup: { label: "Follow-Up Asked", tone: "bg-orange-100 text-orange-700" },
  needs_document: { label: "Missing Document", tone: "bg-dvivid-error-light/60 text-dvivid-error" },
  counselor_check: { label: "Counselor Check", tone: "bg-dvivid-surface-alt text-dvivid-text-secondary" },
  unavailable_write_around: { label: "Not Available — AI Will Write Around It", tone: "bg-dvivid-surface-alt text-dvivid-text-secondary" },
  verified_by_upload: { label: "Verified by Student Upload", tone: "bg-dvivid-success-light text-dvivid-success" },
};

/** Statuses set by the student's own actions — an AI re-evaluation never downgrades them. */
export const STICKY_GAP_STATUSES: GapStatusValue[] = ["verified_by_upload", "unavailable_write_around"];

export function mergeGapStatuses(prev: GapStatus[] | undefined, next: GapStatus[]): GapStatus[] {
  const sticky = new Map((prev ?? []).filter(g => STICKY_GAP_STATUSES.includes(g.status)).map(g => [g.title.toLowerCase(), g]));
  // verified_by_upload always wins; "unavailable" yields only to a real answer.
  const out = next.map(g => {
    const p = sticky.get(g.title.toLowerCase());
    if (!p) return g;
    return p.status === "unavailable_write_around" && g.status === "resolved_by_answer" ? g : p;
  });
  for (const [k, g] of sticky) if (!out.some(o => o.title.toLowerCase() === k)) out.push(g);
  return out;
}

/** Set one gap's status (adding it when absent) — case-insensitive title match. */
export function setGapStatus(list: GapStatus[] | undefined, title: string, status: GapStatusValue, note: string | null = null): GapStatus[] {
  const key = title.trim().toLowerCase();
  const arr = [...(list ?? [])];
  const i = arr.findIndex(g => g.title.trim().toLowerCase() === key);
  if (i >= 0) arr[i] = { ...arr[i], status, note: note ?? arr[i].note };
  else arr.push({ title: title.trim(), status, note });
  return arr;
}
