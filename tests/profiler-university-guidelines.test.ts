// ============================================================
// Smart Profiler — Global University Combobox + official-domain-
// only "search-once-forever" guidelines cache.
// Mocked DB + OpenAI + fetch — zero live network calls.
// Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" npx tsx tests/profiler-university-guidelines.test.ts
// ============================================================
import assert from "node:assert/strict";
import { createHash } from "crypto";
import { NextRequest } from "next/server";

import { GET as searchUniversities } from "../src/app/api/profiler/universities/search/route";
import { POST as manualUniversity } from "../src/app/api/profiler/universities/manual/route";
import { GET as listGuidelines } from "../src/app/api/profiler/university-guidelines/route";
import { POST as resolveRoute } from "../src/app/api/profiler/university-guidelines/resolve/route";
import { GET as getGuideline, PATCH as patchGuideline } from "../src/app/api/profiler/university-guidelines/[id]/route";
import { POST as refreshGuidelineRoute } from "../src/app/api/profiler/university-guidelines/[id]/refresh/route";
import { POST as generateSopRoute } from "../src/app/api/profiler/profiles/[id]/generate-sop/route";

import {
  normalizeOfficialDomain, isOnDomainUrl, searchLocalUniversities,
  cleanProse, cleanUrl, curateSourceUrls, countryForDomain, MAX_SOURCE_URLS,
  resolveUniversityGuidelines, registerManualUniversity,
  upsertGuideline, UNIVERSAL_SOP_GUIDELINES, localDirectory,
} from "../src/lib/profiler/university-guidelines";
import { createProfilerProfile } from "../src/lib/profiler/profiler-store";
import { computeEnglishCalibration } from "../src/lib/profiler/ielts-calibration";
import { getOpenAIClient } from "../src/lib/ai/openai-client";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.message ?? e}`); }
}

// ---------- auth fixture ----------
const now = Date.now();
const COUNSELOR = { id: "c-1", email: "kai@dvivid.test", name: "Kai Counselor", role: "CONSULTANT", organization_id: null, is_active: 1 };
const ADMIN = { id: "c-9", email: "admin@dvivid.test", name: "Ada Admin", role: "ADMIN", organization_id: null, is_active: 1 };
const TOKEN = "9".repeat(64);
const ADMIN_TOKEN = "8".repeat(64);
const tokenHash = (t: string) => createHash("sha256").update(t).digest("hex");

function seedDb() {
  globalThis.__MOCK_DB = {
    consultants: {
      [COUNSELOR.id]: { ...COUNSELOR, password_hash: "x", created_at: new Date(), updated_at: new Date() },
      [ADMIN.id]: { ...ADMIN, password_hash: "x", created_at: new Date(), updated_at: new Date() },
    },
    sessionRows: {
      [tokenHash(TOKEN)]: {
        session_id: "sess-u1", expires_at: new Date(now + 3600_000),
        consultant_id: COUNSELOR.id, email: COUNSELOR.email, name: COUNSELOR.name,
        role: COUNSELOR.role, organization_id: null, is_active: 1,
      },
      [tokenHash(ADMIN_TOKEN)]: {
        session_id: "sess-u9", expires_at: new Date(now + 3600_000),
        consultant_id: ADMIN.id, email: ADMIN.email, name: ADMIN.name,
        role: ADMIN.role, organization_id: null, is_active: 1,
      },
    },
    profilerProfiles: {},
    univGuidelines: {},
  } as any;
}
const req = (path: string, init: RequestInit = {}) => new NextRequest(`http://localhost${path}`, init);
const authed = (init: RequestInit = {}) => ({ ...init, headers: { ...(init.headers || {}), cookie: `dvivid_session=${TOKEN}` } });
const authedAdmin = (init: RequestInit = {}) => ({ ...init, headers: { ...(init.headers || {}), cookie: `dvivid_session=${ADMIN_TOKEN}` } });
const idp = (id: string) => ({ params: Promise.resolve({ id }) });
const json = (body: any) => ({ body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

// ---------- OpenAI stub ----------
interface CallRec { name: string; opts: any; }
function stubOpenAI(handler: (o: any) => any, calls: CallRec[]) {
  const client: any = getOpenAIClient();
  client.responses = {
    create: async (o: any) => {
      calls.push({ name: o?.text?.format?.name ?? "plain", opts: o });
      const out = await handler(o);
      if (typeof out === "object" && out?.output_text !== undefined) return out;
      return { status: "completed", output: [], output_text: out ?? "", usage: { input_tokens: 10, output_tokens: 20 } };
    },
  };
  return client;
}

const FOUND_RESULT = JSON.stringify({
  hasOfficialGuidelines: true,
  wordLimitMin: 400, wordLimitMax: 1000, pageLimit: 2,
  formattingRules: ["One page single-spaced preferred"],
  requiredTopics: ["Motivation for the field", "Why Stanford"],
  explicitDonts: ["Do not exceed two pages"],
  degreeNotes: { graduate: "Address research fit", undergraduate: null, mba: null, phd: "Name a lab" },
  summary: "Stanford GSE wants a focused 1–2 page SOP.",
  sourceUrls: [
    { title: "GSE SOP", url: "https://gradadmissions.stanford.edu/sop" },
    { title: "Aggregator", url: "https://shiksha.com/stanford-sop" },
    { title: "Fake subdomain", url: "https://fakestanford.edu.evil.com/x" },
    { title: "Reddit", url: "https://reddit.com/r/gradadmissions" },
  ],
});

const NOTFOUND_RESULT = JSON.stringify({
  hasOfficialGuidelines: false,
  wordLimitMin: null, wordLimitMax: null, pageLimit: null,
  formattingRules: [], requiredTopics: [], explicitDonts: [],
  degreeNotes: { graduate: null, undergraduate: null, mba: null, phd: null },
  summary: "", sourceUrls: [{ title: "home", url: "https://www.nowherecollege.edu/" }],
});

const savedFetch = globalThis.fetch;
function stubRor(items: any[] | "fail") {
  globalThis.fetch = (async () => {
    if (items === "fail") throw new Error("ror offline");
    return new Response(JSON.stringify({ items }), { status: 200 });
  }) as any;
}
function restoreFetch() { globalThis.fetch = savedFetch; }

// ============================================================
async function main() {
  process.env.OPENAI_API_KEY = "test-key";

  await check("normalizeOfficialDomain strips scheme/www/path/port/case", () => {
    assert.equal(normalizeOfficialDomain("https://www.Stanford.EDU/grad/?x=1"), "stanford.edu");
    assert.equal(normalizeOfficialDomain("http://mit.edu:443/a/b"), "mit.edu");
    assert.equal(normalizeOfficialDomain("university-of-oxford.ac.uk"), "university-of-oxford.ac.uk");
    assert.equal(normalizeOfficialDomain("gmail.com"), null);
    assert.equal(normalizeOfficialDomain("wikipedia.org"), null);
    assert.equal(normalizeOfficialDomain("not a domain"), null);
    assert.equal(normalizeOfficialDomain(""), null);
    assert.equal(normalizeOfficialDomain(null), null);
  });

  await check("isOnDomainUrl allows subdomains, rejects lookalikes", () => {
    assert.equal(isOnDomainUrl("https://gradadmissions.stanford.edu/sop", "stanford.edu"), true);
    assert.equal(isOnDomainUrl("https://stanford.edu/", "stanford.edu"), true);
    assert.equal(isOnDomainUrl("http://www.stanford.edu/x", "stanford.edu"), true); // www is a real subdomain
    assert.equal(isOnDomainUrl("https://fakestanford.edu.evil.com/x", "stanford.edu"), false);
    assert.equal(isOnDomainUrl("https://shiksha.com/stanford", "stanford.edu"), false);
    assert.equal(isOnDomainUrl("ftp://stanford.edu/x", "stanford.edu"), false);
    assert.equal(isOnDomainUrl("not-a-url", "stanford.edu"), false);
  });

  await check("local dataset has ~10k global universities and matches", () => {
    assert.ok(localDirectory().length > 9000, `expected >9000, got ${localDirectory().length}`);
    const hits = searchLocalUniversities("stanford");
    assert.ok(hits.some(h => /stanford/i.test(h.name)), "expected Stanford in local index");
    assert.ok(searchLocalUniversities("oxford").length > 0);
  });

  // ---------- Layer 1: MySQL cache first ----------
  await check("search layer 1 — cached MySQL rows first + cachedStatus", async () => {
    seedDb();
    await upsertGuideline({
      domainKey: "stanford.edu", canonicalName: "Stanford University", country: "United States",
      officialDomain: "stanford.edu", lookupStatus: "FOUND",
      guidelines: { summary: "cached" }, sourceUrls: [{ title: "SOP", url: "https://gradadmissions.stanford.edu/sop" }],
    });
    const res = await searchUniversities(req("/api/profiler/universities/search?q=stanford", authed()));
    assert.equal(res.status, 200);
    const data = await res.json();
    const stanford = data.universities.find((u: any) => u.officialDomain === "stanford.edu");
    assert.ok(stanford, "cached stanford row should appear");
    assert.equal(stanford.cachedStatus, "FOUND");
    // local index entry deduped by domain — only one stanford.edu
    assert.equal(data.universities.filter((u: any) => u.officialDomain === "stanford.edu").length, 1);
  });

  await check("search empty q → up to 15 most recent cached", async () => {
    seedDb();
    for (let i = 0; i < 3; i++) {
      await upsertGuideline({ domainKey: `u${i}.edu`, canonicalName: `University ${i}`, officialDomain: `u${i}.edu`, lookupStatus: "FOUND", guidelines: {}, sourceUrls: [] });
    }
    const res = await searchUniversities(req("/api/profiler/universities/search?q=", authed()));
    const data = await res.json();
    assert.equal(data.universities.length, 3);
    assert.equal(data.universities[0].cachedStatus, "FOUND");
  });

  await check("search layer 2 — local dataset serves major universities", async () => {
    seedDb();
    stubRor("fail"); // must NOT be hit — plenty of local hits
    const res = await searchUniversities(req("/api/profiler/universities/search?q=harvard", authed()));
    restoreFetch();
    const data = await res.json();
    assert.ok(data.universities.some((u: any) => /harvard/i.test(u.canonicalName)));
  });

  // ---------- Layer 3: ROR fallback ----------
  await check("search layer 3 — ROR only when <5 local hits", async () => {
    seedDb();
    let fetchCalls = 0;
    globalThis.fetch = (async (url: any) => {
      fetchCalls++;
      assert.match(String(url), /api\.ror\.org\/v2\/organizations/);
      return new Response(JSON.stringify({
        items: [{
          names: [{ value: "Zzyzx Institute of Technology", types: ["ror_display"] }],
          links: [{ type: "website", value: "https://www.zzyzx-tech.edu.zw/" }],
          locations: [{ geonames_details: { country_name: "Zimbabwe" } }],
          types: ["education"],
        }],
      }), { status: 200 });
    }) as any;
    // q with zero local matches triggers ROR
    const res = await searchUniversities(req("/api/profiler/universities/search?q=zzyzx", authed()));
    const data = await res.json();
    assert.ok(fetchCalls >= 1, "ROR should have been queried");
    assert.ok(data.universities.some((u: any) => u.officialDomain === "zzyzx-tech.edu.zw"));
    // ROR offline → silent graceful fallback, still 200
    stubRor("fail");
    const res2 = await searchUniversities(req("/api/profiler/universities/search?q=qqqzzz", authed()));
    restoreFetch();
    assert.equal(res2.status, 200);
  });

  await check("manual add persists PENDING + appears in layer 1", async () => {
    seedDb();
    const res = await manualUniversity(req("/api/profiler/universities/manual",
      authed({ method: "POST", ...json({ canonicalName: "Tiny College", officialWebsite: "https://www.tinycollege.edu/about" }) })));
    assert.equal(res.status, 201);
    const created = (await res.json()).university;
    assert.equal(created.officialDomain, "tinycollege.edu");
    assert.equal(created.cachedStatus, "PENDING");
    const res2 = await searchUniversities(req("/api/profiler/universities/search?q=tiny", authed()));
    const data2 = await res2.json();
    const hit = data2.universities.find((u: any) => u.canonicalName === "Tiny College");
    assert.equal(hit.cachedStatus, "PENDING");
  });

  // ---------- strict official-domain-only web_search ----------
  await check("web_search payload locked to bare allowed_domains + include sources", async () => {
    seedDb();
    const calls: CallRec[] = [];
    const client = stubOpenAI(() => FOUND_RESULT, calls);
    const r = await resolveUniversityGuidelines({ universityName: "Stanford University", officialDomain: "stanford.edu", client });
    assert.equal(r.mode, "official_searched_now");
    const ws = calls.find(c => c.opts.tools?.some((t: any) => t.type === "web_search"));
    assert.ok(ws, "expected a web_search call");
    const tool = ws.opts.tools.find((t: any) => t.type === "web_search");
    assert.deepEqual(tool.filters, { allowed_domains: ["stanford.edu"] });
    assert.deepEqual(ws.opts.include, ["web_search_call.action.sources"]);
    // host guard: shiksha/reddit/evil-subdomain stripped; only on-domain remains
    assert.ok(r.sourceUrls!.every(u => isOnDomainUrl(u.url, "stanford.edu")));
    assert.equal(r.sourceUrls!.length, 1);
    assert.equal(r.sourceUrls![0].url, "https://gradadmissions.stanford.edu/sop");
    assert.equal(r.guidelines.requiredTopics.length, 2);
  });

  await check("zero valid on-domain URLs → NOT_FOUND + empty sources", async () => {
    seedDb();
    const badResult = JSON.stringify({
      ...JSON.parse(FOUND_RESULT),
      sourceUrls: [{ title: "agg", url: "https://collegedunia.com/x" }],
    });
    const calls: CallRec[] = [];
    const client = stubOpenAI(() => badResult, calls);
    const r = await resolveUniversityGuidelines({ universityName: "Obscure Tech", officialDomain: "obscuretech.edu", client });
    assert.equal(r.mode, "universal_fallback_searched");
    assert.equal(r.sourceUrls!.length, 0);
    const cached = await resolveUniversityGuidelines({ universityName: "Obscure Tech", officialDomain: "obscuretech.edu", client });
    assert.equal(cached.mode, "universal_fallback_cached");
    assert.equal(calls.filter(c => c.opts.tools).length, 1, "no second web_search");
  });

  await check("hasOfficialGuidelines=false → NOT_FOUND forever", async () => {
    seedDb();
    const calls: CallRec[] = [];
    const client = stubOpenAI(() => NOTFOUND_RESULT, calls);
    const r = await resolveUniversityGuidelines({ universityName: "Nowhere College", officialDomain: "nowherecollege.edu", client });
    assert.equal(r.mode, "universal_fallback_searched");
    const r2 = await resolveUniversityGuidelines({ universityName: "Nowhere College", officialDomain: "nowherecollege.edu", client });
    assert.equal(r2.mode, "universal_fallback_cached");
    assert.equal(calls.filter(c => c.opts.tools).length, 1);
  });

  await check("once-forever: 2nd lookup = official_cached, 0 OpenAI calls", async () => {
    seedDb();
    const calls: CallRec[] = [];
    const client = stubOpenAI(() => FOUND_RESULT, calls);
    await resolveUniversityGuidelines({ universityName: "Stanford University", officialDomain: "stanford.edu", client });
    calls.length = 0;
    const r2 = await resolveUniversityGuidelines({ universityName: "Stanford University", officialDomain: "stanford.edu", client });
    assert.equal(r2.mode, "official_cached");
    assert.equal(calls.length, 0, "cache hit must make zero OpenAI calls");
    assert.equal(r2.sourceUrls!.length, 1);
  });

  await check("concurrent lookups → strictly 1 web_search call", async () => {
    seedDb();
    const calls: CallRec[] = [];
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => { release = r; });
    const client = stubOpenAI(async (o: any) => {
      if (o.tools) await gate; // hold the search so both callers overlap
      return FOUND_RESULT;
    }, calls);
    const p1 = resolveUniversityGuidelines({ universityName: "Stanford University", officialDomain: "stanford.edu", client });
    const p2 = resolveUniversityGuidelines({ universityName: "Stanford University", officialDomain: "stanford.edu", client });
    await new Promise(r => setTimeout(r, 10));
    release!();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.mode, "official_searched_now");
    // second shares the in-flight promise — could be searched_now or already cached
    assert.ok(["official_searched_now", "official_cached"].includes(r2.mode));
    assert.equal(calls.filter(c => c.opts.tools).length, 1, "exactly one web_search");
  });

  await check("no officialDomain + unresolvable → NOT_FOUND, never web_searches", async () => {
    seedDb();
    stubRor([]); // ROR finds nothing
    const calls: CallRec[] = [];
    // canonicalize call returns not-confident → no domain
    const client = stubOpenAI((o: any) => {
      assert.ok(!o.tools, "web_search must never run without a domain");
      return JSON.stringify({ canonicalName: "", officialDomain: null, country: null, confident: false });
    }, calls);
    const r = await resolveUniversityGuidelines({ universityName: "qqqzzz no such school", client });
    restoreFetch();
    assert.equal(r.mode, "universal_fallback_searched");
    assert.equal(calls.filter(c => c.opts.tools).length, 0);
    // cached as NOT_FOUND under manual key
    const r2 = await resolveUniversityGuidelines({ universityName: "qqqzzz no such school", client });
    assert.equal(r2.mode, "universal_fallback_cached");
  });

  await check("blank university → universal_no_university, zero calls", async () => {
    seedDb();
    const calls: CallRec[] = [];
    const client = stubOpenAI(() => FOUND_RESULT, calls);
    const r = await resolveUniversityGuidelines({ universityName: "", client });
    assert.equal(r.mode, "universal_no_university");
    assert.deepEqual(r.guidelines, UNIVERSAL_SOP_GUIDELINES);
    assert.equal(calls.length, 0);
  });

  // ---------- generate-sop integration ----------
  const seedSopProfile = async (uniDomain: string | null) => createProfilerProfile({
    createdByConsultantId: COUNSELOR.id,
    candidateName: "Priya Sharma",
    targetUniversity: "Stanford University",
    targetProgram: "MS CS",
    profile: { name: "Priya Sharma", education: [], targetUniversityDomain: uniDomain },
    brief: { executiveSummary: "x" },
    englishCalibration: computeEnglishCalibration({ subScores: { writing: 6.5, overall: 6.5 } }),
  });

  await check("generate-sop injects official guidelines + IELTS tier + meta", async () => {
    seedDb();
    const rec = await seedSopProfile("stanford.edu");
    const calls: CallRec[] = [];
    stubOpenAI((o: any) => {
      if (o.tools) return FOUND_RESULT;
      const sys = o.input[0].content[0].text;
      assert.match(sys, /official guidelines published by Stanford University \(stanford\.edu\)/i);
      assert.match(sys, /Required prompts\/topics: Motivation for the field; Why Stanford/);
      assert.match(sys, /Explicit don'ts: Do not exceed two pages/);
      assert.match(sys, /LANGUAGE CALIBRATION/); // IELTS tier preserved
      assert.match(sys, /zero invention/i);
      return "Generated SOP draft text.";
    }, calls);
    const res = await generateSopRoute(req(`/api/profiler/profiles/${rec.id}/generate-sop`, authed({ method: "POST", ...json({}) })), idp(rec.id));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.sopMeta.guidelineResolution.mode, "official_searched_now");
    assert.equal(data.sopMeta.guidelineResolution.officialDomain, "stanford.edu");
    assert.equal(data.sopMeta.appliedTier, "BAND_6_5");
  });

  await check("generate-sop falls back to universal format when NOT_FOUND", async () => {
    seedDb();
    const rec = await createProfilerProfile({
      createdByConsultantId: COUNSELOR.id, candidateName: "Priya Sharma",
      targetUniversity: "Nowhere College",
      profile: { name: "Priya Sharma", education: [] },
      brief: { executiveSummary: "x" },
      englishCalibration: computeEnglishCalibration({ subScores: { writing: 6.5 } }),
    });
    const calls: CallRec[] = [];
    stubOpenAI((o: any) => {
      if (o.tools) return NOTFOUND_RESULT;
      const sys = o.input[0].content[0].text;
      assert.match(sys, /Universal SOP Format/);
      assert.match(sys, /Opening Hook & Field Motivation/);
      return "Draft.";
    }, calls);
    const res = await generateSopRoute(req(`/api/profiler/profiles/${rec.id}/generate-sop`, authed({ method: "POST", ...json({}) })), idp(rec.id));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.sopMeta.guidelineResolution.mode, "universal_fallback_searched");
  });

  // ---------- cache management routes ----------
  await check("list + resolve + patch + refresh routes", async () => {
    seedDb();
    await upsertGuideline({ domainKey: "stanford.edu", canonicalName: "Stanford University", officialDomain: "stanford.edu", lookupStatus: "FOUND", guidelines: { summary: "s" }, sourceUrls: [{ title: "SOP", url: "https://gradadmissions.stanford.edu/sop" }] });
    const list = await listGuidelines(req("/api/profiler/university-guidelines", authed()));
    const rows = (await list.json()).universities;
    assert.equal(rows.length, 1);
    const id = rows[0].id;

    const patchRes = await patchGuideline(req(`/api/profiler/university-guidelines/${id}`,
      authed({ method: "PATCH", ...json({ guidelines: { summary: "Edited note" }, sourceUrls: [{ title: "ok", url: "https://stanford.edu/x" }, { title: "bad", url: "https://evil.com/x" }] }) })),
      idp(id));
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()).university;
    assert.equal(patched.guidelines.summary, "Edited note");
    assert.equal(patched.sourceUrls.length, 1, "off-domain URL must be stripped by PATCH too");

    // non-admin refresh → 403
    const forbid = await refreshGuidelineRoute(req(`/api/profiler/university-guidelines/${id}/refresh`, authed({ method: "POST" })), idp(id));
    assert.equal(forbid.status, 403);
  });

  await check("admin refresh re-searches with domain lock", async () => {
    seedDb();
    const rec = await upsertGuideline({ domainKey: "stanford.edu", canonicalName: "Stanford University", officialDomain: "stanford.edu", lookupStatus: "NOT_FOUND", guidelines: {}, sourceUrls: [] });
    const calls: CallRec[] = [];
    stubOpenAI(() => FOUND_RESULT, calls);
    const res = await refreshGuidelineRoute(req(`/api/profiler/university-guidelines/${rec.id}/refresh`, authedAdmin({ method: "POST" })), idp(rec.id));
    assert.equal(res.status, 200);
    const u = (await res.json()).university;
    assert.equal(u.lookup_status ?? u.lookupStatus, "FOUND");
    const ws = calls.find(c => c.opts.tools);
    assert.deepEqual(ws.opts.tools[0].filters.allowed_domains, ["stanford.edu"]);
  });

  await check("Edit Rules on NOT_FOUND → team-wide official_cached at 0 calls", async () => {
    seedDb();
    const calls: CallRec[] = [];
    const client = stubOpenAI(() => NOTFOUND_RESULT, calls);
    const miss = await resolveUniversityGuidelines({ universityName: "Nowhere College", officialDomain: "nowherecollege.edu", client });
    assert.equal(miss.mode, "universal_fallback_searched");
    assert.ok(miss.universityId, "NOT_FOUND resolution must carry the row id for Edit Rules");
    const res = await patchGuideline(req(`/api/profiler/university-guidelines/${miss.universityId}`,
      authed({ method: "PATCH", ...json({
        lookupStatus: "FOUND",
        guidelines: { wordLimitMax: 800, requiredTopics: ["Why Nowhere"], formattingRules: [], explicitDonts: ["No quotes"], summary: "Saved by counselor" },
        sourceUrls: [{ title: "x", url: "https://admissions.nowherecollege.edu/sop" }, { title: "y", url: "https://quora.com/x" }],
      }) })), idp(miss.universityId!));
    assert.equal(res.status, 200);
    calls.length = 0;
    const hit = await resolveUniversityGuidelines({ universityName: "Nowhere College", officialDomain: "nowherecollege.edu", client });
    assert.equal(hit.mode, "official_cached");
    assert.equal(calls.length, 0, "saved rules must be served with zero OpenAI calls");
    assert.deepEqual(hit.guidelines.requiredTopics, ["Why Nowhere"]);
    assert.equal(hit.sourceUrls!.length, 1, "off-domain link stripped");
  });

  await check("PATCH full structured update + GET detail (plain DTO)", async () => {
    seedDb();
    const rec = await upsertGuideline({ domainKey: "mit.edu", canonicalName: "MIT", country: "United States", officialDomain: "mit.edu", lookupStatus: "NOT_FOUND", guidelines: {}, sourceUrls: [] });
    const res = await patchGuideline(req(`/api/profiler/university-guidelines/${rec.id}`, authed({ method: "PATCH", ...json({
      lookupStatus: "FOUND",
      guidelines: {
        summary: "  MIT wants a focused statement.  ",
        wordLimitMin: 500, wordLimitMax: "1000", pageLimit: "2",
        formattingRules: ["12pt font", "  ", 42],
        requiredTopics: ["Research interests", "Why MIT"],
        explicitDonts: ["No resume repetition"],
        degreeNotes: { graduate: "Name faculty", phd: "  ", mba: null, bogus: "dropped" },
      },
      sourceUrls: [
        { title: "Grad SOP", url: "https://gradadmissions.mit.edu/sop" },
        { title: "Lookalike", url: "https://mit.edu.evil.com/x" },
        { title: "Agg", url: "https://shiksha.com/mit" },
      ],
    }) })), idp(rec.id));
    assert.equal(res.status, 200);
    const body = await res.json();
    const u = body.university;
    assert.equal(u.lookupStatus, "FOUND");
    assert.equal(u.guidelines.summary, "MIT wants a focused statement.");
    assert.equal(u.guidelines.wordLimitMin, 500);
    assert.equal(u.guidelines.wordLimitMax, 1000, "numeric string accepted");
    assert.equal(u.guidelines.pageLimit, 2);
    assert.deepEqual(u.guidelines.formattingRules, ["12pt font"]);
    assert.deepEqual(u.guidelines.requiredTopics, ["Research interests", "Why MIT"]);
    assert.deepEqual(u.guidelines.explicitDonts, ["No resume repetition"]);
    assert.deepEqual(u.guidelines.degreeNotes, { undergraduate: null, graduate: "Name faculty", mba: null, phd: null });
    assert.deepEqual(u.sourceUrls.map((x: any) => x.url), ["https://gradadmissions.mit.edu/sop"]);
    assert.equal(body.droppedLinks, 2);
    // No internal fields leak to the client
    assert.equal(u.domainKey, undefined);
    assert.equal(u.domain_key, undefined);
    assert.equal(u.createdByConsultantId, undefined);

    const got = await getGuideline(req(`/api/profiler/university-guidelines/${rec.id}`, authed()), idp(rec.id));
    assert.equal(got.status, 200);
    const g = (await got.json()).university;
    assert.equal(g.guidelines.wordLimitMax, 1000);
    assert.equal(g.domainKey, undefined);
    assert.equal((await getGuideline(req("/api/profiler/university-guidelines/missing", authed()), idp("missing"))).status, 404);

    // Saved rules flow into the once-forever cache at 0 calls
    const calls: CallRec[] = [];
    const client = stubOpenAI(() => FOUND_RESULT, calls);
    const r = await resolveUniversityGuidelines({ universityName: "MIT", officialDomain: "mit.edu", client });
    assert.equal(r.mode, "official_cached");
    assert.equal(calls.length, 0);
    assert.equal((r.guidelines as any).degreeNotes.graduate, "Name faculty");

    // List endpoint returns the same plain DTO
    const list = (await (await listGuidelines(req("/api/profiler/university-guidelines", authed()))).json()).universities;
    assert.equal(list[0].domainKey, undefined);
    assert.equal(list[0].guidelines.pageLimit, 2);
  });

  await check("PATCH guards: Official Rules need a concrete rule; bad limits rejected", async () => {
    seedDb();
    const rec = await upsertGuideline({ domainKey: "yale.edu", canonicalName: "Yale", officialDomain: "yale.edu", lookupStatus: "NOT_FOUND", guidelines: {}, sourceUrls: [] });
    const patch = (body: any) => patchGuideline(req(`/api/profiler/university-guidelines/${rec.id}`, authed({ method: "PATCH", ...json(body) })), idp(rec.id));
    const noRules = await patch({ lookupStatus: "FOUND", guidelines: { summary: "Only a note" } });
    assert.equal(noRules.status, 400);
    assert.equal((await noRules.json()).code, "NO_RULES");
    assert.equal((await patch({ guidelines: { wordLimitMax: -5 } })).status, 400);
    assert.equal((await patch({ guidelines: { pageLimit: "two" } })).status, 400);
    assert.equal((await patch({ guidelines: { wordLimitMin: 900, wordLimitMax: 500 } })).status, 400);
    // Switching to Standard Format with no rules is fine, and limits can be cleared
    const std = await patch({ lookupStatus: "NOT_FOUND", guidelines: { summary: "Use standard", wordLimitMax: null } });
    assert.equal(std.status, 200);
    const u = (await std.json()).university;
    assert.equal(u.lookupStatus, "NOT_FOUND");
    assert.equal(u.guidelines.wordLimitMax, null);
  });

  // ---------- polish: prose/URL sanitizer, dedupe, country backfill ----------
  const CITE = "([ed.stanford.edu](https://ed.stanford.edu/admissions/sop?utm_source=openai))";

  await check("cleanProse strips inline markdown citations + tidies punctuation", () => {
    assert.equal(cleanProse(`Limit your statement to 2 pages ${CITE}.`), "Limit your statement to 2 pages.");
    assert.equal(cleanProse(`Explain fit [stanford.edu](https://stanford.edu/x) with faculty.`), "Explain fit with faculty.");
    assert.equal(cleanProse(`See the [GSE application guide](https://ed.stanford.edu/g) for details.`), "See the GSE application guide for details.");
    assert.equal(cleanProse(`One page (https://stanford.edu/a?utm_source=openai) only , please`), "One page only, please");
    assert.equal(cleanProse("Plain text stays plain."), "Plain text stays plain.");
  });

  await check("cleanUrl + curateSourceUrls: utm/#page stripped, titled wins, cited-first, cap 8", () => {
    assert.equal(cleanUrl("https://stanford.edu/a?utm_source=openai"), "https://stanford.edu/a");
    assert.equal(cleanUrl("https://stanford.edu/a?x=1&utm_source=openai"), "https://stanford.edu/a?x=1");
    const out = curateSourceUrls({
      primary: [
        { title: "https://ED.stanford.edu/sop/?utm_source=openai", url: "https://ED.stanford.edu/sop/?utm_source=openai" },
        { title: "Statement of Purpose — GSE", url: "https://ed.stanford.edu/sop#page=2" },
        { title: "Evil", url: "https://stanford.edu.evil.com/x" },
      ],
      fallback: [{ title: "Interviews", url: "https://ed.stanford.edu/interviews" }],
    }, "stanford.edu");
    assert.equal(out.length, 1, "raw + titled collapse; fallback ignored when cited exists");
    assert.equal(out[0].title, "Statement of Purpose — GSE");
    assert.ok(!out[0].url.includes("utm_source"));
    const many = Array.from({ length: 20 }, (_, i) => ({ title: `Page ${i}`, url: `https://stanford.edu/p${i}` }));
    assert.equal(curateSourceUrls({ primary: [] , fallback: many }, "stanford.edu").length, MAX_SOURCE_URLS);
  });

  await check("live search save: clean prose, deduped titled cited links, consulted list excluded", async () => {
    seedDb();
    const data = JSON.parse(FOUND_RESULT);
    data.summary = `Stanford wants a focused SOP of 1–2 pages ${CITE}.`;
    data.requiredTopics = [`Why Stanford ${CITE}`, "Research fit"];
    data.degreeNotes.graduate = `Address research fit ([stanford.edu](https://stanford.edu/g?utm_source=openai))`;
    data.sourceUrls = [
      { title: "https://gradadmissions.stanford.edu/sop?utm_source=openai", url: "https://gradadmissions.stanford.edu/sop?utm_source=openai" },
      { title: "Shiksha", url: "https://shiksha.com/x" },
    ];
    const consulted = Array.from({ length: 15 }, (_, i) => ({ type: "url", url: `https://stanford.edu/raw-${i}`, title: `Raw ${i}` }));
    const calls: CallRec[] = [];
    const client = stubOpenAI(() => ({
      output_text: JSON.stringify(data),
      output: [
        { type: "web_search_call", action: { type: "search", sources: consulted } },
        { type: "message", content: [{ type: "output_text", annotations: [
          { type: "url_citation", title: "Graduate SOP Guidelines", url: "https://gradadmissions.stanford.edu/sop/#page=2" },
          { type: "url_citation", title: "Reddit thread", url: "https://reddit.com/r/x" },
        ] }] },
      ],
      usage: { input_tokens: 5, output_tokens: 5 },
    }), calls);
    const r = await resolveUniversityGuidelines({ universityName: "Stanford University", officialDomain: "stanford.edu", client });
    assert.equal(r.mode, "official_searched_now");
    assert.equal(r.sourceUrls!.length, 1, "raw structured + titled citation → 1 entry; consulted excluded");
    assert.equal(r.sourceUrls![0].title, "Graduate SOP Guidelines");
    assert.ok(!r.sourceUrls![0].url.includes("utm_source"));
    const g: any = r.guidelines;
    assert.equal(g.summary, "Stanford wants a focused SOP of 1–2 pages.");
    assert.deepEqual(g.requiredTopics, ["Why Stanford", "Research fit"]);
    assert.equal(g.degreeNotes.graduate, "Address research fit");
    assert.equal(r.country, "United States", "country backfilled from local dataset");
    // persisted row is clean too
    const raw: any = Object.values((globalThis as any).__MOCK_DB.univGuidelines)[0];
    assert.ok(!String(raw.guidelines_json).includes("](http"));
    assert.ok(!String(raw.source_urls_json).includes("utm_source"));
    assert.equal(raw.country, "United States");
  });

  await check("live search: no cited links → falls back to consulted sources (max 8)", async () => {
    seedDb();
    const data = JSON.parse(FOUND_RESULT);
    data.sourceUrls = [];
    const consulted = Array.from({ length: 12 }, (_, i) => ({ type: "url", url: `https://stanford.edu/raw-${i}?utm_source=openai` }));
    const client = stubOpenAI(() => ({
      output_text: JSON.stringify(data),
      output: [{ type: "web_search_call", action: { sources: consulted } }],
      usage: { input_tokens: 1, output_tokens: 1 },
    }), []);
    const r = await resolveUniversityGuidelines({ universityName: "Stanford University", officialDomain: "stanford.edu", client });
    assert.equal(r.sourceUrls!.length, 8);
    assert.ok(r.sourceUrls!.every(u => !u.url.includes("utm_source")));
  });

  await check("legacy cached row is sanitized + country backfilled on READ (no re-search)", async () => {
    seedDb();
    (globalThis as any).__MOCK_DB.univGuidelines["legacy-1"] = {
      id: "legacy-1", domain_key: "stanford.edu", canonical_name: "Stanford University",
      country: null, official_domain: "stanford.edu", lookup_status: "FOUND",
      guidelines_json: JSON.stringify({
        summary: `Keep it to 2 pages ${CITE}.`, wordLimitMin: null, wordLimitMax: 1000, pageLimit: 2,
        formattingRules: [`12pt font ${CITE}`], requiredTopics: ["Why Stanford"], explicitDonts: [`Don't exceed 2 pages ${CITE}`],
        degreeNotes: { graduate: `Research fit ${CITE}`, undergraduate: null, mba: null, phd: null },
      }),
      source_urls_json: JSON.stringify([
        { title: "https://ed.stanford.edu/sop?utm_source=openai", url: "https://ed.stanford.edu/sop?utm_source=openai" },
        { title: "SOP guide", url: "https://ed.stanford.edu/sop/" },
        ...Array.from({ length: 12 }, (_, i) => ({ title: `Page ${i}`, url: `https://stanford.edu/p${i}` })),
      ]),
      search_model: "gpt-x", created_by_consultant_id: null, created_at: new Date(), updated_at: new Date(),
    };
    const res = await getGuideline(req("/api/profiler/university-guidelines/legacy-1", authed()), idp("legacy-1"));
    const u = (await res.json()).university;
    assert.equal(u.country, "United States");
    assert.equal(u.guidelines.summary, "Keep it to 2 pages.");
    assert.deepEqual(u.guidelines.formattingRules, ["12pt font"]);
    assert.deepEqual(u.guidelines.explicitDonts, ["Don't exceed 2 pages"]);
    assert.equal(u.guidelines.degreeNotes.graduate, "Research fit");
    assert.equal(u.sourceUrls.length, 8);
    assert.equal(u.sourceUrls[0].title, "SOP guide", "titled entry replaced the raw duplicate");
    assert.ok(u.sourceUrls.every((x: any) => !x.url.includes("utm_source")));
    // SOP generation reads the same clean record — 0 calls, clean prompt data
    const calls: CallRec[] = [];
    const r = await resolveUniversityGuidelines({ universityName: "Stanford University", officialDomain: "stanford.edu", client: stubOpenAI(() => "", calls) });
    assert.equal(r.mode, "official_cached");
    assert.equal(calls.length, 0);
    assert.ok(!JSON.stringify(r.guidelines).includes("](http"));
  });

  await check("country: persisted from combobox via resolve route; backfilled when absent", async () => {
    seedDb();
    assert.equal(countryForDomain("https://www.MIT.edu/"), "United States");
    assert.equal(countryForDomain("unknown-place.zz"), null);
    stubOpenAI(() => NOTFOUND_RESULT, []);
    const res = await resolveRoute(req("/api/profiler/university-guidelines/resolve", authed({ method: "POST", ...json({
      universityName: "Tiny Polytechnic", officialDomain: "tinypoly.edu.zz", country: "Atlantis",
    }) })));
    assert.equal(res.status, 200);
    const row: any = Object.values((globalThis as any).__MOCK_DB.univGuidelines).find((x: any) => x.domain_key === "tinypoly.edu.zz");
    assert.equal(row.country, "Atlantis");
    const rec = await upsertGuideline({ domainKey: "mit.edu", canonicalName: "MIT", officialDomain: "mit.edu", lookupStatus: "PENDING", guidelines: {}, sourceUrls: [] });
    assert.equal(rec.country, "United States");
  });

  // ---------- auth guards ----------
  await check("401 unauthenticated on all guidelines routes", async () => {
    seedDb();
    assert.equal((await searchUniversities(req("/api/profiler/universities/search?q=x"))).status, 401);
    assert.equal((await manualUniversity(req("/api/profiler/universities/manual", { method: "POST", ...json({ canonicalName: "X" }) }))).status, 401);
    assert.equal((await listGuidelines(req("/api/profiler/university-guidelines"))).status, 401);
    assert.equal((await resolveRoute(req("/api/profiler/university-guidelines/resolve", { method: "POST", ...json({ universityName: "X" }) }))).status, 401);
    assert.equal((await patchGuideline(req("/api/profiler/university-guidelines/id-1", { method: "PATCH", ...json({}) }), idp("id-1"))).status, 401);
    assert.equal((await getGuideline(req("/api/profiler/university-guidelines/id-1"), idp("id-1"))).status, 401);
    assert.equal((await refreshGuidelineRoute(req("/api/profiler/university-guidelines/id-1/refresh", { method: "POST" }), idp("id-1"))).status, 401);
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
