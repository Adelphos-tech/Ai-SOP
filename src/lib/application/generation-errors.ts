/**
 * @file generation-errors.ts
 * Central generation-failure classification. Single source of truth for:
 *   raw internal error → failure class → stable client code → friendly
 *   message → recommended action → recovery policy.
 *
 * The frontend/status endpoint must NEVER surface raw strings like
 * "STAGE_TIMEOUT:factReviewer", "invalid_enum_value", or provider 4xx/5xx
 * bodies — everything normalizes through here.
 *
 * COPY STANDARD for every userMessage — always three beats, in order:
 *   1. What happened        — one plain sentence, no jargon
 *   2. Their work is safe   — what was saved, if anything
 *   3. What to do now       — exactly one concrete action
 */

export type GenerationFailureClass =
  | "TRANSIENT_PROVIDER"      // provider hiccup — safe to retry/resume
  | "TECHNICAL_RECOVERABLE"   // pipeline-internal, resumable from checkpoint
  | "TECHNICAL_FATAL"         // cannot self-recover
  | "DATA_MISSING"            // genuinely missing applicant information
  | "CONTENT_WARNING"         // produced draft has content flags
  | "QUALITY_WARNING"         // quality advisories — draft exists
  | "COMPLIANCE_WARNING"      // word/page/format advisories — draft exists
  | "USER_ACTION_REQUIRED"    // consultant must act (e.g. conflict, blocked)
  | "INTERNAL";               // pipeline invariant bug — generic message

/** What the UI should offer the user to do next. */
export type GenerationErrorAction =
  | "retry"            // show "Try Again" — resumes from last saved step
  | "complete_fields"  // link to the missing-information intake page
  | "contact_admin"    // only an administrator can unblock this
  | "none";            // informational — no action needed

export interface NormalizedGenerationError {
  /** Stable client code — the ONLY code the UI should branch on. */
  code: string;
  class: GenerationFailureClass;
  /** Consultant-facing copy — no stage names, no provider jargon. */
  userMessage: string;
  /** The single next step the UI should present. */
  action: GenerationErrorAction;
  /** A retry/resume can plausibly succeed. */
  recoverable: boolean;
  /** A provider response may still be running — hold for auto-resume. */
  resumable: boolean;
}

const DEFAULT: NormalizedGenerationError = {
  code: "GENERATION_INTERNAL_ERROR",
  class: "INTERNAL",
  action: "retry",
  userMessage: "Something went wrong on our side while writing the document. Your completed work is saved — click Try Again to continue from the last successful step.",
  recoverable: true,
  resumable: false,
};

interface Rule {
  match: RegExp;
  out: Partial<NormalizedGenerationError> & Pick<NormalizedGenerationError, "code" | "userMessage">;
}

