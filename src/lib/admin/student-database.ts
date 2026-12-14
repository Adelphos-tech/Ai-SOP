// ============================================================
// Admin Student Database — read/manage profiler_profiles joined
// with consultants. No schema changes: everything normalizes
// from profile_json + the existing autopilot helpers.
// ============================================================
import { getDbPool } from "@/lib/application/db";
import {
  ensureProfilerTable, getProfilerProfile, updateProfilerProfile, settleStuckAnalysis,
  type ProfilerRecord,
} from "@/lib/profiler/profiler-store";
import { autopilotStateFor, readAutopilot, AUTOPILOT_PILL, type AutopilotState } from "@/lib/profiler/autopilot-state";
import { englishTestDisplay, IELTS_TIERS, type EnglishCalibration } from "@/lib/profiler/ielts-calibration";
import { listConsultants, findConsultantById } from "@/lib/auth/user-management";

export const PRE_ANALYSIS_STAGES: AutopilotState[] = ["awaiting_initial_uploads", "analyzing_uploads"];

// ---------- queries ----------

export async function listAllStudentRecords(): Promise<ProfilerRecord[]> {
  await ensureProfilerTable();
  const pool = getDbPool();
  const [rows] = await pool.execute(`SELECT * FROM profiler_profiles ORDER BY updated_at DESC`);
  return Promise.all((rows as any[]).map(rowToRecordLoose).map(settleStuckAnalysis));
}

// profiler-store's rowToRecord isn't exported — mirror it for the list query.
function rowToRecordLoose(r: any): ProfilerRecord {
  const parse = (v: any) => (typeof v === "string" ? JSON.parse(v) : v);
  return {
    id: r.id,
    createdByConsultantId: r.created_by_consultant_id,
    candidateName: r.candidate_name,
    targetUniversity: r.target_university ?? null,
    targetProgram: r.target_program ?? null,
    degreeLevel: r.degree_level ?? null,
    status: r.status,
    profile: parse(r.profile_json),
    brief: parse(r.brief_json),
    englishCalibration: parse(r.english_calibration_json),
    questions: parse(r.questions_json),
    intakeToken: r.intake_token ?? null,
    intakeExpiresAt: r.intake_expires_at ?? null,
    answers: r.answers_json == null ? null : parse(r.answers_json),
    submittedAt: r.submitted_at ?? null,
    sopText: r.sop_text ?? null,
    sopMeta: r.sop_meta_json == null ? null : parse(r.sop_meta_json),
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
  };
}

/** Reassigns ownership — powers the admin counselor dropdown. */
export async function reassignProfilerOwner(id: string, consultantId: string): Promise<boolean> {
  const pool = getDbPool();
  const [res] = await pool.execute(
    `UPDATE profiler_profiles SET created_by_consultant_id = ? WHERE id = ?`,
    [consultantId, id],
  );
  return (res as any).affectedRows === 1;
}

// ---------- DTOs ----------

export interface CounselorLite { id: string; name: string; email: string }
export type CounselorMap = Map<string, CounselorLite>;

export async function counselorMap(): Promise<CounselorMap> {
  const rows = await listConsultants();
  return new Map(rows.map((c: any) => [c.id, { id: c.id, name: c.name, email: c.email }]));
}

export const tierLabel = (tier: string | null | undefined): string | null =>
  tier ? `${IELTS_TIERS[tier as keyof typeof IELTS_TIERS]?.displayName ?? tier} (${IELTS_TIERS[tier as keyof typeof IELTS_TIERS]?.cefrShort ?? ""})`.replace(/ \(\)$/, "") : null;

const fileResults = (rec: ProfilerRecord): any[] =>
  Array.isArray(rec.profile?.fileResults) ? rec.profile.fileResults : [];

export function stageLabel(state: AutopilotState): string {
  return AUTOPILOT_PILL[state]?.label ?? (state === "draft" ? "Draft" : state === "revoked" ? "Revoked" : state);
}

