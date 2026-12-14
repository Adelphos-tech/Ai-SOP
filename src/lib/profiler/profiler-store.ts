// ============================================================
// Smart Profiler — persistence (Phase 1)
// ============================================================
// Strictly additive: profiler_profiles only. Columns are sized for
// Phase 2 (shareable intake link, answers, generated SOP) so no
// future ALTER is required.

import { randomUUID } from "crypto";
import { recalibrateIfAuto } from "./ielts-calibration";
import { autopilotStateFor, readAutopilot, type AutopilotState } from "./autopilot-state";
import { getDbPool } from "../application/db";
import type { EnglishCalibration } from "./ielts-calibration";

export type ProfilerStatus = "DRAFT" | "AWAITING_STUDENT" | "SUBMITTED" | "SOP_READY" | "REVOKED";

export const PROFILER_PROFILES_SQL = `
CREATE TABLE IF NOT EXISTS profiler_profiles (
  id VARCHAR(36) PRIMARY KEY,
  created_by_consultant_id VARCHAR(36) NOT NULL,
  candidate_name VARCHAR(255) NOT NULL,
  target_university VARCHAR(255) DEFAULT NULL,
  target_program VARCHAR(255) DEFAULT NULL,
  degree_level VARCHAR(100) DEFAULT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'DRAFT',
  profile_json JSON NOT NULL,
  brief_json JSON NOT NULL,
  english_calibration_json JSON NOT NULL,
  questions_json JSON NOT NULL,
  intake_token VARCHAR(128) UNIQUE DEFAULT NULL,
  intake_expires_at DATETIME DEFAULT NULL,
  answers_json JSON DEFAULT NULL,
  submitted_at DATETIME DEFAULT NULL,
  sop_text LONGTEXT DEFAULT NULL,
  sop_meta_json JSON DEFAULT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT NOW(3),
  updated_at DATETIME(3) NOT NULL DEFAULT NOW(3) ON UPDATE NOW(3),
  INDEX idx_profiler_creator (created_by_consultant_id),
  INDEX idx_profiler_status (status),
  INDEX idx_profiler_name (candidate_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
`;

/**
 * The analysis queue registers its liveness check here (profiler-store can't
 * import initial-analysis — circular). Until registration, assume nothing is
 * running so stale reads still settle correctly.
 */
let isAnalysisRunning: (profileId: string) => boolean = () => false;
export function registerAnalysisRunningGuard(fn: (profileId: string) => boolean): void {
  isAnalysisRunning = fn;
}

/**
 * If a profile is parked in "analyzing_uploads" but no analysis job is alive
 * in this process and the row is older than the queue window, the server must
 * have restarted mid-run — demote it to "analysis_failed" once so the counselor
 * sees the Retry path instead of an "Analyzing Docs" pill that never resolves.
 */
const STALE_ANALYZING_MS = 90_000;
export async function settleStuckAnalysis(rec: ProfilerRecord): Promise<ProfilerRecord> {
  if (autopilotStateFor(rec) !== "analyzing_uploads") return rec;
  if (isAnalysisRunning(rec.id)) return rec;
  const updated = Date.parse(rec.updatedAt);
  if (Number.isFinite(updated) && Date.now() - updated < STALE_ANALYZING_MS) return rec;
  const ap = readAutopilot(rec);
  const profile = {
    ...(rec.profile ?? {}),
    autopilot: {
      ...ap,
      autopilotState: "analysis_failed",
      initialUpload: {
        ...(ap.initialUpload ?? { status: "awaiting" }),
        status: "failed",
        error: "The server restarted while analyzing — press Retry Analysis, or upload the documents yourself.",
      },
    },
  };
  try { await updateProfilerProfile(rec.id, { profile }); } catch { /* keep serving the in-memory demotion */ }
  return { ...rec, profile };
}

let _ensured: Promise<void> | null = null;
export function ensureProfilerTable(): Promise<void> {
  if (!_ensured) {
    _ensured = (async () => {
      const pool = getDbPool();
      await pool.execute(PROFILER_PROFILES_SQL);
    })().catch((e) => { _ensured = null; throw e; });
  }
  return _ensured;
}

// ---------- row <-> domain ----------

export interface SuggestedQuestion {
  id: string;
  prompt: string;
  helperText?: string | null;
  category: string;
  source: "ai" | "default" | "counselor";
  required: boolean;
}

