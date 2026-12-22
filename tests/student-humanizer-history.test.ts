/* Student-scoped humanized doc history tests —
 * (1) handoff helper: single-use localStorage token, prune >10min,
 *     URL carries ids only — never SOP text;
 * (2) onlyHumanized=1 excludes detection_only/empty rows and returns
 *     real humanized versions newest-first under student:<id>;
 * (3) cross-tab continuity: HumanizerPanel (applicationId back-fill)
 *     and /humanizer?studentId=<id> write v1→v2→v3 under one key;
 * (4) RBAC preserved — 401 unauth, 403 cross-counselor.
 *
 * Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" \
 *   npx tsx tests/student-humanizer-history.test.ts
 * Zero live calls — the DB is the in-memory mysql2 mock. */
import assert from "node:assert/strict";
import { createHash } from "crypto";
import { NextRequest } from "next/server";

import { GET as listRoute, POST as createRoute } from "../src/app/api/humanizer/history/route";
import { GET as getRoute } from "../src/app/api/humanizer/history/[id]/route";
import { createRun } from "../src/lib/writing-review/humanizer-history";
import {
  createHandoffUrl, consumeHandoff, pruneHandoffs, openHumanizerInNewTab,
  HANDOFF_PREFIX, HANDOFF_TTL_MS,
} from "../src/lib/writing-review/humanizer-handoff";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.message ?? e}`); }
}

/* ---------- fake Storage (Map-backed, Storage interface) ---------- */
class FakeStorage {
  private m = new Map<string, string>();
  get length() { return this.m.size; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, v); }
  removeItem(k: string) { this.m.delete(k); }
}

/* ---------- session seeds ---------- */
const now = Date.now();
const mkConsultant = (id: string, role: string) => ({
  id, email: `${id}@dvivid.test`, name: `Counselor ${id}`, role,
  organization_id: null, is_active: 1,
});
const C1 = mkConsultant("c-1", "CONSULTANT");
const C2 = mkConsultant("c-2", "CONSULTANT");
const STUDENT_ID = "11111111-2222-4333-8444-555555555555";
const APP_ID = "aaaaaaaa-1111-4222-8333-444444444444";

const TOKENS: Record<string, string> = { [C1.id]: "a".repeat(64), [C2.id]: "b".repeat(64) };

function seedDb() {
  const consultants: Record<string, any> = {};
  const sessionRows: Record<string, any> = {};
  for (const c of [C1, C2]) {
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
    profilerProfiles: {},
  };
}

const auth = (c: { id: string }) => ({ cookie: `dvivid_session=${TOKENS[c.id]}`, "Content-Type": "application/json" });
const histReq = (url: string, init: RequestInit = {}) => new NextRequest(url, init);
const create = (c: any, over: any = {}) => createRoute(histReq("http://localhost/api/humanizer/history", {
  method: "POST", headers: auth(c),
  body: JSON.stringify({
    applicantName: "Aarav Mehta", ryneMode: "balanced",
    originalText: "Original SOP text here.", humanizedText: "Rewritten SOP text here.",
    ...over,
  }),
}));
const list = (c: any, qs = "") => listRoute(histReq(`http://localhost/api/humanizer/history${qs}`, { headers: auth(c) }));
const get = (c: any, id: string) => getRoute(
  histReq(`http://localhost/api/humanizer/history/${id}`, { headers: auth(c) }),
  { params: Promise.resolve({ id }) },
);