export interface StudentRow {
  id: string; studentName: string; email: string | null; phone: string | null;
  targetUniversity: string | null; targetProgram: string | null;
  englishTier: string | null; englishTierLabel: string | null; englishTestSummary: string | null;
  fileCount: number; studentUploadedFileCount: number;
  autopilotStage: AutopilotState; autopilotLabel: string;
  counselorId: string; counselorName: string | null;
  whatsappSentAt: string | null; createdAt: string; updatedAt: string;
}

export function studentRowDto(rec: ProfilerRecord, counselors: CounselorMap): StudentRow {
  const stage = autopilotStateFor(rec);
  const ap = readAutopilot(rec);
  const files = fileResults(rec);
  const preAnalysis = PRE_ANALYSIS_STAGES.includes(stage);
  const cal = rec.englishCalibration as EnglishCalibration | null;
  const wa = ap.delivery?.whatsapp as any;
  return {
    id: rec.id,
    studentName: rec.candidateName,
    email: rec.profile?.email ?? null,
    phone: rec.profile?.phone ?? null,
    targetUniversity: rec.targetUniversity,
    targetProgram: rec.targetProgram,
    // Before documents are analyzed there is no real English signal — hide the default tier.
    englishTier: preAnalysis ? null : cal?.tier ?? null,
    englishTierLabel: preAnalysis || !cal?.tier ? null : tierLabel(cal.tier),
    englishTestSummary: preAnalysis ? null : englishTestDisplay(cal?.subScores)?.label ?? null,
    fileCount: files.length,
    studentUploadedFileCount: files.filter(f => f?.uploadedBy === "student").length,
    autopilotStage: stage,
    autopilotLabel: stageLabel(stage),
    counselorId: rec.createdByConsultantId,
    counselorName: counselors.get(rec.createdByConsultantId)?.name ?? null,
    whatsappSentAt: wa?.lastReminderAt ?? wa?.sentAt ?? null,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

export interface StudentFilters { q?: string; stage?: string; counselorId?: string; englishTier?: string }

export function filterStudentRows(rows: StudentRow[], f: StudentFilters): StudentRow[] {
  let out = rows;
  const q = f.q?.trim().toLowerCase();
  if (q) {
    out = out.filter(r =>
      r.studentName.toLowerCase().includes(q) || (r.email ?? "").toLowerCase().includes(q)
      || (r.phone ?? "").includes(q) || (r.targetUniversity ?? "").toLowerCase().includes(q)
      || (r.targetProgram ?? "").toLowerCase().includes(q));
  }
  if (f.stage) out = out.filter(r => r.autopilotStage === f.stage);
  if (f.counselorId) out = out.filter(r => r.counselorId === f.counselorId);
  if (f.englishTier) out = out.filter(r => r.englishTier === f.englishTier);
  return out;
}

export function studentSummary(recs: ProfilerRecord[]) {
  const s = {
    totalStudents: recs.length, totalFiles: 0,
    waitingForDocs: 0, analyzingDocs: 0, analysisFailed: 0,
    waitingOnStudent: 0, readyForSop: 0, sopReady: 0,
  };
  for (const rec of recs) {
    s.totalFiles += fileResults(rec).length;
    switch (autopilotStateFor(rec)) {
      case "awaiting_initial_uploads": s.waitingForDocs++; break;
      case "analyzing_uploads": s.analyzingDocs++; break;
      case "analysis_failed": s.analysisFailed++; break;
      case "waiting_student": case "awaiting_followup": s.waitingOnStudent++; break;
      case "ready_for_sop": s.readyForSop++; break;
      case "sop_ready": s.sopReady++; break;
    }
  }
  return s;
}

// ---------- detail DTO ----------

export function studentDetailDto(rec: ProfilerRecord, counselors: CounselorMap) {
  const ap = readAutopilot(rec);
  const stage = autopilotStateFor(rec);
  const files = fileResults(rec);
  const cal = rec.englishCalibration as EnglishCalibration | null;
  const p = rec.profile ?? {};
  const answers = Array.isArray(rec.answers) ? rec.answers : [];
  const wa = ap.delivery?.whatsapp as any;
  const em = ap.delivery?.email as any;
  const linkActive = rec.status === "AWAITING_STUDENT" && !!rec.intakeToken
    && (!rec.intakeExpiresAt || new Date(rec.intakeExpiresAt).getTime() > Date.now());
  return {
    id: rec.id,
    studentName: rec.candidateName,
    status: rec.status,
    autopilotStage: stage,
    autopilotLabel: stageLabel(stage),
    createdAt: rec.createdAt, updatedAt: rec.updatedAt, submittedAt: rec.submittedAt,
    contact: { name: p.name ?? rec.candidateName, email: p.email ?? null, phone: p.phone ?? null },
    target: { university: rec.targetUniversity, program: rec.targetProgram, degreeLevel: rec.degreeLevel },
    education: p.education ?? [],
    workExperience: p.workExperience ?? [],
    projects: p.projects ?? [],
    english: {
      tier: PRE_ANALYSIS_STAGES.includes(stage) ? null : cal?.tier ?? null,
      tierLabel: PRE_ANALYSIS_STAGES.includes(stage) || !cal?.tier ? null : tierLabel(cal.tier),
      test: englishTestDisplay(cal?.subScores) ?? null,
      gapNote: cal?.gapNote ?? null,
    },
    uploadedFiles: files.map(f => ({
      name: f.fileName, documentType: f.documentType ?? null, status: f.status,
      uploadedBy: f.uploadedBy === "student" ? "student" : "counselor",
      warning: f.warning ?? null,
    })),
    initialUpload: ap.initialUpload ?? null,
    requestedDocuments: (ap.requestedDocuments ?? []).map(d => ({
      id: d.id, label: d.label, reason: d.reason, status: d.status, fileName: d.fileName ?? null, note: d.note ?? null,
    })),
    gapStatuses: ap.gapStatuses ?? [],
    questionCount: rec.questions?.length ?? 0,
    answerCount: answers.length,
    delivery: {
      whatsapp: wa ? { status: wa.status ?? null, to: wa.to ?? null, provider: wa.provider ?? null, sentAt: wa.sentAt ?? null, reminderCount: wa.reminderCount ?? 0, error: wa.error ?? null } : null,
      email: em ? { status: em.status ?? null, to: em.to ?? null, sentAt: em.sentAt ?? null, error: em.error ?? null } : null,
    },
    intake: { linkActive, expiresAt: rec.intakeExpiresAt },
    counselorId: rec.createdByConsultantId,
    counselorName: counselors.get(rec.createdByConsultantId)?.name ?? null,
  };
}

// ---------- CSV ----------

const CSV_HEADERS = [
  "Student", "Email", "Phone", "Target University", "Target Program",
  "English Tier", "English Test", "Files", "Student-Uploaded Files",
  "Stage", "Counselor", "WhatsApp Sent", "Created", "Updated",
];

/** Neutralize spreadsheet formula injection: a leading = + - @, a leading
 *  tab/CR, or any of those formula chars hidden behind leading whitespace or
 *  quotes (e.g. "\t=cmd", "  @SUM(A1)") — all get a ' prefix. */
const csvCell = (v: string | number | null | undefined): string => {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s) || /^[\s'"]+[=+\-@]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function studentsToCsv(rows: StudentRow[]): string {
  const lines = [CSV_HEADERS.map(csvCell).join(",")];
  for (const r of rows) {
    lines.push([
      r.studentName, r.email, r.phone, r.targetUniversity, r.targetProgram,
      r.englishTierLabel, r.englishTestSummary, r.fileCount, r.studentUploadedFileCount,
      r.autopilotLabel, r.counselorName, r.whatsappSentAt, r.createdAt, r.updatedAt,
    ].map(csvCell).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

export { getProfilerProfile, updateProfilerProfile, findConsultantById };
