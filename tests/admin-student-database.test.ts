// ============================================================
// Admin Student Database — RBAC, list/filters/summary, CSV
// export, detail, reassignment PATCH, delete (incl. profiler
// DELETE policy + in-flight analysis guard + admin force).
// Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" npx tsx tests/admin-student-database.test.ts
// ============================================================
import assert from "node:assert/strict";
import { createHash } from "crypto";
import { NextRequest } from "next/server";

import { GET as listStudents } from "../src/app/api/admin/student-database/route";
import {
  GET as getStudent, PATCH as patchStudent, DELETE as deleteStudent,
} from "../src/app/api/admin/student-database/[id]/route";
import { DELETE as profilerDelete } from "../src/app/api/profiler/profiles/[id]/route";
import { GET as getIntake } from "../src/app/api/public/intake/[token]/route";
import { getProfilerProfile, getProfileByIntakeToken } from "../src/lib/profiler/profiler-store";
import { startInitialAnalysis, waitForInitialAnalysis, isInitialAnalysisRunning } from "../src/lib/profiler/initial-analysis";
import { autopilotStateFor } from "../src/lib/profiler/autopilot-state";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.stack ?? e}`); }
}

const now = Date.now();
const ADMIN = { id: "adm-1", email: "admin@dvivid.test", name: "Site Admin", role: "ADMIN", organization_id: null, is_active: 1 };
const KAI = { id: "c-1", email: "kai@dvivid.test", name: "Kai Counselor", role: "CONSULTANT", organization_id: null, is_active: 1 };
const MEI = { id: "c-2", email: "mei@dvivid.test", name: "Mei Counselor", role: "CONSULTANT", organization_id: null, is_active: 1 };
const ADMIN_T = "a".repeat(64);
const COUNS_T = "b".repeat(64);
const tokenHash = (t: string) => createHash("sha256").update(t).digest("hex");

function seedDb() {
  const sess = (sid: string, c: any) => ({
    session_id: sid, expires_at: new Date(now + 3600_000),
    consultant_id: c.id, email: c.email, name: c.name,
    role: c.role, organization_id: null, is_active: 1,
  });
  globalThis.__MOCK_DB = {
    consultants: Object.fromEntries([ADMIN, KAI, MEI].map(c => [c.id, { ...c, password_hash: "x", created_at: new Date(), updated_at: new Date() }])),
    sessionRows: { [tokenHash(ADMIN_T)]: sess("sess-adm", ADMIN), [tokenHash(COUNS_T)]: sess("sess-cons", KAI) },
    profilerProfiles: {},
  } as any;
}

/** Direct-seed a profiler_profiles row (snake_case + JSON strings like mysql returns). */
function seedProfile(id: string, over: any = {}) {
  const db = globalThis.__MOCK_DB as any;
  db.profilerProfiles[id] = {
    id,
    created_by_consultant_id: KAI.id,
    candidate_name: "Priya Sharma",
    target_university: "University of Toronto",
    target_program: "MS Computer Science",
    degree_level: "masters",
    status: "AWAITING_STUDENT",
    profile_json: JSON.stringify({
      name: "Priya Sharma", phone: "+919876543210", email: "priya@test.dev",
      education: [{ degree: "B.Com", institution: "Mumbai U" }],
      workExperience: [{ title: "Analyst", company: "TCS" }],
      fileResults: [
        { fileName: "transcript.pdf", documentType: "TRANSCRIPT", status: "ok", uploadedBy: "student" },
        { fileName: "resume.pdf", documentType: "RESUME", status: "ok", uploadedBy: "student" },
        { fileName: "lor.pdf", documentType: "LOR", status: "ok", uploadedBy: "counselor" },
      ],
      autopilot: {
        autopilotState: "waiting_student",
        delivery: { whatsapp: { status: "opened_whatsapp", to: "+919876543210", sentAt: "2026-08-15T10:00:00Z", reminderCount: 1 } },
        requestedDocuments: [{ id: "doc1", label: "Passport copy", reason: "ID", status: "pending" }],
      },
      ...over.profile,
    }),
    brief_json: JSON.stringify({ executiveSummary: "Strong applicant." }),
    english_calibration_json: JSON.stringify({ tier: over.tier ?? "competent", subScores: { overall: 7.0 } }),
    questions_json: JSON.stringify([{ id: "q1", prompt: "Why CS?" }, { id: "q2", prompt: "Career goals?" }]),
    intake_token: `tok-${id}`,
    intake_expires_at: new Date(now + 86400_000),
    answers_json: JSON.stringify([{ questionId: "q1", answer: "a" }]),
    submitted_at: null,
    sop_text: null,
    sop_meta_json: null,
    created_at: new Date(now - 86400_000),
    updated_at: new Date(),
    ...over.cols,
  };
}

const req = (path: string, init: RequestInit = {}) => new NextRequest(`https://sop.adelphostech.com${path}`, init);
const asAdmin = (init: RequestInit = {}) => ({ ...init, headers: { ...(init.headers || {}), cookie: `dvivid_session=${ADMIN_T}` } });
const asCouns = (init: RequestInit = {}) => ({ ...init, headers: { ...(init.headers || {}), cookie: `dvivid_session=${COUNS_T}` } });
const idp = (id: string) => ({ params: Promise.resolve({ id }) });
const tokp = (token: string) => ({ params: Promise.resolve({ token }) });
const patch = (b: any): RequestInit => ({ method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });

