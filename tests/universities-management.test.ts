// ============================================================
// Universities management — /api/universities CRUD endpoints.
// Mocked DB + fetch — zero live network / AI calls.
// Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" npx tsx tests/universities-management.test.ts
// ============================================================
import assert from "node:assert/strict";
import { createHash } from "crypto";
import { NextRequest } from "next/server";
import { GET as listUniversities, POST as createUniversity } from "../src/app/api/universities/route";
import { GET as getUniversity, PATCH as patchUniversity, DELETE as deleteUniversity } from "../src/app/api/universities/[id]/route";
import { upsertGuideline, getGuidelineById } from "../src/lib/profiler/university-guidelines";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.stack ?? e}`); }
}

// ---------- auth fixture ----------
const now = Date.now();
const COUNSELOR = { id: "c-1", email: "kai@dvivid.test", name: "Kai", role: "CONSULTANT", organization_id: null, is_active: 1 };
const TOKEN = "7".repeat(64);
const tokenHash = (t: string) => createHash("sha256").update(t).digest("hex");

globalThis.__MOCK_DB = {
  consultants: {
    [COUNSELOR.id]: { ...COUNSELOR, password_hash: "x", created_at: new Date(), updated_at: new Date() },
  },
  sessionRows: {
    [tokenHash(TOKEN)]: {
      session_id: "sess-1", expires_at: new Date(now + 3600_000),
      consultant_id: COUNSELOR.id, email: COUNSELOR.email, name: COUNSELOR.name,
      role: COUNSELOR.role, organization_id: null, is_active: 1,
    },
  },
} as any;

// No live lookups: ROR/network calls fail fast, and the OpenAI client is
// disabled outright so refresh can never reach a real API.
(globalThis as any).fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
delete process.env.OPENAI_API_KEY;

const req = (path: string, init: RequestInit = {}, authed = true) => new NextRequest(`http://localhost${path}`, {
  ...init,
  headers: { ...(init.headers || {}), ...(authed ? { cookie: `dvivid_session=${TOKEN}` } : {}) },
});
const jsonBody = (body: any, method = "POST"): RequestInit => ({
  method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const idp = (id: string) => ({ params: Promise.resolve({ id }) });

async function seedCached() {
  return upsertGuideline({
    domainKey: "stanford.edu", canonicalName: "Stanford University", country: "United States",
    officialDomain: "stanford.edu", lookupStatus: "FOUND", searchModel: "gpt-test",
    guidelines: {
      wordLimitMin: 500, wordLimitMax: 1000, pageLimit: 2,
      formattingRules: ["12pt font"], requiredTopics: ["Why Stanford?", "Career goals"],
      explicitDonts: [], degreeNotes: { graduate: "Mention fit with the department." }, summary: "Stanford SOP rules.",
    },
    sourceUrls: [{ title: "Apply", url: "https://gradadmissions.stanford.edu/apply" }],
  });
}
async function seedCustom() {
  return upsertGuideline({
    domainKey: "manual:test-city-college", canonicalName: "Test City College", country: "India",
    officialDomain: null, lookupStatus: "FOUND",
    guidelines: { wordLimitMax: 800, requiredTopics: ["Why us?"], summary: "Counselor-entered rules." },
    sourceUrls: [],
  });
}
async function seedPending() {
  return upsertGuideline({
    domainKey: "ox.ac.uk", canonicalName: "University of Oxford", country: "United Kingdom",
    officialDomain: "ox.ac.uk", lookupStatus: "PENDING", guidelines: {}, sourceUrls: [],
  });
}

async function main() {
  // ---------- auth ----------
  await check("401 on every /api/universities endpoint when logged out", async () => {
    assert.equal((await listUniversities(req("/api/universities", {}, false))).status, 401);
    assert.equal((await getUniversity(req("/api/universities/x", {}, false), idp("x"))).status, 401);
    assert.equal((await createUniversity(req("/api/universities", jsonBody({ mode: "manual", canonicalName: "X" }), false))).status, 401);
    assert.equal((await patchUniversity(req("/api/universities/x", jsonBody({}, "PATCH"), false), idp("x"))).status, 401);
    assert.equal((await deleteUniversity(req("/api/universities/x", { method: "DELETE" }, false), idp("x"))).status, 401);
  });

  // ---------- list / search / filter ----------
  const stanford = await seedCached();
  const custom = await seedCustom();
  const oxford = await seedPending();

  await check("GET lists all universities with summary fields + country options", async () => {
    const res = await listUniversities(req("/api/universities"));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.universities.length, 3);
    const s = data.universities.find((u: any) => u.canonicalName === "Stanford University");
    assert.equal(s.source, "cached");
    assert.equal(s.country, "United States");
    assert.equal(s.officialDomain, "stanford.edu");
    assert.ok(s.highlights.includes("500–1000 words"));
    assert.ok(s.highlights.includes("2 required topics"));
    const c = data.universities.find((u: any) => u.canonicalName === "Test City College");
    assert.equal(c.source, "custom");
    assert.deepEqual(data.countries.sort(), ["India", "United Kingdom", "United States"]);
  });

  await check("?q= matches name, domain and country", async () => {
    const byName = await (await listUniversities(req("/api/universities?q=stanford"))).json();
    assert.equal(byName.universities.length, 1);
    const byDomain = await (await listUniversities(req("/api/universities?q=ox.ac.uk"))).json();
    assert.equal(byDomain.universities[0].canonicalName, "University of Oxford");
    const byCountry = await (await listUniversities(req("/api/universities?q=india"))).json();
    assert.equal(byCountry.universities.length, 1);
    assert.equal(byCountry.universities[0].canonicalName, "Test City College");
  });

  await check("?country= filters exactly and combines with ?q=", async () => {
    const res = await listUniversities(req("/api/universities?country=United%20States"));
    const data = await res.json();
    assert.equal(data.universities.length, 1);
    assert.equal(data.universities[0].canonicalName, "Stanford University");
    const none = await (await listUniversities(req("/api/universities?q=stanford&country=India"))).json();
    assert.equal(none.universities.length, 0);
  });

  // ---------- detail ----------
  await check("GET /api/universities/[id] returns the full record; 404 unknown", async () => {
    const res = await getUniversity(req(`/api/universities/${stanford.id}`), idp(stanford.id));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.university.guidelines.wordLimitMax, 1000);
    assert.equal(data.university.guidelines.degreeNotes.graduate, "Mention fit with the department.");
    assert.equal(data.university.sourceUrls[0].url, "https://gradadmissions.stanford.edu/apply");
    assert.equal((await getUniversity(req("/api/universities/nope"), idp("nope"))).status, 404);
  });

  // ---------- create ----------
  await check("POST manual creates a FOUND custom entry with entered guidelines", async () => {
    const res = await createUniversity(req("/api/universities", jsonBody({
      mode: "manual", canonicalName: "Handbuilt University", country: "Canada",
      officialWebsite: "https://www.handbuilt.edu/admissions",
      guidelines: { summary: "Counselor notes.", wordLimitMax: 750, requiredTopics: ["Why us?"] },
    })));
    assert.equal(res.status, 201);
    const data = await res.json();
    const u = data.university;
    assert.equal(u.canonicalName, "Handbuilt University");
    assert.equal(u.source, "custom");
    assert.equal(u.lookupStatus, "FOUND");
    assert.equal(u.officialDomain, "handbuilt.edu");
    assert.equal(u.guidelines.wordLimitMax, 750);
    const rec = await getGuidelineById(u.id);
    assert.equal(rec!.domainKey, "handbuilt.edu");
  });

  await check("POST manual with no guidelines → PENDING (not checked yet)", async () => {
    const res = await createUniversity(req("/api/universities", jsonBody({ mode: "manual", canonicalName: "Bare Bones Institute" })));
    assert.equal(res.status, 201);
    assert.equal((await res.json()).university.lookupStatus, "PENDING");
  });

  await check("POST rejects duplicates by domain, slug and name (409 + existingId)", async () => {
    const byDomain = await createUniversity(req("/api/universities", jsonBody({
      mode: "manual", canonicalName: "Stanford Clone", officialWebsite: "stanford.edu",
    })));
    assert.equal(byDomain.status, 409);
    assert.equal((await byDomain.json()).existingId, stanford.id);
    const byName = await createUniversity(req("/api/universities", jsonBody({ mode: "fetch", universityName: "Stanford University" })));
    assert.equal(byName.status, 409);
    const bySlug = await createUniversity(req("/api/universities", jsonBody({ mode: "manual", canonicalName: "test city college" })));
    assert.equal(bySlug.status, 409);
    assert.equal((await bySlug.json()).existingId, custom.id);
  });

  await check("POST fetch caches a new university via the lookup pipeline", async () => {
    const res = await createUniversity(req("/api/universities", jsonBody({
      mode: "fetch", universityName: "Nowhere State University", country: "United States",
    })));
    assert.equal(res.status, 201);
    const u = (await res.json()).university;
    // No network + no AI client → recorded once as NOT_FOUND (universal format), never re-searched.
    assert.equal(u.lookupStatus, "NOT_FOUND");
    const rec = await getGuidelineById(u.id);
    assert.match(rec!.domainKey, /^manual:/);
  });

  // ---------- patch ----------
  await check("PATCH edits metadata + guideline fields", async () => {
    const res = await patchUniversity(req(`/api/universities/${oxford.id}`, jsonBody({
      canonicalName: "University of Oxford",
      country: "UK",
      guidelines: { wordLimitMax: 1200, requiredTopics: ["Academic interests"], degreeNotes: { phd: "Research proposal required." } },
      lookupStatus: "FOUND",
    }, "PATCH")), idp(oxford.id));
    assert.equal(res.status, 200);
    const u = (await res.json()).university;
    assert.equal(u.country, "UK");
    assert.equal(u.lookupStatus, "FOUND");
    assert.equal(u.guidelines.wordLimitMax, 1200);
    assert.equal(u.guidelines.degreeNotes.phd, "Research proposal required.");
  });

  await check("PATCH website edit updates officialDomain + domain_key", async () => {
    const res = await patchUniversity(req(`/api/universities/${custom.id}`, jsonBody({
      officialDomain: "testcity.edu",
    }, "PATCH")), idp(custom.id));
    assert.equal(res.status, 200);
    const u = (await res.json()).university;
    assert.equal(u.officialDomain, "testcity.edu");
    const rec = await getGuidelineById(u.id);
    assert.equal(rec!.domainKey, "testcity.edu");
  });

  await check("PATCH validation: bad domain → 400; min>max → 400; unknown id → 404; empty patch → 400", async () => {
    assert.equal((await patchUniversity(req(`/api/universities/${stanford.id}`, jsonBody({ officialDomain: "not a domain!!" }, "PATCH")), idp(stanford.id))).status, 400);
    const minMax = await patchUniversity(req(`/api/universities/${stanford.id}`, jsonBody({
      guidelines: { wordLimitMin: 900, wordLimitMax: 500 },
    }, "PATCH")), idp(stanford.id));
    assert.equal(minMax.status, 400);
    assert.equal((await patchUniversity(req("/api/universities/nope", jsonBody({ country: "X" }, "PATCH")), idp("nope"))).status, 404);
    assert.equal((await patchUniversity(req(`/api/universities/${stanford.id}`, jsonBody({}, "PATCH")), idp(stanford.id))).status, 400);
  });

  await check("PATCH action=refresh: 400 without a website; runs the pipeline for counselors (not just admins)", async () => {
    const noDomain = await patchUniversity(req(`/api/universities/${custom.id}`, jsonBody({ action: "refresh" }, "PATCH")), idp(custom.id));
    // custom got a domain above — reset one without a domain for this check
    assert.equal(noDomain.status, 200);
    const bare = await upsertGuideline({
      domainKey: "manual:no-site-u", canonicalName: "No Site University", lookupStatus: "PENDING", guidelines: {}, sourceUrls: [],
    });
    const res = await patchUniversity(req(`/api/universities/${bare.id}`, jsonBody({ action: "refresh" }, "PATCH")), idp(bare.id));
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /official website/);
    // With a domain: counselor (CONSULTANT role) is allowed; no AI client → NOT_FOUND.
    const refreshed = await patchUniversity(req(`/api/universities/${custom.id}`, jsonBody({ action: "refresh" }, "PATCH")), idp(custom.id));
    assert.equal(refreshed.status, 200);
    assert.equal((await refreshed.json()).university.lookupStatus, "NOT_FOUND");
  });

  // ---------- delete ----------
  await check("DELETE removes the record; subsequent GET → 404; list shrinks", async () => {
    const res = await deleteUniversity(req(`/api/universities/${oxford.id}`, { method: "DELETE" }), idp(oxford.id));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).deletedId, oxford.id);
    assert.equal((await getUniversity(req(`/api/universities/${oxford.id}`), idp(oxford.id))).status, 404);
    const again = await deleteUniversity(req(`/api/universities/${oxford.id}`, { method: "DELETE" }), idp(oxford.id));
    assert.equal(again.status, 404);
    const list = await (await listUniversities(req("/api/universities"))).json();
    assert.ok(!list.universities.some((u: any) => u.id === oxford.id));
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