const RULES: Rule[] = [
  // --- resumable provider slowness -------------------------------------
  {
    match: /^STAGE_TIMEOUT/,
    out: {
      code: "GENERATION_PROVIDER_DELAY",
      class: "TRANSIENT_PROVIDER",
      action: "retry",
      userMessage: "The AI service is taking longer than expected. Your completed steps are saved — D-Vivid will keep trying to recover automatically, or you can click Try Again.",
      recoverable: true,
      resumable: true, // provider response may still be in_progress
    },
  },
  {
    match: /^GENERATION_INTERRUPTED/,
    out: {
      code: "GENERATION_INTERRUPTED",
      class: "TECHNICAL_RECOVERABLE",
      action: "retry",
      userMessage: "Generation appears to have been interrupted — for example by a restart or a timeout. Your completed steps are saved — click Try Again to run it again.",
      recoverable: true,
      resumable: false,
    },
  },
  {
    match: /^GENERATION_TIME_LIMIT/,
    out: {
      code: "GENERATION_TIME_LIMIT",
      class: "TECHNICAL_RECOVERABLE",
      action: "retry",
      userMessage: "Generation ran out of time before finishing. Your completed steps are saved — click Try Again to continue from where it stopped.",
      recoverable: true,
      resumable: false,
    },
  },

  // --- persistence / state safety --------------------------------------
  // A CORE_STATE write failed — generation halted on purpose so no
  // second paid provider request can be created blindly. Resumable:
  // recovery re-reads durable state instead of re-creating work.
  {
    match: /^GENERATION_STATE_PERSISTENCE_FAILED/,
    out: {
      code: "GENERATION_STATE_PERSISTENCE_FAILED",
      class: "TECHNICAL_RECOVERABLE",
      action: "retry",
      userMessage: "Generation paused because your progress could not be saved safely. Nothing is lost — click Try Again to continue without repeating completed steps.",
      recoverable: true,
      resumable: true,
    },
  },
  {
    match: /^GENERATION_CHECKPOINT_PERSISTENCE_FAILED/,
    out: {
      code: "GENERATION_CHECKPOINT_PERSISTENCE_FAILED",
      class: "TECHNICAL_RECOVERABLE",
      action: "retry",
      userMessage: "Generation paused because a completed step could not be saved. Nothing is lost — click Try Again to continue without repeating completed steps.",
      recoverable: true,
      resumable: true,
    },
  },
  {
    match: /SCHEMA_MIGRATION_REQUIRED/,
    out: {
      code: "SCHEMA_MIGRATION_REQUIRED",
      class: "INTERNAL",
      action: "contact_admin",
      userMessage: "Generation is temporarily unavailable while the system is being updated. Please try again later — if it continues, contact your administrator.",
      recoverable: false,
      resumable: false,
    },
  },
  {
    match: /RUN_SUPERSEDED|GENERATION_SUPERSEDED|SUPERSEDED_BY_NEWER_RUN|GenerationSupersededError/,
    out: {
      code: "GENERATION_SUPERSEDED",
      class: "USER_ACTION_REQUIRED",
      action: "none",
      userMessage: "A newer generation has replaced this one. Refresh the page to see the latest result.",
      recoverable: false,
      resumable: false,
    },
  },
  {
    match: /GENERATION_NOT_RESUMABLE/,
    out: {
      code: "GENERATION_NOT_RESUMABLE",
      class: "USER_ACTION_REQUIRED",
      action: "retry",
      userMessage: "This generation is no longer active — it was cancelled, completed, or replaced. You can start a new one.",
      recoverable: false,
      resumable: false,
    },
  },

  // --- transient provider / transport ----------------------------------
  {
    match: /^PROVIDER_INVALID_REQUEST/,
    out: {
      code: "PROVIDER_INVALID_REQUEST",
      class: "INTERNAL",
      action: "retry",
      userMessage: "Something went wrong on our side while writing the document. Your completed work is saved — click Try Again to continue from the last successful step.",
      recoverable: true,
      resumable: false,
    },
  },
  {
    match: /^PROVIDER_QUOTA/,
    out: {
      code: "PROVIDER_QUOTA",
      class: "TECHNICAL_FATAL",
      action: "contact_admin",
      userMessage: "The AI service quota is used up, so generation cannot run right now. Please contact your administrator to restore it.",
      recoverable: false,
      resumable: false,
    },
  },
  {
    match: /^PROVIDER_(RATE_LIMIT|429)/,
    out: {
      code: "GENERATION_PROVIDER_DELAY",
      class: "TRANSIENT_PROVIDER",
      action: "retry",
      userMessage: "The AI service is busy right now. Your completed steps are saved — wait a few minutes, then click Try Again to continue where it stopped.",
      recoverable: true,
      resumable: false,
    },
  },
  {
    match: /^PROVIDER_(FAILED|POLL_FAILED|EMPTY_OUTPUT|SERVER_ERROR|NETWORK_ERROR|5\d\d)/,
    out: {
      code: "GENERATION_PROVIDER_DELAY",
      class: "TRANSIENT_PROVIDER",
      action: "retry",
      userMessage: "The AI service is temporarily unavailable. Your completed steps are saved — wait a moment, then click Try Again to continue where it stopped.",
      recoverable: true,
      resumable: false,
    },
  },
  {
    match: /PROVIDER_(MAX_OUTPUT_TOKENS|INCOMPLETE)|Provider incomplete/i,
    out: {
      code: "GENERATION_PROVIDER_TRUNCATED",
      class: "TECHNICAL_RECOVERABLE",
      action: "retry",
      userMessage: "The AI response ended before it finished. Your completed steps are saved — click Try Again to continue where it stopped.",
      recoverable: true,
      resumable: false,
    },
  },
  {
    match: /PROVIDER_CONTENT_FILTER/,
    out: {
      code: "GENERATION_CONTENT_FILTERED",
      class: "USER_ACTION_REQUIRED",
      action: "complete_fields",
      userMessage: "The AI provider's safety filter blocked part of this document. Review the applicant information, adjust anything sensitive, and try again.",
      recoverable: false,
      resumable: false,
    },
  },

  // --- model output contract deviations --------------------------------
  {
    match: /CONTENT_JSON_INVALID|CONTENT_SCHEMA_INVALID|AI_STAGE_SCHEMA_INVALID|EMPTY_CONTENT|FINALIZER_METADATA_INCOMPLETE/,
    out: {
      code: "GENERATION_STAGE_RECOVERY_REQUIRED",
      class: "TECHNICAL_RECOVERABLE",
      action: "retry",
      userMessage: "A processing step produced an unexpected result. Your completed steps are saved — click Try Again to continue where it stopped.",
      recoverable: true,
      resumable: false,
    },
  },

  // --- internal invariants — never name the check to the consultant ----
  {
    match: /STAGE_ORDER_VIOLATION|CHECKPOINT_INTEGRITY|STALE_CHECKPOINT|TECHNICAL_RETRY_LIMIT|RUN_NOT_ACTIVE|ATTEMPT_LOCKED|USAGE_RECORD_MISMATCH|INVALID_USAGE_RECORD|MULTIPLE_USAGE_RECORDS|LATE_USAGE_CALLBACK|INCOMPLETE_STAGE_CHAIN/,
    out: {
      code: "GENERATION_INTERNAL_ERROR",
      class: "INTERNAL",
      action: "retry",
      userMessage: "Something went wrong on our side while writing the document. Your completed work is saved — click Try Again to continue from the last successful step.",
      recoverable: true,
      resumable: false,
    },
  },

  // --- domain / data ----------------------------------------------------
  {
    match: /MISSING_REQUIRED_STUDENT_INFORMATION|GENERATION_BLOCKED|GENERATION_CONTRACT_REQUIRED/,
    out: {
      code: "GENERATION_INPUT_INCOMPLETE",
      class: "DATA_MISSING",
      action: "complete_fields",
      userMessage: "Some required applicant information is missing, so the document can't be written yet. Complete the flagged fields and try again.",
      recoverable: false,
      resumable: false,
    },
  },
  {
    match: /GENERATION_ALREADY_IN_PROGRESS|generation_lock_conflict/,
    out: {
      code: "GENERATION_ALREADY_IN_PROGRESS",
      class: "USER_ACTION_REQUIRED",
      action: "none",
      userMessage: "A generation is already running for this document. You can watch its progress or wait for it to finish.",
      recoverable: false,
      resumable: false,
    },
  },
  {
    match: /FACT_REVIEWER_OUTPUT_INVALID/,
    out: {
      code: "GENERATION_STAGE_RECOVERY_REQUIRED",
      class: "TECHNICAL_RECOVERABLE",
      action: "retry",
      userMessage: "The final check produced an unexpected result. Your completed steps are saved — click Try Again to continue where it stopped.",
      recoverable: true,
      resumable: false,
    },
  },
  {
    match: /GENERATION_CANCELLED/,
    out: {
      code: "GENERATION_CANCELLED",
      class: "USER_ACTION_REQUIRED",
      action: "none",
      userMessage: "Generation was cancelled. No draft was saved — you can start a new one whenever you're ready.",
      recoverable: false,
      resumable: false,
    },
  },
];

/** Classify a raw internal error string/code into a normalized error. */
export function classifyGenerationError(raw: string | undefined | null): NormalizedGenerationError {
  const msg = raw || "";
  for (const rule of RULES) {
    if (rule.match.test(msg)) return { ...DEFAULT, ...rule.out, code: rule.out.code };
  }
  return { ...DEFAULT };
}
