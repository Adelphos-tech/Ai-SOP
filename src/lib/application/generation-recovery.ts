// ============================================================
// GENERATION RECOVERY — restart/orphan resume
// ============================================================
// When the process restarts mid-generation (PM2 deploy, crash), the
// generation_runs row stays RUNNING but nothing is executing it.
//
// Recovery = re-invoke the SAME pipeline for the same run id:
// - completed stages reuse their persisted provider responses via
//   stage fingerprint (no model re-call, no double billing)
// - the interrupted stage resumes polling its provider_response_id
// - the checkpoint lock's stale-PID path handles the dead process
//
// A run is only recovered when its heartbeat is older than
// ORPHAN_GRACE_MS AND no live in-process execution exists — a live
// pipeline writes a heartbeat every ~8s.
// ============================================================

import {
  getActiveRuns,
  GenerationRun,
  MAX_RUN_RECOVERIES,
  failRun,
} from "./generation-lifecycle";
import { releaseDocumentGeneration } from "./application-repository";
import { isGenerationLive } from "./generation-registry";
import { generateApplicationDocument } from "./generation-service";
import { emitEvent } from "../observability/events";

const ORPHAN_GRACE_MS = 15_000;

/** Heartbeat older than this with an exhausted recovery budget = the
 *  job is dead for good. 15 min comfortably exceeds the stage SLA
 *  window plus normal recovery latency, so a live run is never reaped. */
export const STALE_RUN_REAP_MS = 15 * 60 * 1000;

function heartbeatAgeMs(run: GenerationRun): number {
  const hb = run.lastHeartbeatAt || run.generationStartedAt;
  if (!hb) return Infinity;
  return Date.now() - new Date(hb).getTime();
}

export function isOrphanedRun(run: GenerationRun): boolean {
  if (isGenerationLive(run.documentId)) return false;
  return heartbeatAgeMs(run) > ORPHAN_GRACE_MS;
}

/**
 * A stale run may only be reaped once its recovery budget is spent —
 * fresh orphans are resumed, never failed. claimRunForResume has no
 * recovery cap, so without this a run whose resume keeps dying would
 * loop QUEUED/RECOVERING forever and pin the document at GENERATING.
 */
export function shouldReapStaleRun(run: GenerationRun, now = Date.now()): boolean {
  if (isGenerationLive(run.documentId)) return false;
  if (run.status !== "RUNNING") return false;
  if (run.recoveryCount < MAX_RUN_RECOVERIES) return false;
  const hb = run.lastHeartbeatAt || run.generationStartedAt;
  if (!hb) return false;
  return now - new Date(hb).getTime() > STALE_RUN_REAP_MS;
}

async function reapStaleRun(run: GenerationRun, via: string): Promise<void> {
  const failed = await failRun(run.id, "GENERATION_INTERRUPTED");
  if (failed) {
    await releaseDocumentGeneration(run.documentId, run.id, "FAILED").catch(() => false);
  }
  emitEvent(failed ? "generation_run_reaped" : "generation_run_reap_skipped", {
    generationId: run.id,
    generationRunId: run.id,
    documentId: run.documentId,
    attemptSeq: run.attemptSeq,
    recoveryCount: run.recoveryCount,
    stage: run.currentStage,
    via,
  }, failed ? "warn" : "error");
}

function resumeRun(run: GenerationRun, via: "startup_scan" | "status_endpoint"): void {
  emitEvent("generation_recovery_entered", {
    generationId: run.id,
    generationRunId: run.id,
    documentId: run.documentId,
    attemptSeq: run.attemptSeq,
    recoveryCount: run.recoveryCount,
    stage: run.currentStage,
    providerResponseId: run.providerResponseId,
    status: run.status,
    via,
  });
  generateApplicationDocument({
    studentId: run.studentId,
    applicationId: run.applicationId,
    documentId: run.documentId,
    resumeRunId: run.id,
    requestId: `recovery-${run.id.slice(0, 8)}`,
  }).then((result) => {
    // Recovery is only "completed" when the service actually
    // regenerated — rejected/superseded claims are evidence too.
    if (!result.ok && result.status !== 409) {
      emitEvent("generation_recovery_failed", {
        generationId: run.id,
        generationRunId: run.id,
        documentId: run.documentId,
        attemptSeq: run.attemptSeq,
        recoveryCount: run.recoveryCount,
        status: result.status,
        detail: typeof result.body?.error === "string" ? result.body.error : "recovery request failed",
        via,
      }, "error");
    }
  }).catch((e) => {
    emitEvent("generation_recovery_failed", {
      generationId: run.id,
      generationRunId: run.id,
      documentId: run.documentId,
      attemptSeq: run.attemptSeq,
      recoveryCount: run.recoveryCount,
      detail: e instanceof Error ? e.message : String(e),
      via,
    }, "error");
  });
}

/** Startup scan — recover every orphaned active run. */
export async function recoverInterruptedGenerations(): Promise<void> {
  try {
    const runs = await getActiveRuns();
    for (const run of runs) {
      if (shouldReapStaleRun(run)) {
        await reapStaleRun(run, "startup_scan");
      } else if (isOrphanedRun(run)) {
        resumeRun(run, "startup_scan");
      }
    }
  } catch (e) {
    emitEvent("generation_recovery_scan_failed", {
      detail: e instanceof Error ? e.message : String(e),
    }, "error");
  }
}

/** Endpoint-driven recovery — resume one orphaned run if needed. */
export function maybeRecoverRun(run: GenerationRun): void {
  if (shouldReapStaleRun(run)) {
    reapStaleRun(run, "status_endpoint").catch(() => {});
    return;
  }
  if (!isOrphanedRun(run)) return;
  resumeRun(run, "status_endpoint");
}
