// ============================================================
// Smart Profiler — shared profile deletion.
// Used by DELETE /api/profiler/profiles/[id] and the admin
// student-database route. Deleting the row also retires the
// intake token (it lives on the row) and every background job
// bails safely on the missing record — no orphans are left.
// ============================================================
import { deleteProfilerProfile } from "./profiler-store";
import { isStudentMergeRunning } from "./student-upload";
import { isInitialAnalysisRunning } from "./initial-analysis";

/** True while any background merge/analysis job is active for the profile. */
export function profilerWorkInFlight(profileId: string): boolean {
  return isStudentMergeRunning(profileId) || isInitialAnalysisRunning(profileId);
}

export type ProfileDeleteResult = "deleted" | "not_found" | "in_flight";

/**
 * Deletes the profile row. Returns "in_flight" when background work is
 * active and `force` wasn't set — callers turn that into a 409.
 */
export async function deleteStudentProfile(id: string, opts: { force?: boolean } = {}): Promise<ProfileDeleteResult> {
  if (!opts.force && profilerWorkInFlight(id)) return "in_flight";
  const ok = await deleteProfilerProfile(id);
  return ok ? "deleted" : "not_found";
}
