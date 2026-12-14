"use client";

import { Check, FileUp, Link2, MessagesSquare, PenLine } from "lucide-react";
import type { AutopilotState, DeliveryData } from "@/lib/profiler/autopilot-state";

export type StepperStep = "docs" | "link" | "followup" | "sop";

type StepStatus = "done" | "active" | "pending" | "error" | "busy";

const isWaDone = (s?: string) => s === "sent" || s === "opened_whatsapp";

function statusFor(step: StepperStep, state: AutopilotState, delivery?: DeliveryData): StepStatus {
  const sent = isWaDone(delivery?.whatsapp?.status) || delivery?.email?.status === "sent";
  switch (step) {
    case "docs":
      if (state === "awaiting_initial_uploads") return "active";
      if (state === "analyzing_uploads") return "busy";
      if (state === "analysis_failed") return "error";
      if (state === "revoked") return "done";
      return "done"; // draft & later — docs already analyzed
    case "link":
      if (state === "awaiting_initial_uploads" || state === "analyzing_uploads" || state === "analysis_failed") return "pending";
      if (state === "draft" || state === "waiting_student") return sent ? "done" : "active";
      return "done";
    case "followup":
      if (state === "awaiting_followup") return "active";
      if (state === "ready_for_sop" || state === "sop_ready") return "done";
      return "pending";
    case "sop":
      if (state === "ready_for_sop") return "active";
      if (state === "sop_ready") return "done";
      return "pending";
  }
}

const STEPS: { key: StepperStep; label: string; Icon: typeof FileUp }[] = [
  { key: "docs", label: "Docs", Icon: FileUp },
  { key: "link", label: "Student Link", Icon: Link2 },
  { key: "followup", label: "AI Follow-Up", Icon: MessagesSquare },
  { key: "sop", label: "Generate SOP", Icon: PenLine },
];

function Dot({ status }: { status: StepStatus }) {
  const base = "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2 transition-colors";
  if (status === "done") return <span className={`${base} border-dvivid-success bg-dvivid-success text-white`}><Check className="h-3.5 w-3.5" strokeWidth={3} /></span>;
  if (status === "busy") return <span className={`${base} border-indigo-400 bg-indigo-50 text-indigo-600`}><span className="h-2.5 w-2.5 rounded-full bg-indigo-500 animate-ping" /></span>;
  if (status === "active") return <span className={`${base} border-dvivid-primary bg-dvivid-primary text-white`}><span className="h-1.5 w-1.5 rounded-full bg-white" /></span>;
  if (status === "error") return <span className={`${base} border-dvivid-error bg-dvivid-error-light/60 text-dvivid-error`}><span className="text-[10px] font-bold leading-none">!</span></span>;
  return <span className={`${base} border-dvivid-border bg-white`} />;
}

/** Slim 4-step horizontal progress bar — replaces the tall autopilot banner at the top. */
export default function ProfilerStepper({ state, delivery, onStepClick }: {
  state: AutopilotState;
  delivery?: DeliveryData;
  onStepClick?: (step: StepperStep) => void;
}) {
  const sentLabel = isWaDone(delivery?.whatsapp?.status);
  return (
    <nav aria-label="Application progress" className="mb-4">
      <ol className="flex items-center">
        {STEPS.map((s, i) => {
          const status = statusFor(s.key, state, delivery);
          const label = s.key === "link" && status === "done" && sentLabel ? "Sent ✓" : s.label;
          const textCls = status === "active" ? "text-dvivid-primary font-semibold"
            : status === "busy" ? "text-indigo-700 font-semibold"
            : status === "error" ? "text-dvivid-error font-semibold"
            : status === "done" ? "text-dvivid-text-secondary"
            : "text-dvivid-text-muted";
          return (
            <li key={s.key} className={`flex items-center ${i < STEPS.length - 1 ? "flex-1" : ""}`}>
              <button type="button" onClick={() => onStepClick?.(s.key)}
                className="group flex items-center gap-2 rounded px-1 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-dvivid-primary/40">
                <Dot status={status} />
                <span className={`flex items-center gap-1.5 text-xs sm:text-sm ${textCls} group-hover:text-dvivid-primary`}>
                  <s.Icon className="hidden sm:block h-3.5 w-3.5" />{label}
                </span>
              </button>
              {i < STEPS.length - 1 && (
                <span aria-hidden className={`mx-2 h-px flex-1 ${status === "done" ? "bg-dvivid-success/60" : "bg-dvivid-border"}`} />
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
