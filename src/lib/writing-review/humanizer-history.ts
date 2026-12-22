// ============================================================
// Humanizer run history — persistent per-applicant document runs.
// One additive table (`humanizer_runs`) created lazily on first
// use, same pattern as counselor_settings / profiler_profiles.
// Every paid Ryne rewrite is captured as a versioned row
// (v1, v2, v3 … per applicant_key) so a paid pass is never lost.
// ============================================================
import { createHash, randomUUID } from "crypto";
import { getDbPool } from "../application/db";
import type { Consultant } from "../auth/consultant-session";

export const HUMANIZER_RUNS_SQL = `
CREATE TABLE IF NOT EXISTS humanizer_runs (
  id VARCHAR(36) PRIMARY KEY,
  created_by_user_id VARCHAR(64) NOT NULL,
  student_id VARCHAR(36) NULL,
  profiler_profile_id VARCHAR(36) NULL,
  application_id VARCHAR(36) NULL,
  applicant_key VARCHAR(255) NOT NULL,
  applicant_name VARCHAR(255) NOT NULL DEFAULT 'Untitled Applicant',
  target_university VARCHAR(255) NULL,
  program VARCHAR(255) NULL,
  country VARCHAR(255) NULL,
  version_number INT NOT NULL,
  ryne_mode VARCHAR(32) NOT NULL,
  fine_tune_json JSON NULL,
  original_text MEDIUMTEXT NOT NULL,
  humanized_text MEDIUMTEXT NOT NULL,
  original_word_count INT NOT NULL DEFAULT 0,
  humanized_word_count INT NOT NULL DEFAULT 0,
  detection_report_json LONGTEXT NULL,
  qa_audit_json LONGTEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_hr_applicant_version (applicant_key, version_number),
  INDEX idx_hr_creator_updated (created_by_user_id, updated_at),
  INDEX idx_hr_application (application_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
`;

let _ensured: Promise<void> | null = null;
function ensureTable(): Promise<void> {
  if (!_ensured) {
    _ensured = (async () => { await getDbPool().execute(HUMANIZER_RUNS_SQL); })()
      .catch((e) => { _ensured = null; throw e; });
  }
  return _ensured;
}

// ---------- types ----------

export type RyneRunMode = "balanced" | "titan" | "apex" | "selective" | "detection_only";

export interface HumanizerRun {
  id: string;
  createdByUserId: string;
  studentId: string | null;
  profilerProfileId: string | null;
  applicationId: string | null;
  applicantKey: string;
  applicantName: string;
  targetUniversity: string | null;
  program: string | null;
  country: string | null;
  versionNumber: number;
  ryneMode: string;
  fineTune: any | null;
  originalText: string;
  humanizedText: string;
  originalWordCount: number;
  humanizedWordCount: number;
  detectionReport: any | null;
  qaAudit: any | null;
  createdAt: string;
  updatedAt: string;
}

