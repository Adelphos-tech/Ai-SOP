// ============================================================
// Smart Profiler — autopilot state (client-safe, no server deps)
// ============================================================
// Lives in profile_json.autopilot — absent on rows created before
// autopilot, so every reader derives a sensible state from status.

export type AutopilotState = "draft" | "waiting_student" | "awaiting_followup" | "ready_for_sop" | "sop_ready" | "revoked";
export type GapStatusValue =
  | "resolved_by_answer" | "needs_followup" | "needs_document"
  | "counselor_check" | "unavailable_write_around";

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
  status: "sent" | "failed" | "not_configured";
  to: string | null;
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

export interface AutopilotData {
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
  if (rec.status === "DRAFT") return "draft";
  if (rec.status === "SUBMITTED") return "ready_for_sop";
  if (rec.status === "AWAITING_STUDENT") return a.autopilotState === "awaiting_followup" ? "awaiting_followup" : "waiting_student";
  return "draft";
}

export const AUTOPILOT_PILL: Record<AutopilotState, { label: string; tone: string } | null> = {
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
};