export interface ProfilerRecord {
  id: string;
  createdByConsultantId: string;
  candidateName: string;
  targetUniversity: string | null;
  targetProgram: string | null;
  degreeLevel: string | null;
  status: ProfilerStatus;
  profile: any;
  brief: any;
  englishCalibration: EnglishCalibration;
  questions: SuggestedQuestion[];
  intakeToken: string | null;
  intakeExpiresAt: string | null;
  answers: any | null;
  submittedAt: string | null;
  sopText: string | null;
  sopMeta: any | null;
  createdAt: string;
  updatedAt: string;
}

const parseJson = (v: any) => (typeof v === "string" ? JSON.parse(v) : v);

function rowToRecord(r: any): ProfilerRecord {
  return {
    id: r.id,
    createdByConsultantId: r.created_by_consultant_id,
    candidateName: r.candidate_name,
    targetUniversity: r.target_university ?? null,
    targetProgram: r.target_program ?? null,
    degreeLevel: r.degree_level ?? null,
    status: r.status,
    profile: parseJson(r.profile_json),
    brief: parseJson(r.brief_json),
    englishCalibration: parseJson(r.english_calibration_json),
    questions: parseJson(r.questions_json),
    intakeToken: r.intake_token ?? null,
    intakeExpiresAt: r.intake_expires_at ?? null,
    answers: r.answers_json == null ? null : parseJson(r.answers_json),
    submittedAt: r.submitted_at ?? null,
    sopText: r.sop_text ?? null,
    sopMeta: r.sop_meta_json == null ? null : parseJson(r.sop_meta_json),
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
  };
}

// ---------- CRUD ----------

export async function createProfilerProfile(input: {
  createdByConsultantId: string;
  candidateName: string;
  targetUniversity?: string | null;
  targetProgram?: string | null;
  degreeLevel?: string | null;
  profile: any;
  brief: any;
  englishCalibration: EnglishCalibration;
  questions: SuggestedQuestion[];
}): Promise<ProfilerRecord> {
  await ensureProfilerTable();
  const pool = getDbPool();
  const id = randomUUID();
  await pool.execute(
    `INSERT INTO profiler_profiles
       (id, created_by_consultant_id, candidate_name, target_university,
        target_program, degree_level, status, profile_json, brief_json,
        english_calibration_json, questions_json)
     VALUES (?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?)`,
    [
      id, input.createdByConsultantId, input.candidateName,
      input.targetUniversity ?? null, input.targetProgram ?? null,
      input.degreeLevel ?? null,
      JSON.stringify(input.profile), JSON.stringify(input.brief),
      JSON.stringify(input.englishCalibration), JSON.stringify(input.questions),
    ],
  );
  return (await getProfilerProfile(id))!;
}

export interface ProfilerListItem {
  id: string;
  candidateName: string;
  targetProgram: string | null;
  status: ProfilerStatus;
  ieltsTier: string | null;
  autopilotState: AutopilotState;
  questionCount: number;
  updatedAt: string;
}

export async function listProfilerProfiles(search?: string): Promise<ProfilerListItem[]> {
  await ensureProfilerTable();
  const pool = getDbPool();
  const like = `%${(search ?? "").trim()}%`;
  const [rows] = await pool.execute(
    `SELECT id, candidate_name, target_program, status,
            english_calibration_json, questions_json, updated_at,
            JSON_UNQUOTE(JSON_EXTRACT(profile_json, '$.autopilot.autopilotState')) AS autopilot_state
       FROM profiler_profiles
      WHERE (? = '%%' OR candidate_name LIKE ?)
      ORDER BY updated_at DESC
      LIMIT 200`,
    [like, like],
  );
  const items = (rows as any[]).map((r) => {
    const cal = parseJson(r.english_calibration_json) as EnglishCalibration | null;
    const qs = parseJson(r.questions_json) as SuggestedQuestion[] | null;
    return {
      id: r.id,
      candidateName: r.candidate_name,
      targetProgram: r.target_program ?? null,
      status: r.status,
      ieltsTier: recalibrateIfAuto(cal)?.tier ?? null,
      autopilotState: autopilotStateFor({
        status: r.status,
        profile: { autopilot: { autopilotState: r.autopilot_state ?? (r.profile_json ? parseJson(r.profile_json)?.autopilot?.autopilotState : undefined) } },
      }),
      questionCount: Array.isArray(qs) ? qs.length : 0,
      updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    };
  });
  await Promise.all(items.map(async (item) => {
    if (item.autopilotState !== "analyzing_uploads") return;
    const settled = await getProfilerProfile(item.id);
    if (settled) item.autopilotState = autopilotStateFor(settled);
  }));
  return items;
}