async function main() {

  /* ---------- 1. handoff helper ---------- */
  await check("handoff: stores payload, reads once + deletes, URL carries no SOP text", () => {
    const st = new FakeStorage();
    const secretText = "This is the full confidential SOP text that must never hit a URL.";
    const made = createHandoffUrl({
      text: secretText, studentId: STUDENT_ID, applicationId: APP_ID,
      applicantName: "Aarav Mehta", targetUniversity: "UCW", program: "MBA", country: "Canada",
    }, st as any);
    assert.ok(made, "storage-backed handoff");
    assert.match(made.url, /^\/humanizer\?/);
    assert.ok(made.url.includes(`handoff=${made.token}`), "token in URL");
    assert.ok(made.url.includes(`studentId=${STUDENT_ID}`), "studentId in URL");
    assert.ok(!made.url.includes(encodeURIComponent(secretText)) && !made.url.includes("confidential"), "no SOP text in URL");
    assert.equal(st.length, 1);
    // Single-use: first read returns payload + deletes the slot.
    const got = consumeHandoff(made.token, st as any);
    assert.ok(got);
    assert.equal(got.text, secretText);
    assert.equal(got.studentId, STUDENT_ID);
    assert.equal(got.applicationId, APP_ID);
    assert.equal(st.length, 0);
    assert.equal(consumeHandoff(made.token, st as any), null, "second read is null");
  });

  await check("handoff: expired/garbage slots pruned, unknown token → null", () => {
    const st = new FakeStorage();
    st.setItem(HANDOFF_PREFIX + "old", JSON.stringify({ text: "stale", createdAt: Date.now() - HANDOFF_TTL_MS - 1000 }));
    st.setItem(HANDOFF_PREFIX + "bad", "{not json");
    st.setItem("unrelated-key", "keep me");
    const got = consumeHandoff("old", st as any);
    assert.equal(got, null);
    assert.equal(st.getItem(HANDOFF_PREFIX + "old"), null, "expired slot deleted on read");
    pruneHandoffs(st as any);
    assert.equal(st.getItem(HANDOFF_PREFIX + "bad"), null, "garbage slot pruned");
    assert.equal(st.getItem("unrelated-key"), "keep me", "unrelated keys untouched");
    assert.equal(consumeHandoff("never-existed", st as any), null);
    assert.equal(createHandoffUrl({ text: "x" }, null as any), null, "null storage → null");
  });

  await check("handoff: window.open uses noopener,noreferrer; no-storage fallback has no text", () => {
    const st = new FakeStorage();
    let opened: { url?: string; target?: string; flags?: string } = {};
    (globalThis as any).localStorage = st;         // helper default storage
    (globalThis as any).window = { open: (u: string, t: string, f: string) => { opened = { url: u, target: t, flags: f }; } };
    const url = openHumanizerInNewTab({ text: "sop body", studentId: STUDENT_ID });
    assert.equal(opened.target, "_blank");
    assert.match(opened.flags ?? "", /noopener/);
    assert.match(opened.flags ?? "", /noreferrer/);
    assert.ok(!url.includes("sop%20body") && !url.includes("sop body"));
    delete (globalThis as any).localStorage;
    delete (globalThis as any).window;
  });

  /* ---------- 2. onlyHumanized filter ---------- */
  await check("onlyHumanized=1 excludes detection_only/empty rows, returns humanized newest-first", async () => {
    seedDb();
    // Two real humanized versions + one detection-only draft row (no
    // humanized body — e.g. a detection run saved before humanizing).
    const v1 = await (await create(C1, { studentId: STUDENT_ID })).json();
    await createRun(C1.id, {
      studentId: STUDENT_ID, profilerProfileId: null, applicationId: null,
      applicantKey: `student:${STUDENT_ID}`, applicantName: "Aarav Mehta",
      targetUniversity: null, program: null, country: null,
      ryneMode: "detection_only", fineTune: null,
      originalText: "Original SOP text here.", humanizedText: "",
      detectionReport: { scores: [] }, qaAudit: null,
    });
    const v3 = await (await create(C1, { studentId: STUDENT_ID, ryneMode: "titan", humanizedText: "Third pass." })).json();

    const all = await (await list(C1, `?applicantKey=${encodeURIComponent(`student:${STUDENT_ID}`)}`)).json();
    assert.equal(all.runs.length, 3, "unfiltered list sees all rows");
    const only = await (await list(C1, `?applicantKey=${encodeURIComponent(`student:${STUDENT_ID}`)}&onlyHumanized=1`)).json();
    assert.equal(only.runs.length, 2, "detection_only row excluded");
    assert.ok(only.runs.every((r: any) => r.ryneMode !== "detection_only" && r.humanizedWordCount > 0));
    // The detection_only row consumed v2 — humanized rows are v3 + v1, newest-first.
    assert.deepEqual(only.runs.map((r: any) => r.versionNumber), [3, 1], "humanized versions newest-first");
    assert.equal(only.runs[0].id, v3.run.id);
    assert.equal(only.runs[1].id, v1.run.id);
  });

  /* ---------- 3. cross-tab continuity ---------- */
  await check("cross-tab: applicationId runs and studentId runs share v1→v2→v3 under student:<id>", async () => {
    seedDb();
    // HumanizerPanel path — links applicationId only; POST back-fills
    // student_id so the key lands on student:<id> too.
    const fromApp = await (await create(C1, { applicationId: APP_ID })).json();
    assert.equal(fromApp.run.applicantKey, `student:${STUDENT_ID}`);
    assert.equal(fromApp.run.versionNumber, 1);
    // /humanizer?studentId= path — same key, next version.
    const fromStudio = await (await create(C1, { studentId: STUDENT_ID, ryneMode: "titan", humanizedText: "Studio pass." })).json();
    assert.equal(fromStudio.run.applicantKey, `student:${STUDENT_ID}`);
    assert.equal(fromStudio.run.versionNumber, 2);
    // Another application-linked pass → v3 under the SAME student key.
    const fromApp2 = await (await create(C1, { applicationId: APP_ID, ryneMode: "selective", humanizedText: "Panel pass 2." })).json();
    assert.equal(fromApp2.run.applicantKey, `student:${STUDENT_ID}`);
    assert.equal(fromApp2.run.versionNumber, 3);
    // The student-page card query sees all three, newest first.
    const card = await (await list(C1, `?applicantKey=${encodeURIComponent(`student:${STUDENT_ID}`)}&onlyHumanized=1`)).json();
    assert.deepEqual(card.runs.map((r: any) => r.versionNumber), [3, 2, 1]);
  });

  /* ---------- 4. RBAC ---------- */
  await check("RBAC: 401 unauth on list; 403 on another counselor's unlinked run", async () => {
    seedDb();
    const unauth = await listRoute(histReq("http://localhost/api/humanizer/history?onlyHumanized=1"));
    assert.equal(unauth.status, 401);
    const made = await (await create(C1, { studentId: null, profilerProfileId: null, applicationId: null, applicantName: "Private Person" })).json();
    assert.equal(made.run.applicantKey.startsWith("name:"), true);
    const otherRead = await get(C2, made.run.id);
    assert.equal(otherRead.status, 403);
    const ownRead = await get(C1, made.run.id);
    assert.equal(ownRead.status, 200);
  });

}

main()
  .then(() => { console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); })
  .catch((e) => { console.error("fatal:", e); process.exit(1); });