async function main() {
  seedDb();
  seedProfile("p-1");
  seedProfile("p-2", {
    profile: {
      name: "Ravi Kumar", email: "ravi@test.dev", phone: "+918888888888",
      fileResults: [{ fileName: "marks.pdf", status: "ok", uploadedBy: "student" }],
      autopilot: { autopilotState: "awaiting_initial_uploads", initialUpload: { status: "awaiting", fileCount: 0 } },
    },
    cols: { candidate_name: "Ravi Kumar", created_by_consultant_id: MEI.id, target_university: "Oxford", status: "AWAITING_STUDENT" },
    tier: null,
  });
  seedProfile("p-3", {
    profile: {
      name: "Failed Student", email: "failed@x.dev", phone: "+911111111111", fileResults: [],
      autopilot: { autopilotState: "analysis_failed", initialUpload: { status: "failed", error: "boom", fileCount: 1 } },
    },
    cols: { candidate_name: "Failed Student", target_university: null, target_program: null, status: "AWAITING_STUDENT" },
  });
  seedProfile("p-4", {
    profile: { name: "Done Student", email: "done@x.dev", phone: "+912222222222" },
    cols: { candidate_name: "Done Student", target_university: "MIT", status: "SOP_READY" },
  });

  /* ---------- RBAC ---------- */
  await check("GET list without session → 401", async () => {
    assert.equal((await listStudents(req("/api/admin/student-database"))).status, 401);
  });
  await check("GET list as counselor → 403 FORBIDDEN", async () => {
    const res = await listStudents(req("/api/admin/student-database", asCouns()));
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, "FORBIDDEN");
  });
  await check("GET detail as counselor → 403", async () => {
    assert.equal((await getStudent(req("/api/admin/student-database/p-1", asCouns()), idp("p-1"))).status, 403);
  });
  await check("PATCH as counselor → 403", async () => {
    assert.equal((await patchStudent(req("/api/admin/student-database/p-1", asCouns(patch({ studentName: "X" }))), idp("p-1"))).status, 403);
  });
  await check("DELETE as counselor → 403", async () => {
    assert.equal((await deleteStudent(req("/api/admin/student-database/p-1", asCouns({ method: "DELETE" })), idp("p-1"))).status, 403);
  });
  await check("CSV export as counselor → 403", async () => {
    assert.equal((await listStudents(req("/api/admin/student-database?format=csv", asCouns()))).status, 403);
  });
  await check("PATCH without session → 401", async () => {
    assert.equal((await patchStudent(req("/api/admin/student-database/p-1", patch({})), idp("p-1"))).status, 401);
  });

  /* ---------- list + summary ---------- */
  let students: any[] = [];
  await check("GET list → summary counts + normalized rows", async () => {
    const res = await listStudents(req("/api/admin/student-database", asAdmin()));
    assert.equal(res.status, 200);
    const body = await res.json();
    const s = body.summary;
    assert.equal(s.totalStudents, 4);
    assert.equal(s.totalFiles, 7);            // p-1(3) + p-2(1) + p-3(0) + p-4(3)
    assert.equal(s.waitingForDocs, 1);        // p-2
    assert.equal(s.analysisFailed, 1);        // p-3
    assert.equal(s.waitingOnStudent, 1);      // p-1
    assert.equal(s.sopReady, 1);              // p-4
    assert.equal(body.counselors.length, 3);
    students = body.students;
    const r1 = students.find(r => r.id === "p-1");
    assert.equal(r1.studentName, "Priya Sharma");
    assert.equal(r1.fileCount, 3);
    assert.equal(r1.studentUploadedFileCount, 2);
    assert.equal(r1.autopilotStage, "waiting_student");
    assert.equal(r1.autopilotLabel, "Waiting on Student");
    assert.equal(r1.counselorName, "Kai Counselor");
    assert.equal(r1.whatsappSentAt, "2026-08-15T10:00:00Z");
    // p-2 is awaiting_initial_uploads → no tier shown (it's just the default)
    const r2 = students.find(r => r.id === "p-2");
    assert.equal(r2.englishTier, null);
    assert.equal(r2.englishTierLabel, null);
    assert.equal(r2.autopilotLabel, "Waiting for Docs");
  });

  await check("?q= matches name, email, phone, university", async () => {
    const g = async (q: string) => (await (await listStudents(req(`/api/admin/student-database?q=${encodeURIComponent(q)}`, asAdmin()))).json()).students;
    assert.deepEqual((await g("ravi")).map(r => r.id), ["p-2"]);
    assert.deepEqual((await g("priya@test")).map(r => r.id), ["p-1"]);
    assert.deepEqual((await g("toronto")).map(r => r.id), ["p-1"]);
    assert.deepEqual((await g("98765")).map(r => r.id), ["p-1"]);
    assert.equal((await g("no-such-student")).length, 0);
  });

  await check("?stage= filters by autopilot stage", async () => {
    const res = await listStudents(req("/api/admin/student-database?stage=awaiting_initial_uploads", asAdmin()));
    const rows = (await res.json()).students;
    assert.deepEqual(rows.map((r: any) => r.id), ["p-2"]);
    const res2 = await listStudents(req("/api/admin/student-database?stage=analysis_failed", asAdmin()));
    assert.deepEqual((await res2.json()).students.map((r: any) => r.id), ["p-3"]);
  });

  await check("?counselorId= filters by owner", async () => {
    const rows = (await (await listStudents(req(`/api/admin/student-database?counselorId=${MEI.id}`, asAdmin()))).json()).students;
    assert.deepEqual(rows.map((r: any) => r.id), ["p-2"]);
  });

  await check("?englishTier= filters by tier", async () => {
    const rows = (await (await listStudents(req("/api/admin/student-database?englishTier=competent", asAdmin()))).json()).students;
    assert.ok(rows.every((r: any) => r.englishTier === "competent"));
    assert.ok(rows.length >= 2); // p-1 + p-3 + p-4 all seeded competent
  });

  /* ---------- CSV ---------- */
  await check("?format=csv → text/csv, escaped, formula-safe", async () => {
    seedProfile("p-csv", { cols: { candidate_name: "=EVIL()", status: "SOP_READY" }, profile: { name: "=EVIL()", email: 'quote"me@x.dev, y' } });
    const res = await listStudents(req("/api/admin/student-database?format=csv&q=evil", asAdmin()));
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/csv/);
    assert.match(res.headers.get("content-disposition") ?? "", /attachment; filename="student-database-/);
    const csv = await res.text();
    const lines = csv.trim().split("\r\n");
    assert.match(lines[0], /^Student,Email,Phone,/);
    // formula injection neutralized with a leading apostrophe
    assert.match(lines[1], /^'=EVIL\(\),/);
    // comma+quote cell got quoted + doubled
    assert.match(csv, /"quote""me@x\.dev, y"/);
    delete (globalThis.__MOCK_DB as any).profilerProfiles["p-csv"];
  });

  /* ---------- detail ---------- */
  await check("GET detail → full structured record", async () => {
    const res = await getStudent(req("/api/admin/student-database/p-1", asAdmin()), idp("p-1"));
    assert.equal(res.status, 200);
    const { student } = await res.json();
    assert.equal(student.studentName, "Priya Sharma");
    assert.equal(student.contact.email, "priya@test.dev");
    assert.equal(student.contact.phone, "+919876543210");
    assert.equal(student.target.university, "University of Toronto");
    assert.equal(student.education.length, 1);
    assert.equal(student.workExperience.length, 1);
    assert.equal(student.uploadedFiles.length, 3);
    assert.equal(student.uploadedFiles.filter((f: any) => f.uploadedBy === "student").length, 2);
    assert.equal(student.uploadedFiles.filter((f: any) => f.uploadedBy === "counselor").length, 1);
    assert.equal(student.requestedDocuments.length, 1);
    assert.equal(student.questionCount, 2);
    assert.equal(student.answerCount, 1);
    assert.equal(student.delivery.whatsapp.status, "opened_whatsapp");
    assert.equal(student.counselorName, "Kai Counselor");
    assert.equal(student.intake.linkActive, true);
  });
  await check("GET detail unknown id → 404", async () => {
    assert.equal((await getStudent(req("/api/admin/student-database/nope", asAdmin()), idp("nope"))).status, 404);
  });

  /* ---------- PATCH ---------- */
  await check("PATCH reassigns counselor + edits contact, autopilot preserved", async () => {
    const before = await getProfilerProfile("p-1");
    const res = await patchStudent(req("/api/admin/student-database/p-1", asAdmin(patch({
      counselorId: MEI.id, studentName: "Priya S.", email: "new@test.dev",
      targetUniversity: "UBC",
    }))), idp("p-1"));
    assert.equal(res.status, 200);
    const { student } = await res.json();
    assert.equal(student.studentName, "Priya S.");
    assert.equal(student.counselorId, MEI.id);
    assert.equal(student.counselorName, "Mei Counselor");
    assert.equal(student.contact.email, "new@test.dev");
    assert.equal(student.target.university, "UBC");
    const after = await getProfilerProfile("p-1");
    assert.equal(after!.createdByConsultantId, MEI.id);
    assert.deepEqual(after!.profile.autopilot, before!.profile.autopilot); // untouched
    assert.equal(after!.profile.name, "Priya S.");
    assert.equal(after!.profile.phone, "+919876543210"); // unchanged
  });
  await check("PATCH unknown counselor → 404", async () => {
    const res = await patchStudent(req("/api/admin/student-database/p-1", asAdmin(patch({ counselorId: "ghost" }))), idp("p-1"));
    assert.equal(res.status, 404);
  });
  await check("PATCH unknown profile → 404", async () => {
    assert.equal((await patchStudent(req("/api/admin/student-database/nope", asAdmin(patch({ studentName: "X" }))), idp("nope"))).status, 404);
  });
  await check("PATCH invalid phone → 400", async () => {
    const res = await patchStudent(req("/api/admin/student-database/p-1", asAdmin(patch({ phone: "12" }))), idp("p-1"));
    assert.equal(res.status, 400);
  });

  /* ---------- profiler DELETE policy ---------- */
  await check("profiler DELETE without session → 401", async () => {
    assert.equal((await profilerDelete(req("/api/profiler/profiles/p-4", { method: "DELETE" }), idp("p-4"))).status, 401);
  });
  await check("profiler DELETE unknown id → 404", async () => {
    assert.equal((await profilerDelete(req("/api/profiler/profiles/nope", asAdmin({ method: "DELETE" })), idp("nope"))).status, 404);
  });
  await check("profiler DELETE by non-owner counselor → 403", async () => {
    // p-2 belongs to MEI; session is KAI
    const res = await profilerDelete(req("/api/profiler/profiles/p-2", asCouns({ method: "DELETE" })), idp("p-2"));
    assert.equal(res.status, 403);
  });

  /* ---------- in-flight guard + admin force ---------- */
  await check("DELETE during background analysis → 409, admin ?force=1 → 200", async () => {
    seedProfile("p-fly", {
      profile: { autopilot: { autopilotState: "awaiting_initial_uploads" } },
      cols: { candidate_name: "In Flight", status: "AWAITING_STUDENT" },
    });
    let release!: (v: any) => void;
    const gate = new Promise(res => { release = res; });
    const hangingClient: any = { responses: { create: () => gate } };
    await startInitialAnalysis({ profileId: "p-fly", files: [{ name: "t.pdf", mime: "application/pdf", size: 10, buffer: Buffer.from("%PDF-1.4 x") }], client: hangingClient });
    assert.equal(isInitialAnalysisRunning("p-fly"), true);

    // owner counselor DELETE → still 409 while analysis is in flight
    const ownBlocked = await profilerDelete(req("/api/profiler/profiles/p-fly", asCouns({ method: "DELETE" })), idp("p-fly"));
    assert.equal(ownBlocked.status, 409);
    assert.equal((await ownBlocked.json()).code, "IN_FLIGHT");
    // admin DELETE without force → 409 IN_FLIGHT
    const blocked = await deleteStudent(req("/api/admin/student-database/p-fly", asAdmin({ method: "DELETE" })), idp("p-fly"));
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).code, "IN_FLIGHT");
    // admin force → 200
    const forced = await deleteStudent(req("/api/admin/student-database/p-fly?force=1", asAdmin({ method: "DELETE" })), idp("p-fly"));
    assert.equal(forced.status, 200);
    // release the hanging OpenAI call; the job bails safely on the deleted row
    release({ status: "completed", output: [], output_text: "{}", usage: {} });
    await waitForInitialAnalysis("p-fly");
    assert.equal(await getProfilerProfile("p-fly"), null);
  });

  /* ---------- admin DELETE + intake-token invalidation ---------- */
  await check("admin DELETE → 200, then 404, intake link dead", async () => {
    const token = `tok-p-3`;
    assert.ok(await getProfileByIntakeToken(token)); // link live before
    const res = await deleteStudent(req("/api/admin/student-database/p-3", asAdmin({ method: "DELETE" })), idp("p-3"));
    assert.equal(res.status, 200);
    assert.equal((await getStudent(req("/api/admin/student-database/p-3", asAdmin()), idp("p-3"))).status, 404);
    assert.equal(await getProfileByIntakeToken(token), null);
    const pub = await getIntake(req(`/api/public/intake/${token}`, { headers: { "x-forwarded-for": "10.9.9.9" } }), tokp(token));
    assert.equal(pub.status, 404);
  });
  await check("admin DELETE unknown id → 404", async () => {
    assert.equal((await deleteStudent(req("/api/admin/student-database/nope", asAdmin({ method: "DELETE" })), idp("nope"))).status, 404);
  });
  await check("owner counselor DELETE succeeds", async () => {
    // p-1 is now owned by MEI (reassigned earlier) — KAI is no longer owner
    const res = await profilerDelete(req("/api/profiler/profiles/p-1", asCouns({ method: "DELETE" })), idp("p-1"));
    assert.equal(res.status, 403); // sanity: reassignment really took effect
    seedProfile("p-5", { cols: { candidate_name: "Mine", status: "DRAFT" } }); // owned by KAI
    const del = await profilerDelete(req("/api/profiler/profiles/p-5", asCouns({ method: "DELETE" })), idp("p-5"));
    assert.equal(del.status, 200);
    assert.equal(await getProfilerProfile("p-5"), null);
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