export async function getProfilerProfile(id: string): Promise<ProfilerRecord | null> {
  await ensureProfilerTable();
  const pool = getDbPool();
  const [rows] = await pool.execute(
    `SELECT * FROM profiler_profiles WHERE id = ?`,
    [id],
  );
  const row = (rows as any[])[0];
  return row ? settleStuckAnalysis(rowToRecord(row)) : null;
}

export async function updateProfilerProfile(
  id: string,
  patch: {
    candidateName?: string;
    targetUniversity?: string | null;
    targetProgram?: string | null;
    degreeLevel?: string | null;
    profile?: any;
    brief?: any;
    englishCalibration?: EnglishCalibration;
    questions?: SuggestedQuestion[];
  },
): Promise<boolean> {
  await ensureProfilerTable();
  const pool = getDbPool();
  const cols: string[] = [];
  const params: any[] = [];
  if (patch.candidateName !== undefined) { cols.push("candidate_name = ?"); params.push(patch.candidateName); }
  if (patch.targetUniversity !== undefined) { cols.push("target_university = ?"); params.push(patch.targetUniversity); }
  if (patch.targetProgram !== undefined) { cols.push("target_program = ?"); params.push(patch.targetProgram); }
  if (patch.degreeLevel !== undefined) { cols.push("degree_level = ?"); params.push(patch.degreeLevel); }
  if (patch.profile !== undefined) { cols.push("profile_json = ?"); params.push(JSON.stringify(patch.profile)); }
  if (patch.brief !== undefined) { cols.push("brief_json = ?"); params.push(JSON.stringify(patch.brief)); }
  if (patch.englishCalibration !== undefined) { cols.push("english_calibration_json = ?"); params.push(JSON.stringify(patch.englishCalibration)); }
  if (patch.questions !== undefined) { cols.push("questions_json = ?"); params.push(JSON.stringify(patch.questions)); }
  if (!cols.length) return false;
  params.push(id);
  const [result] = await pool.execute(
    `UPDATE profiler_profiles SET ${cols.join(", ")} WHERE id = ?`,
    params,
  );
  return (result as any).affectedRows === 1;
}

/** Phase 2 — public intake lookup by shareable token. */
export async function getProfileByIntakeToken(token: string): Promise<ProfilerRecord | null> {
  await ensureProfilerTable();
  const pool = getDbPool();
  const [rows] = await pool.execute(
    `SELECT * FROM profiler_profiles WHERE intake_token = ?`,
    [token],
  );
  const row = (rows as any[])[0];
  return row ? rowToRecord(row) : null;
}

export type IntakeStatus = "AWAITING_STUDENT" | "SUBMITTED" | "SOP_READY" | "REVOKED";

/** Phase 2 — update intake link lifecycle, answers and generated SOP fields. */
export async function updateProfilerIntake(
  id: string,
  patch: {
    intakeToken?: string | null;
    intakeExpiresAt?: Date | null;
    status?: IntakeStatus;
    answers?: any | null;
    submittedAt?: Date | null;
    sopText?: string | null;
    sopMeta?: any | null;
  },
): Promise<boolean> {
  await ensureProfilerTable();
  const pool = getDbPool();
  const cols: string[] = [];
  const params: any[] = [];
  if (patch.intakeToken !== undefined) { cols.push("intake_token = ?"); params.push(patch.intakeToken); }
  if (patch.intakeExpiresAt !== undefined) { cols.push("intake_expires_at = ?"); params.push(patch.intakeExpiresAt); }
  if (patch.status !== undefined) { cols.push("status = ?"); params.push(patch.status); }
  if (patch.answers !== undefined) { cols.push("answers_json = ?"); params.push(patch.answers == null ? null : JSON.stringify(patch.answers)); }
  if (patch.submittedAt !== undefined) { cols.push("submitted_at = ?"); params.push(patch.submittedAt); }
  if (patch.sopText !== undefined) { cols.push("sop_text = ?"); params.push(patch.sopText); }
  if (patch.sopMeta !== undefined) { cols.push("sop_meta_json = ?"); params.push(patch.sopMeta == null ? null : JSON.stringify(patch.sopMeta)); }
  if (!cols.length) return false;
  params.push(id);
  const [result] = await pool.execute(
    `UPDATE profiler_profiles SET ${cols.join(", ")} WHERE id = ?`,
    params,
  );
  return (result as any).affectedRows === 1;
}

export async function deleteProfilerProfile(id: string): Promise<boolean> {
  await ensureProfilerTable();
  const pool = getDbPool();
  const [result] = await pool.execute(
    `DELETE FROM profiler_profiles WHERE id = ?`,
    [id],
  );
  return (result as any).affectedRows === 1;
}
