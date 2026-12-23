/* Humanizer applicant history tests —
 * (1) versioned v1/v2/v3 auto-increment per applicant_key preserves
 *     prior versions untouched; applicant grouping + search filters;
 * (2) strict RBAC — 401 unauth, 403 cross-counselor on unlinked runs,
 *     admin sees all, linked runs shared, 404 missing;
 * (3) reopen round-trip restores text + detection + QA; PATCH is an
 *     idempotent update — re-saving a report never creates a second
 *     record (duplicate-history fix);
 * (4) normalizeApplicantKey priority + GET_LOCK serialized versioning.
 *
 * Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" \
 *   npx tsx tests/humanizer-history.test.ts
 * Zero live calls — the DB is the in-memory mysql2 mock. */
import assert from "node:assert/strict";
import { createHash } from "crypto";
import { NextRequest } from "next/server";

import { GET as listRoute, POST as createRoute } from "../src/app/api/humanizer/history/route";
import { GET as getRoute, PATCH as patchRoute, DELETE as deleteRoute } from "../src/app/api/humanizer/history/[id]/route";
import { normalizeApplicantKey, canAccessRun, applicantLockName } from "../src/lib/writing-review/humanizer-history";
import { ryneModeLabel } from "../src/lib/writing-review/ryne-mode-label";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.message ?? e}`); }
}

/* ---------- session seeds ---------- */
const now = Date.now();
const mkConsultant = (id: string, role: string) => ({
  id, email: `${id}@dvivid.test`, name: `Counselor ${id}`, role,
  organization_id: null, is_active: 1,
});
const C1 = mkConsultant("c-1", "CONSULTANT");
const C2 = mkConsultant("c-2", "CONSULTANT");
const ADMIN = mkConsultant("adm-1", "ADMIN");
const STUDENT_ID = "11111111-2222-4333-8444-555555555555";
const APP_ID = "aaaaaaaa-1111-4222-8333-444444444444";
const PROFILE_ID = "pppppppp-1111-4222-8333-444444444444";
const PROFILE_ID_C2 = "pppppppp-9999-4222-8333-444444444444"; // owned by C2

const TOKENS: Record<string, string> = { [C1.id]: "a".repeat(64), [C2.id]: "b".repeat(64), [ADMIN.id]: "c".repeat(64) };

function seedDb() {
  const consultants: Record<string, any> = {};
  const sessionRows: Record<string, any> = {};
  for (const c of [C1, C2, ADMIN]) {
    consultants[c.id] = { ...c, password_hash: "x", created_at: new Date(), updated_at: new Date() };
    sessionRows[createHash("sha256").update(TOKENS[c.id]).digest("hex")] = {
      session_id: `sess-${c.id}`, expires_at: new Date(now + 3600_000),
      consultant_id: c.id, email: c.email, name: c.name,
      role: c.role, organization_id: null, is_active: 1,
    };
  }
  (globalThis as any).__MOCK_DB = {
    consultants, sessionRows,
    students: {
      [STUDENT_ID]: {
        id: STUDENT_ID, first_name: "Aarav", last_name: "Mehta", email: "aarav@test.dev",
        country: "India", created_at: new Date(), updated_at: new Date(),
      },
    },
    applications: {
      [APP_ID]: {
        id: APP_ID, student_id: STUDENT_ID, university_name: "University Canada West",
        program_name: "MBA", degree: "Masters", country: "Canada", intake: "Fall",
        intake_year: "2026", status: "ACTIVE", created_at: new Date(), updated_at: new Date(),
      },
    },
    profilerProfiles: {
      [PROFILE_ID]: {
        id: PROFILE_ID, created_by_consultant_id: C1.id, candidate_name: "Priya Nair",
        target_university: "UBC", target_program: "MS DS", status: "DRAFT",
        profile_json: "{}", brief_json: "{}", english_calibration_json: "{}",
        questions_json: "[]", created_at: new Date(), updated_at: new Date(),
      },
      [PROFILE_ID_C2]: {
        id: PROFILE_ID_C2, created_by_consultant_id: C2.id, candidate_name: "C2 Applicant",
        target_university: "MIT", target_program: "MS CS", status: "DRAFT",
        profile_json: "{}", brief_json: "{}", english_calibration_json: "{}",
        questions_json: "[]", created_at: new Date(), updated_at: new Date(),
      },
    },
  };
}

const auth = (c: { id: string }) => ({ cookie: `dvivid_session=${TOKENS[c.id]}`, "Content-Type": "application/json" });
const histReq = (url = "http://localhost/api/humanizer/history", init: RequestInit = {}) => new NextRequest(url, init);
const idReq = (id: string, init: RequestInit = {}) => new NextRequest(`http://localhost/api/humanizer/history/${id}`, init);
const ctxOf = (id: string) => ({ params: Promise.resolve({ id }) });