/** List payload — never carries the MEDIUMTEXT bodies. */
export interface HumanizerRunListItem {
  id: string;
  applicantKey: string;
  applicantName: string;
  targetUniversity: string | null;
  program: string | null;
  country: string | null;
  studentId: string | null;
  profilerProfileId: string | null;
  applicationId: string | null;
  versionNumber: number;
  ryneMode: string;
  originalWordCount: number;
  humanizedWordCount: number;
  detectionScores: any[] | null;
  hasQaAudit: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateRunInput {
  studentId?: string | null;
  profilerProfileId?: string | null;
  applicationId?: string | null;
  applicantKey: string;
  applicantName: string;
  targetUniversity?: string | null;
  program?: string | null;
  country?: string | null;
  ryneMode: RyneRunMode;
  fineTune?: any | null;
  originalText: string;
  humanizedText: string;
  detectionReport?: any | null;
  qaAudit?: any | null;
}

// ---------- helpers ----------

const countWords = (t: string) => t.trim().split(/\s+/).filter(Boolean).length;

/** Normalized grouping key — linked entities always win over the
 *  free-text name so the same applicant groups across sessions. */
export function normalizeApplicantKey(opts: {
  studentId?: string | null; profilerProfileId?: string | null;
  applicationId?: string | null; applicantName?: string | null;
}): string {
  if (opts.studentId) return `student:${opts.studentId}`;
  if (opts.profilerProfileId) return `profiler:${opts.profilerProfileId}`;
  if (opts.applicationId) return `app:${opts.applicationId}`;
  const name = (opts.applicantName ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  return `name:${name || "untitled"}`;
}

const parseJson = (v: any) => {
  if (v == null) return null;
  if (typeof v === "object") return v;
  try { return JSON.parse(v); } catch { return null; }
};

function rowToRun(r: any): HumanizerRun {
  return {
    id: r.id,
    createdByUserId: r.created_by_user_id,
    studentId: r.student_id ?? null,
    profilerProfileId: r.profiler_profile_id ?? null,
    applicationId: r.application_id ?? null,
    applicantKey: r.applicant_key,
    applicantName: r.applicant_name,
    targetUniversity: r.target_university ?? null,
    program: r.program ?? null,
    country: r.country ?? null,
    versionNumber: Number(r.version_number),
    ryneMode: r.ryne_mode,
    fineTune: parseJson(r.fine_tune_json),
    originalText: r.original_text,
    humanizedText: r.humanized_text,
    originalWordCount: Number(r.original_word_count ?? 0),
    humanizedWordCount: Number(r.humanized_word_count ?? 0),
    detectionReport: parseJson(r.detection_report_json),
    qaAudit: parseJson(r.qa_audit_json),
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : "",
    updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : "",
  };
}

function rowToListItem(r: any): HumanizerRunListItem {
  return {
    id: r.id,
    applicantKey: r.applicant_key,
    applicantName: r.applicant_name,
    targetUniversity: r.target_university ?? null,
    program: r.program ?? null,
    country: r.country ?? null,
    studentId: r.student_id ?? null,
    profilerProfileId: r.profiler_profile_id ?? null,
    applicationId: r.application_id ?? null,
    versionNumber: Number(r.version_number),
    ryneMode: r.ryne_mode,
    originalWordCount: Number(r.original_word_count ?? 0),
    humanizedWordCount: Number(r.humanized_word_count ?? 0),
    detectionScores: parseJson(r.detection_report_json)?.scores ?? null,
    hasQaAudit: r.qa_audit_json != null,
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : "",
    updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : "",
  };
}

// ---------- RBAC ----------

/** Single-org portal: admins see everything; counselors see runs they
 *  created plus any run linked to a student/profile/application
 *  (authorizeStudentAccess already allows any student in this org).
 *  Unlinked free-text runs stay creator-private. */
export function canAccessRun(consultant: Consultant, row: { created_by_user_id: string; student_id: string | null; profiler_profile_id: string | null; application_id: string | null }): boolean {
  if (consultant.role === "ADMIN") return true;
  if (row.created_by_user_id === consultant.id) return true;
  return Boolean(row.student_id || row.profiler_profile_id || row.application_id);
}

// ---------- CRUD ----------

/** MySQL caps GET_LOCK names at 64 chars — applicant_key can be 255,
 *  so the lock name is a fixed-length hash of it. */
export function applicantLockName(applicantKey: string): string {
  return `hr:${createHash("sha256").update(applicantKey, "utf8").digest("hex").slice(0, 61)}`;
}

/** Creates the next version for applicant_key. A named GET_LOCK
 *  serializes the MAX+1 computation so two concurrent saves can
 *  never both land on the same version_number. All statements run on
 *  ONE pinned connection — a named lock only holds on the connection
 *  that acquired it. */
export async function createRun(consultantId: string, input: CreateRunInput): Promise<HumanizerRun> {
  await ensureTable();
  const pool = getDbPool();
  const conn = await pool.getConnection();
  const id = randomUUID();
  const lockName = applicantLockName(input.applicantKey);
  try {
    const [lockRows] = await conn.execute("SELECT GET_LOCK(?, 10) AS got", [lockName]);
    if (Number((lockRows as any[])[0]?.got) !== 1) {
      throw new Error("Could not acquire the applicant history lock — retry.");
    }
    const [maxRows] = await conn.execute(
      "SELECT COALESCE(MAX(version_number), 0) + 1 AS next_version FROM humanizer_runs WHERE applicant_key = ?",
      [input.applicantKey],
    );
    const next = Number((maxRows as any[])[0]?.next_version ?? 1);
    await conn.execute(
      `INSERT INTO humanizer_runs (
        id, created_by_user_id, student_id, profiler_profile_id, application_id,
        applicant_key, applicant_name, target_university, program, country,
        version_number, ryne_mode, fine_tune_json,
        original_text, humanized_text, original_word_count, humanized_word_count,
        detection_report_json, qa_audit_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id, consultantId,
        input.studentId ?? null, input.profilerProfileId ?? null, input.applicationId ?? null,
        input.applicantKey, input.applicantName || "Untitled Applicant",
        input.targetUniversity ?? null, input.program ?? null, input.country ?? null,
        next, input.ryneMode, input.fineTune ? JSON.stringify(input.fineTune) : null,
        input.originalText, input.humanizedText,
        countWords(input.originalText), countWords(input.humanizedText),
        input.detectionReport ? JSON.stringify(input.detectionReport) : null,
        input.qaAudit ? JSON.stringify(input.qaAudit) : null,
      ],
    );
  } finally {
    try { await conn.execute("SELECT RELEASE_LOCK(?) AS rel", [lockName]); } catch { /* lock release best-effort — it dies with the connection anyway */ }
    conn.release();
  }
  const run = await getRun(id);
  if (!run) throw new Error("humanizer_runs insert failed");
  return run;
}

/** List items without text bodies — counselors see own + linked
 *  runs, admins see all (OR ? = 'ADMIN'). Optional filters apply
 *  server-side so the payload stays small. */
export async function listRuns(
  consultant: Consultant,
  opts: { q?: string; applicantKey?: string; applicationId?: string; onlyHumanized?: boolean } = {},
): Promise<HumanizerRunListItem[]> {
  await ensureTable();
  const applicantKey = (opts.applicantKey ?? "").trim();
  const applicationId = (opts.applicationId ?? "").trim();
  const onlyHumanized = opts.onlyHumanized ? 1 : 0;
  const q = (opts.q ?? "").trim();
  const like = `%${q}%`;
  const [rows] = await getDbPool().execute(
    `SELECT id, created_by_user_id, student_id, profiler_profile_id, application_id,
            applicant_key, applicant_name, target_university, program, country,
            version_number, ryne_mode, original_word_count, humanized_word_count,
            detection_report_json, qa_audit_json, created_at, updated_at
       FROM humanizer_runs
      WHERE (created_by_user_id = ? OR student_id IS NOT NULL
             OR profiler_profile_id IS NOT NULL OR application_id IS NOT NULL OR ? = 'ADMIN')
        AND (? = '' OR applicant_key = ?)
        AND (? = '' OR application_id = ?)
        AND (? = 0 OR (ryne_mode <> 'detection_only' AND humanized_word_count > 0 AND humanized_text <> ''))
        AND (? = '' OR applicant_name LIKE ? OR target_university LIKE ? OR program LIKE ?)
      ORDER BY applicant_key ASC, version_number DESC
      LIMIT 500`,
    [consultant.id, consultant.role, applicantKey, applicantKey, applicationId, applicationId,
     onlyHumanized, q, like, like, like],
  );
  return (rows as any[]).map(rowToListItem);
}

/** Raw row for RBAC checks before shaping. */
export async function getRunRow(id: string): Promise<any | null> {
  await ensureTable();
  const [rows] = await getDbPool().execute("SELECT * FROM humanizer_runs WHERE id = ?", [id]);
  return (rows as any[])[0] ?? null;
}

export async function getRun(id: string): Promise<HumanizerRun | null> {
  const row = await getRunRow(id);
  return row ? rowToRun(row) : null;
}

export interface PatchRunInput {
  humanizedText?: string;
  detectionReport?: any;
  qaAudit?: any;
  applicantName?: string;
  targetUniversity?: string | null;
  program?: string | null;
  country?: string | null;
  studentId?: string | null;
  profilerProfileId?: string | null;
  applicationId?: string | null;
  applicantKey?: string;
}

export async function updateRun(id: string, patch: PatchRunInput): Promise<boolean> {
  await ensureTable();
  const cols: string[] = [];
  const params: any[] = [];
  if (patch.humanizedText !== undefined) {
    cols.push("humanized_text = ?", "humanized_word_count = ?");
    params.push(patch.humanizedText, countWords(patch.humanizedText));
  }
  if (patch.detectionReport !== undefined) cols.push("detection_report_json = ?"), params.push(patch.detectionReport ? JSON.stringify(patch.detectionReport) : null);
  if (patch.qaAudit !== undefined) cols.push("qa_audit_json = ?"), params.push(patch.qaAudit ? JSON.stringify(patch.qaAudit) : null);
  if (patch.applicantName !== undefined) cols.push("applicant_name = ?"), params.push(patch.applicantName || "Untitled Applicant");
  if (patch.targetUniversity !== undefined) cols.push("target_university = ?"), params.push(patch.targetUniversity);
  if (patch.program !== undefined) cols.push("program = ?"), params.push(patch.program);
  if (patch.country !== undefined) cols.push("country = ?"), params.push(patch.country);
  if (patch.studentId !== undefined) cols.push("student_id = ?"), params.push(patch.studentId);
  if (patch.profilerProfileId !== undefined) cols.push("profiler_profile_id = ?"), params.push(patch.profilerProfileId);
  if (patch.applicationId !== undefined) cols.push("application_id = ?"), params.push(patch.applicationId);
  if (patch.applicantKey !== undefined) cols.push("applicant_key = ?"), params.push(patch.applicantKey);
  if (!cols.length) return true;
  params.push(id);
  const [res] = await getDbPool().execute(`UPDATE humanizer_runs SET ${cols.join(", ")} WHERE id = ?`, params);
  return (res as any).affectedRows > 0;
}

export async function deleteRun(id: string): Promise<boolean> {
  await ensureTable();
  const [res] = await getDbPool().execute("DELETE FROM humanizer_runs WHERE id = ?", [id]);
  return (res as any).affectedRows > 0;
}