const body = (over: any = {}) => JSON.stringify({
  applicantName: "Aarav Mehta", studentId: STUDENT_ID,
  targetUniversity: "University Canada West", program: "MBA", country: "Canada",
  ryneMode: "balanced",
  originalText: "Para one original.\n\nPara two original.",
  humanizedText: "Para one rewritten.\n\nPara two rewritten.",
  ...over,
});
const create = (c: any, over: any = {}) => createRoute(histReq("http://localhost/api/humanizer/history", { method: "POST", headers: auth(c), body: body(over) }));
const list = (c: any, qs = "") => listRoute(histReq(`http://localhost/api/humanizer/history${qs}`, { headers: auth(c) }));
const get = (c: any, id: string) => getRoute(idReq(id, { headers: auth(c) }), ctxOf(id));
const patch = (c: any, id: string, b: any) => patchRoute(idReq(id, { method: "PATCH", headers: auth(c), body: JSON.stringify(b) }), ctxOf(id));
const del = (c: any, id: string) => deleteRoute(idReq(id, { method: "DELETE", headers: auth(c) }), ctxOf(id));

async function main() {

  /* ---------- A. versioning + grouping ---------- */
  await check("v1/v2/v3 increment per applicant_key and keep prior versions untouched", async () => {
    seedDb();
    const r1 = await (await create(C1)).json();
    const r2 = await (await create(C1, { ryneMode: "titan", humanizedText: "Second pass text." })).json();
    const r3 = await (await create(C1, { ryneMode: "selective", humanizedText: "Third pass text." })).json();
    assert.equal(r1.run.versionNumber, 1);
    assert.equal(r2.run.versionNumber, 2);
    assert.equal(r3.run.versionNumber, 3);
    assert.equal(r1.run.applicantKey, `student:${STUDENT_ID}`);
    assert.equal(r2.run.applicantKey, r1.run.applicantKey);
    // Prior versions untouched — v1 still holds its own text + mode.
    const g1 = await (await get(C1, r1.run.id)).json();
    assert.equal(g1.run.humanizedText, "Para one rewritten.\n\nPara two rewritten.");
    assert.equal(g1.run.ryneMode, "balanced");
    assert.equal(g1.run.originalWordCount, 6);
  });

  await check("unlinked runs group by normalized name key; concurrent creates serialize versions", async () => {
    seedDb();
    const [a, b] = await Promise.all([
      create(C1, { studentId: null, applicantName: "  External   Person " }),
      create(C1, { studentId: null, applicantName: "external person" }),
    ]);
    const [ra, rb] = await Promise.all([a.json(), b.json()]);
    assert.equal(ra.run.applicantKey, "name:external person");
    assert.equal(rb.run.applicantKey, "name:external person");
    assert.deepEqual([ra.run.versionNumber, rb.run.versionNumber].sort(), [1, 2]);
  });

  await check("list groups nothing but returns filterable light rows (no text bodies)", async () => {
    seedDb();
    await create(C1); // student:Aarav
    await create(C1); // v2 same applicant
    await create(C1, { studentId: null, profilerProfileId: PROFILE_ID, applicantName: "Priya Nair", targetUniversity: "UBC", program: "MS DS", country: "Canada" });
    const all = await (await list(C1)).json();
    assert.equal(all.runs.length, 3);
    assert.ok(!all.runs.some((r: any) => r.originalText !== undefined || r.humanizedText !== undefined), "list leaked text bodies");
    const keys = new Set(all.runs.map((r: any) => r.applicantKey));
    assert.equal(keys.size, 2);
    assert.ok(keys.has(`student:${STUDENT_ID}`) && keys.has(`profiler:${PROFILE_ID}`));
    const byQ = await (await list(C1, "?q=canada")).json();
    assert.equal(byQ.runs.length, 2); // UCW rows only
    const byKey = await (await list(C1, `?applicantKey=profiler:${PROFILE_ID}`)).json();
    assert.equal(byKey.runs.length, 1);
    assert.equal(byKey.runs[0].applicantName, "Priya Nair");
  });

  /* ---------- B. RBAC ---------- */
  await check("401 on all five endpoints when unauthenticated", async () => {
    seedDb();
    const c = await (await createRoute(histReq("http://localhost/api/humanizer/history", { method: "POST", headers: { "Content-Type": "application/json" }, body: body() })));
    const l = await listRoute(histReq("http://localhost/api/humanizer/history"));
    const g = await getRoute(idReq("x"), ctxOf("x"));
    const p = await patchRoute(idReq("x", { method: "PATCH", body: "{}" }), ctxOf("x"));
    const d = await deleteRoute(idReq("x", { method: "DELETE" }), ctxOf("x"));
    for (const [n, r] of Object.entries({ create: c, list: l, get: g, patch: p, del: d })) {
      assert.equal(r.status, 401, `${n} → ${r.status}`);
    }
  });

  await check("cross-counselor: unlinked run → 403; linked (student) run → shared; admin → all", async () => {
    seedDb();
    const priv = await (await create(C1, { studentId: null, applicantName: "Private External" })).json();
    const linked = await (await create(C1)).json(); // student-linked
    // C2 cannot see C1's unlinked run anywhere.
    assert.equal((await get(C2, priv.run.id)).status, 403);
    assert.equal((await patch(C2, priv.run.id, { humanizedText: "hijack" })).status, 403);
    assert.equal((await del(C2, priv.run.id)).status, 403);
    const c2List = await (await list(C2)).json();
    assert.ok(!c2List.runs.some((r: any) => r.id === priv.run.id));
    // Linked run is visible to C2 (single-org shared students).
    assert.equal((await get(C2, linked.run.id)).status, 200);
    assert.ok(c2List.runs.some((r: any) => r.id === linked.run.id));
    // Admin sees both.
    const admList = await (await list(ADMIN)).json();
    assert.equal(admList.runs.length, 2);
    assert.equal((await del(ADMIN, priv.run.id)).status, 200);
  });

  await check("404 on missing run id", async () => {
    seedDb();
    assert.equal((await get(C1, "nope")).status, 404);
    assert.equal((await patch(C1, "nope", { humanizedText: "x" })).status, 404);
    assert.equal((await del(C1, "nope")).status, 404);
  });

  await check("POST validation: 400 bad input, 403 bogus links", async () => {
    seedDb();
    assert.equal((await create(C1, { originalText: " " })).status, 400);
    assert.equal((await create(C1, { ryneMode: "gpt" })).status, 400);
    assert.equal((await create(C1, { studentId: "not-a-uuid" })).status, 400);
    const ghost = "99999999-9999-4999-8999-999999999999";
    assert.equal((await create(C1, { studentId: ghost })).status, 403);
    assert.equal((await create(C1, { applicationId: ghost })).status, 403);
    assert.equal((await create(C1, { profilerProfileId: ghost })).status, 403);
    // Profiler profiles are counselor-owned — C1 cannot link C2's case.
    assert.equal((await create(C1, { studentId: null, profilerProfileId: PROFILE_ID_C2 })).status, 403);
    // Admin can link any existing profile.
    assert.equal((await create(ADMIN, { studentId: null, profilerProfileId: PROFILE_ID_C2 })).status, 200);
  });

  /* ---------- C. reopen round-trip + idempotent PATCH ---------- */
  await check("GET [id] restores originalText, humanizedText, detectionReport, qaAudit", async () => {
    seedDb();
    const det = { scores: [{ detector: "GPTZERO", status: "SCORED", scorePercent: 8 }], passages: [] };
    const qa = { verdict: "ready", readinessScore: 92, checks: [] };
    const r = await (await create(C1, { detectionReport: det, qaAudit: qa })).json();
    const got = await (await get(C1, r.run.id)).json();
    assert.equal(got.run.originalText, "Para one original.\n\nPara two original.");
    assert.deepEqual(got.run.detectionReport.scores[0].scorePercent, 8);
    assert.equal(got.run.qaAudit.readinessScore, 92);
  });

  await check("PATCH updates in place — re-saving a report writes 1 row, never a second version", async () => {
    seedDb();
    const r = await (await create(C1)).json();
    const det1 = { scores: [{ detector: "GPTZERO", status: "SCORED", scorePercent: 40 }], checkedAt: "t1" };
    const det2 = { scores: [{ detector: "GPTZERO", status: "SCORED", scorePercent: 12 }], checkedAt: "t2" };
    assert.equal((await patch(C1, r.run.id, { detectionReport: det1 })).status, 200);
    assert.equal((await patch(C1, r.run.id, { detectionReport: det2, humanizedText: "Edited final text.", qaAudit: { verdict: "ready" } })).status, 200);
    const all = await (await list(C1, `?applicantKey=student:${STUDENT_ID}`)).json();
    assert.equal(all.runs.length, 1, "PATCH created a duplicate record");
    const got = await (await get(C1, r.run.id)).json();
    assert.equal(got.run.versionNumber, 1);
    assert.equal(got.run.detectionReport.scores[0].scorePercent, 12); // latest wins
    assert.equal(got.run.humanizedText, "Edited final text.");
    assert.equal(got.run.humanizedWordCount, 3);
    assert.equal(got.run.qaAudit.verdict, "ready");
  });

  await check("DELETE removes exactly the one version; siblings survive", async () => {
    seedDb();
    const r1 = await (await create(C1)).json();
    const r2 = await (await create(C1, { ryneMode: "apex" })).json();
    assert.equal((await del(C1, r1.run.id)).status, 200);
    assert.equal((await get(C1, r1.run.id)).status, 404);
    const rest = await (await list(C1)).json();
    assert.equal(rest.runs.length, 1);
    assert.equal(rest.runs[0].id, r2.run.id);
  });

  /* ---------- D. pure helpers ---------- */
  await check("normalizeApplicantKey: linked entity beats name; name normalizes", () => {
    assert.equal(normalizeApplicantKey({ studentId: "s1", applicantName: "X" }), "student:s1");
    assert.equal(normalizeApplicantKey({ profilerProfileId: "p1" }), "profiler:p1");
    assert.equal(normalizeApplicantKey({ applicationId: "a1" }), "app:a1");
    assert.equal(normalizeApplicantKey({ applicantName: "  Jane   DOE " }), "name:jane doe");
    assert.equal(normalizeApplicantKey({}), "name:untitled");
  });

  await check("applicantLockName stays under MySQL's 64-char GET_LOCK cap for any key", () => {
    for (const key of ["name:x", "student:" + "f".repeat(36), `name:${"a very long applicant name ".repeat(20)}`]) {
      const n = applicantLockName(key);
      assert.ok(n.length <= 64, `${n.length} chars for ${key.slice(0, 30)}`);
      assert.ok(/^hr:[0-9a-f]{61}$/.test(n), n);
    }
    // Distinct keys → distinct locks; same key → same lock.
    assert.notEqual(applicantLockName("name:a"), applicantLockName("name:b"));
    assert.equal(applicantLockName("name:same"), applicantLockName("name:same"));
  });

  await check("canAccessRun: admin all, creator own, linked shared, unlinked private", () => {
    const row = { created_by_user_id: "c-1", student_id: null, profiler_profile_id: null, application_id: null };
    assert.ok(canAccessRun({ id: "adm", role: "ADMIN" } as any, row));
    assert.ok(canAccessRun({ id: "c-1", role: "CONSULTANT" } as any, row));
    assert.ok(!canAccessRun({ id: "c-2", role: "CONSULTANT" } as any, row));
    assert.ok(canAccessRun({ id: "c-2", role: "CONSULTANT" } as any, { ...row, student_id: "s" }));
  });

  /* ---------- hydrated mode-label resolution (the "Ryne undefined"
   * context-bar regression: hydrateRun stores no humanizeResult, so the
   * label must resolve from the persisted ryne_mode). ---------- */
  await check("ryneModeLabel: persisted run modes map to display labels", () => {
    assert.equal(ryneModeLabel("balanced"), "Balanced");
    assert.equal(ryneModeLabel("titan"), "Titan");
    assert.equal(ryneModeLabel("apex"), "Apex");
    assert.equal(ryneModeLabel("selective"), "Selective");
    // detection_only keeps a distinct label — UIs render it WITHOUT the
    // "Ryne" prefix since Ryne never rewrote that text.
    assert.equal(ryneModeLabel("detection_only"), "Detection");
  });

  await check("ryneModeLabel: registry labels win; missing/unknown → null (omit suffix)", () => {
    assert.equal(ryneModeLabel("beast", [{ id: "beast", label: "Beast", pricePer1kUsd: 0.5 }]), "Beast");
    assert.equal(ryneModeLabel("balanced", [{ id: "beast", label: "Beast", pricePer1kUsd: 0.5 }]), "Balanced");
    assert.equal(ryneModeLabel("not-a-mode"), null);
    assert.equal(ryneModeLabel(""), null);
    assert.equal(ryneModeLabel(undefined), null);
    assert.equal(ryneModeLabel(null), null);
  });
}

main()
  .then(() => { console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); })
  .catch((e) => { console.error("fatal:", e); process.exit(1); });
