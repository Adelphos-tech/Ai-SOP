// ============================================================
// Smart Profiler — University Guidelines Engine
// "Search once, forever": the first lookup for an institution runs
// ONE official-domain-scoped OpenAI web_search; every later request
// is served from profiler_university_guidelines at 0 tokens (cache
// never auto-expires — only an explicit admin re-search refreshes).
//
// STRICT OFFICIAL-DOMAIN-ONLY rule: web_search is NEVER invoked
// without a verified officialDomain, and every returned source URL
// is re-validated server-side so aggregator/scraper domains can
// never slip into the cache.
// ============================================================
import { randomUUID } from "crypto";
import type OpenAI from "openai";
import { getDbPool } from "../application/db";
import { getOpenAIClient } from "../ai/openai-client";
import { emitEvent } from "../observability/events";
import UNIVERSITY_ROWS from "../../data/profiler/world-universities.json";

// ---------- schema (strictly additive — own table only) ----------

export const PROFILER_UNIVERSITY_GUIDELINES_SQL = `
CREATE TABLE IF NOT EXISTS profiler_university_guidelines (
  id VARCHAR(36) PRIMARY KEY,
  domain_key VARCHAR(255) UNIQUE NOT NULL,
  canonical_name VARCHAR(255) NOT NULL,
  country VARCHAR(120) DEFAULT NULL,
  official_domain VARCHAR(255) DEFAULT NULL,
  lookup_status VARCHAR(32) NOT NULL,
  guidelines_json JSON NOT NULL,
  source_urls_json JSON NOT NULL,
  search_model VARCHAR(64) DEFAULT NULL,
  created_by_consultant_id VARCHAR(36) DEFAULT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT NOW(3),
  updated_at DATETIME(3) NOT NULL DEFAULT NOW(3) ON UPDATE NOW(3),
  INDEX idx_univ_canonical (canonical_name),
  INDEX idx_univ_status (lookup_status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
`;

let _ensured: Promise<void> | null = null;
export function ensureGuidelinesTable(): Promise<void> {
  if (!_ensured) {
    _ensured = (async () => {
      const pool = getDbPool();
      await pool.execute(PROFILER_UNIVERSITY_GUIDELINES_SQL);
    })().catch((e) => { _ensured = null; throw e; });
  }
  return _ensured;
}

// ---------- types ----------

export type LookupStatus = "PENDING" | "FOUND" | "NOT_FOUND";

export interface UniversityGuidelines {
  wordLimitMin: number | null;
  wordLimitMax: number | null;
  pageLimit: number | null;
  formattingRules: string[];
  requiredTopics: string[];
  explicitDonts: string[];
  degreeNotes: { graduate?: string | null; undergraduate?: string | null; mba?: string | null; phd?: string | null };
  summary: string;
}

export interface SourceUrl { title: string; url: string; }

export interface GuidelineRecord {
  id: string;
  domainKey: string;
  canonicalName: string;
  country: string | null;
  officialDomain: string | null;
  lookupStatus: LookupStatus;
  guidelines: UniversityGuidelines | null;
  sourceUrls: SourceUrl[];
  searchModel: string | null;
  createdByConsultantId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DirectoryEntry { name: string; country: string; domain: string; }

export type GuidelineMode =
  | "official_cached"
  | "official_searched_now"
  | "universal_fallback_cached"
  | "universal_fallback_searched"
  | "universal_no_university";

export interface GuidelineResolution {
  mode: GuidelineMode;
  universityId?: string;
  canonicalName?: string;
  officialDomain?: string | null;
  country?: string | null;
  lookupStatus?: LookupStatus;
  summary?: string;
  sourceUrls?: SourceUrl[];
  /** Official extracted rules when FOUND, else the universal format. */
  guidelines: UniversityGuidelines | typeof UNIVERSAL_SOP_GUIDELINES;
}

// ---------- domain normalization ----------

const GENERIC_HOSTS = new Set([
  "gmail.com", "google.com", "yahoo.com", "bing.com", "youtube.com",
  "wikipedia.org", "linkedin.com", "facebook.com", "instagram.com",
  "twitter.com", "x.com", "reddit.com", "quora.com", "medium.com",
  "shiksha.com", "collegedunia.com", "yocket.com", "studyabroad.com",
]);

const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

/** "https://www.stanford.edu/grad/?x=1" → "stanford.edu"; null when invalid/generic. */
export function normalizeOfficialDomain(input: string | null | undefined): string | null {
  let s = (input ?? "").trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "")   // scheme
    .replace(/\/.*$/, "")                        // path/query
    .replace(/:.*$/, "")                         // port (or leftover scheme junk)
    .replace(/\.$/, "");
  if (s.startsWith("www.")) s = s.slice(4);
  if (!HOST_RE.test(s) || GENERIC_HOSTS.has(s)) return null;
  return s;
}

const slugify = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 200) || "unknown";

/** True only for URLs served by the official domain itself or a real subdomain. */
export function isOnDomainUrl(url: string, officialDomain: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const h = u.hostname.toLowerCase();
    return h === officialDomain || h.endsWith(`.${officialDomain}`);
  } catch {
    return false;
  }
}

// ---------- prose & URL sanitizers ----------

const MD_LINK_RE = /\[([^\]]*)\]\((https?:\/\/[^)\s]*)\)/g;
const CITATION_GROUP_RE = /\(\s*(?:\[[^\]]*\]\(https?:\/\/[^)\s]*\)[\s,;]*)+\)/g;
const DOMAIN_LIKE_RE = /^\s*(?:https?:\/\/)?(?:[\w-]+\.)+[a-z]{2,}(?:\/\S*)?\s*$/i;

/**
 * Strip inline Markdown citations / URLs the model sometimes leaves in
 * prose — e.g. "… 2 pages. ([ed.stanford.edu](https://ed.stanford.edu/x?utm_source=openai))"
 * — and tidy the leftover spacing/punctuation.
 */
export function cleanProse(input: string): string {
  if (typeof input !== "string") return input;
  return input
    .replace(CITATION_GROUP_RE, "")
    // [text](url): drop pure domain/URL labels, keep real link text
    .replace(MD_LINK_RE, (_m, text: string) => (DOMAIN_LIKE_RE.test(text) ? "" : text))
    .replace(/\(\s*https?:\/\/[^)\s]*\s*\)/g, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\(\s*\)/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([.,;:!?])/g, "$1")
    .replace(/([.,;])(?:\s*\1)+/g, "$1")
    .trim();
}

/** Clean every prose field of a guidelines object, preserving its shape. */
export function sanitizeGuidelineProse<T>(g: T): T {
  if (!g || typeof g !== "object") return g;
  const out: any = { ...(g as any) };
  if (typeof out.summary === "string") out.summary = cleanProse(out.summary);
  for (const k of ["formattingRules", "requiredTopics", "explicitDonts"]) {
    if (Array.isArray(out[k])) {
      out[k] = out[k].map((x: any) => (typeof x === "string" ? cleanProse(x) : x))
        .filter((x: any) => typeof x !== "string" || x.length > 0);
    }
  }
  if (out.degreeNotes && typeof out.degreeNotes === "object") {
    const d: any = { ...out.degreeNotes };
    for (const k of Object.keys(d)) {
      if (typeof d[k] === "string") d[k] = cleanProse(d[k]) || null;
    }
    out.degreeNotes = d;
  }
  return out;
}

/** Remove OpenAI tracking params (utm_source=openai) and an empty "?". */
export function cleanUrl(url: string): string {
  const raw = (url ?? "").trim();
  try {
    const u = new URL(raw);
    if (u.searchParams.get("utm_source") === "openai") u.searchParams.delete("utm_source");
    return u.toString();
  } catch {
    return raw;
  }
}

/** Dedupe key: host (case-insensitive) + path without trailing slash + query; no scheme/hash. */
function urlKey(url: string): string {
  try {
    const u = new URL(cleanUrl(url));
    const path = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.hostname.toLowerCase()}${path}${u.search}`;
  } catch {
    return url.trim().toLowerCase();
  }
}

const isTitled = (s: SourceUrl) => {
  const t = (s.title ?? "").trim();
  return !!t && !/^https?:\/\//i.test(t) && t !== s.url;
};

export const MAX_SOURCE_URLS = 8;

/**
 * Build the saved "Official Source Pages" list: verified on-domain only,
 * cited pages preferred (fallback list is used only when nothing was cited),
 * normalized + deduped with titled entries winning, capped at 8.
 */
export function curateSourceUrls(
  lists: { primary: SourceUrl[]; fallback?: SourceUrl[] },
  domain: string | null,
  cap = MAX_SOURCE_URLS,
): SourceUrl[] {
  const valid = (list: SourceUrl[] | undefined) => (list ?? []).filter((u) => {
    if (!u || typeof u.url !== "string" || !u.url.trim()) return false;
    const url = cleanUrl(u.url);
    return domain ? isOnDomainUrl(url, domain) : /^https?:\/\//i.test(url);
  });
  let pool = valid(lists.primary);
  if (!pool.length) pool = valid(lists.fallback);

  const byKey = new Map<string, SourceUrl>();
  for (const u of pool) {
    const url = cleanUrl(u.url);
    const title = typeof u.title === "string" ? cleanProse(u.title) : "";
    const entry: SourceUrl = { title: title || url, url };
    const key = urlKey(url);
    const prev = byKey.get(key);
    if (!prev || (!isTitled(prev) && isTitled(entry))) byKey.set(key, entry);
  }
  const all = [...byKey.values()];
  return [...all.filter(isTitled), ...all.filter((x) => !isTitled(x))].slice(0, cap);
}

let _countryByDomain: Map<string, string> | null = null;
/** Country for an official domain from the bundled ~10k dataset (or null). */
export function countryForDomain(domain: string | null | undefined): string | null {
  const d = normalizeOfficialDomain(domain);
  if (!d) return null;
  if (!_countryByDomain) {
    _countryByDomain = new Map();
    for (const e of localDirectory()) {
      const k = normalizeOfficialDomain(e.domain);
      if (k && e.country && !_countryByDomain.has(k)) _countryByDomain.set(k, e.country);
    }
  }
  return _countryByDomain.get(d) ?? null;
}

// ---------- universal fallback ----------

/** Used whenever there are no verified official guidelines — never invented. */
export const UNIVERSAL_SOP_GUIDELINES = {
  summary: "Universal SOP format — no university-specific official guidelines found.",
  structure: [
    "Opening Hook & Field Motivation",
    "Academic Foundation",
    "Projects & Work Impact",
    "Program & University Fit",
    "Short & Long-Term Career Goals & Closing",
  ],
  defaultWordLimit: 900,
} as const;

// ---------- row <-> domain ----------

const parseJson = (v: any) => (typeof v === "string" ? JSON.parse(v) : v);

function rowToRecord(r: any): GuidelineRecord {
  return {
    id: r.id,
    domainKey: r.domain_key,
    canonicalName: r.canonical_name,
    // Read-time backfill + sanitizing: legacy rows look clean without a re-search.
    country: (typeof r.country === "string" && r.country.trim()) ? r.country : countryForDomain(r.official_domain),
    officialDomain: r.official_domain ?? null,
    lookupStatus: r.lookup_status,
    guidelines: r.guidelines_json == null ? null : sanitizeGuidelineProse(parseJson(r.guidelines_json)),
    sourceUrls: r.source_urls_json == null ? [] : curateSourceUrls(
      { primary: parseJson(r.source_urls_json) ?? [] }, r.official_domain ?? null,
    ),
    searchModel: r.search_model ?? null,
    createdByConsultantId: r.created_by_consultant_id ?? null,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
  };
}

// ---------- client DTO (never exposes domain_key / creator ids) ----------

export interface GuidelineDto {
  id: string;
  canonicalName: string;
  country: string | null;
  officialDomain: string | null;
  lookupStatus: LookupStatus;
  guidelines: UniversityGuidelines;
  sourceUrls: SourceUrl[];
  updatedAt: string;
}

const strList = (v: any): string[] =>
  Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()) : [];
const numOrNull = (v: any): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const noteOrNull = (v: any): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

export function normalizeGuidelines(g: any): UniversityGuidelines {
  const d = g?.degreeNotes ?? {};
  return {
    wordLimitMin: numOrNull(g?.wordLimitMin),
    wordLimitMax: numOrNull(g?.wordLimitMax),
    pageLimit: numOrNull(g?.pageLimit),
    formattingRules: strList(g?.formattingRules),
    requiredTopics: strList(g?.requiredTopics),
    explicitDonts: strList(g?.explicitDonts),
    degreeNotes: {
      undergraduate: noteOrNull(d.undergraduate),
      graduate: noteOrNull(d.graduate),
      mba: noteOrNull(d.mba),
      phd: noteOrNull(d.phd),
    },
    summary: typeof g?.summary === "string" ? g.summary : "",
  };
}

/** True when the guidelines contain at least one concrete, usable rule. */
export function hasConcreteRules(g: UniversityGuidelines): boolean {
  return !!(g.wordLimitMin || g.wordLimitMax || g.pageLimit
    || g.requiredTopics.length || g.formattingRules.length || g.explicitDonts.length);
}

/** domain_key for a counselor-entered university: verified domain or a manual: slug. */
export function domainKeyForInput(canonicalName: string, officialDomain: string | null): string {
  return officialDomain ?? `manual:${slugify(canonicalName)}`;
}

export interface UniversityManagementDto extends GuidelineDto {
  /** "cached" = fetched via the official-domain search; "custom" = counselor-entered. */
  source: "cached" | "custom";
  /** Short plain-English chips, e.g. "500–800 words", "3 required topics". */
  highlights: string[];
  createdAt: string;
}

export function universityManagementDto(r: GuidelineRecord): UniversityManagementDto {
  const g = normalizeGuidelines(r.guidelines);
  const highlights: string[] = [];
  if (g.wordLimitMin && g.wordLimitMax) highlights.push(`${g.wordLimitMin}–${g.wordLimitMax} words`);
  else if (g.wordLimitMax) highlights.push(`Up to ${g.wordLimitMax} words`);
  else if (g.wordLimitMin) highlights.push(`At least ${g.wordLimitMin} words`);
  if (g.pageLimit) highlights.push(`Max ${g.pageLimit} page${g.pageLimit === 1 ? "" : "s"}`);
  if (g.requiredTopics.length) highlights.push(`${g.requiredTopics.length} required topic${g.requiredTopics.length === 1 ? "" : "s"}`);
  if (g.formattingRules.length) highlights.push(`${g.formattingRules.length} formatting rule${g.formattingRules.length === 1 ? "" : "s"}`);
  return {
    ...guidelineDto(r),
    source: r.searchModel ? "cached" : "custom",
    highlights,
    createdAt: r.createdAt,
  };
}

export function guidelineDto(r: GuidelineRecord): GuidelineDto {
  return {
    id: r.id,
    canonicalName: r.canonicalName,
    country: r.country,
    officialDomain: r.officialDomain,
    lookupStatus: r.lookupStatus,
    guidelines: normalizeGuidelines(r.guidelines),
    sourceUrls: r.sourceUrls ?? [],
    updatedAt: r.updatedAt,
  };
}

// ---------- store ----------

export async function findGuidelineByDomainKey(domainKey: string): Promise<GuidelineRecord | null> {
  await ensureGuidelinesTable();
  const pool = getDbPool();
  const [rows] = await pool.execute(
    `SELECT * FROM profiler_university_guidelines WHERE domain_key = ?`, [domainKey],
  );
  const row = (rows as any[])[0];
  return row ? rowToRecord(row) : null;
}

export async function findGuidelineByName(name: string): Promise<GuidelineRecord | null> {
  await ensureGuidelinesTable();
  const pool = getDbPool();
  const [rows] = await pool.execute(
    `SELECT * FROM profiler_university_guidelines WHERE LOWER(canonical_name) = LOWER(?) LIMIT 1`, [name],
  );
  const row = (rows as any[])[0];
  return row ? rowToRecord(row) : null;
}

export async function getGuidelineById(id: string): Promise<GuidelineRecord | null> {
  await ensureGuidelinesTable();
  const pool = getDbPool();
  const [rows] = await pool.execute(
    `SELECT * FROM profiler_university_guidelines WHERE id = ?`, [id],
  );
  const row = (rows as any[])[0];
  return row ? rowToRecord(row) : null;
}

export async function listGuidelines(q?: string, country?: string): Promise<GuidelineRecord[]> {
  await ensureGuidelinesTable();
  const pool = getDbPool();
  const like = `%${(q ?? "").trim()}%`;
  const countryKey = (country ?? "").trim();
  const [rows] = await pool.execute(
    `SELECT * FROM profiler_university_guidelines
      WHERE (? = '%%' OR canonical_name LIKE ? OR official_domain LIKE ? OR country LIKE ?)
        AND (? = '' OR LOWER(country) = LOWER(?))
      ORDER BY updated_at DESC LIMIT 500`,
    [like, like, like, like, countryKey, countryKey],
  );
  return (rows as any[]).map(rowToRecord);
}

/** Distinct countries across the cache — powers the country filter dropdown. */
export async function listGuidelineCountries(): Promise<string[]> {
  await ensureGuidelinesTable();
  const pool = getDbPool();
  const [rows] = await pool.execute(
    `SELECT DISTINCT country FROM profiler_university_guidelines
      WHERE country IS NOT NULL AND country != '' ORDER BY country`,
  );
  return (rows as any[]).map((r) => String(r.country)).filter(Boolean);
}

export async function deleteGuideline(id: string): Promise<boolean> {
  await ensureGuidelinesTable();
  const pool = getDbPool();
  const [result] = await pool.execute(
    `DELETE FROM profiler_university_guidelines WHERE id = ?`, [id],
  );
  return (result as any).affectedRows === 1;
}

/** Cache-first list for the combobox — matches name or domain. */
export async function searchCachedGuidelines(q: string, limit = 15): Promise<GuidelineRecord[]> {
  await ensureGuidelinesTable();
  const pool = getDbPool();
  const like = `%${(q ?? "").trim()}%`;
  const [rows] = await pool.execute(
    `SELECT * FROM profiler_university_guidelines
      WHERE (? = '%%' OR canonical_name LIKE ? OR official_domain LIKE ?)
      ORDER BY updated_at DESC LIMIT ?`,
    [like, like, like, limit],
  );
  return (rows as any[]).map(rowToRecord);
}

export async function upsertGuideline(input: {
  domainKey: string;
  canonicalName: string;
  country?: string | null;
  officialDomain?: string | null;
  lookupStatus: LookupStatus;
  guidelines?: any;
  sourceUrls?: SourceUrl[];
  searchModel?: string | null;
  createdByConsultantId?: string | null;
}): Promise<GuidelineRecord> {
  await ensureGuidelinesTable();
  const pool = getDbPool();
  input = {
    ...input,
    country: (input.country && input.country.trim()) || countryForDomain(input.officialDomain),
    guidelines: sanitizeGuidelineProse(input.guidelines ?? {}),
    sourceUrls: curateSourceUrls({ primary: input.sourceUrls ?? [] }, input.officialDomain ?? null),
  };
  const existing = await findGuidelineByDomainKey(input.domainKey);
  if (existing) {
    await pool.execute(
      `UPDATE profiler_university_guidelines
          SET canonical_name = ?, country = ?, official_domain = ?, lookup_status = ?,
              guidelines_json = ?, source_urls_json = ?, search_model = ?
        WHERE id = ?`,
      [
        input.canonicalName, input.country ?? null, input.officialDomain ?? null, input.lookupStatus,
        JSON.stringify(input.guidelines ?? {}), JSON.stringify(input.sourceUrls ?? []),
        input.searchModel ?? null, existing.id,
      ],
    );
    return (await getGuidelineById(existing.id))!;
  }
  const id = randomUUID();
  try {
    await pool.execute(
      `INSERT INTO profiler_university_guidelines
         (id, domain_key, canonical_name, country, official_domain, lookup_status,
          guidelines_json, source_urls_json, search_model, created_by_consultant_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id, input.domainKey, input.canonicalName, input.country ?? null,
        input.officialDomain ?? null, input.lookupStatus,
        JSON.stringify(input.guidelines ?? {}), JSON.stringify(input.sourceUrls ?? []),
        input.searchModel ?? null, input.createdByConsultantId ?? null,
      ],
    );
  } catch (e: any) {
    // Concurrent insert on the same domain_key — the other writer won; read it.
    if (e?.code === "ER_DUP_ENTRY") {
      const winner = await findGuidelineByDomainKey(input.domainKey);
      if (winner) return winner;
    }
    throw e;
  }
  return (await getGuidelineById(id))!;
}

export async function updateGuideline(id: string, patch: {
  canonicalName?: string;
  country?: string | null;
  officialDomain?: string | null;
  /** Internal — keep domain_key in step when officialDomain changes. */
  domainKey?: string;
  lookupStatus?: LookupStatus;
  guidelines?: any;
  sourceUrls?: SourceUrl[];
}): Promise<boolean> {
  await ensureGuidelinesTable();
  const pool = getDbPool();
  const cols: string[] = [];
  const params: any[] = [];
  if (patch.canonicalName !== undefined) { cols.push("canonical_name = ?"); params.push(patch.canonicalName); }
  if (patch.country !== undefined) { cols.push("country = ?"); params.push(patch.country); }
  if (patch.officialDomain !== undefined) { cols.push("official_domain = ?"); params.push(patch.officialDomain); }
  if (patch.domainKey !== undefined) { cols.push("domain_key = ?"); params.push(patch.domainKey); }
  if (patch.lookupStatus !== undefined) { cols.push("lookup_status = ?"); params.push(patch.lookupStatus); }
  if (patch.guidelines !== undefined) { cols.push("guidelines_json = ?"); params.push(JSON.stringify(sanitizeGuidelineProse(patch.guidelines))); }
  if (patch.sourceUrls !== undefined) { cols.push("source_urls_json = ?"); params.push(JSON.stringify(curateSourceUrls({ primary: patch.sourceUrls }, null))); }
  if (!cols.length) return false;
  params.push(id);
  const [result] = await pool.execute(
    `UPDATE profiler_university_guidelines SET ${cols.join(", ")} WHERE id = ?`, params,
  );
  return (result as any).affectedRows === 1;
}

// ---------- local ~10k dataset index (server-only) ----------

interface RawRow extends Array<string> { 0: string; 1: string; 2: string; }
let _dir: DirectoryEntry[] | null = null;
export function localDirectory(): DirectoryEntry[] {
  if (!_dir) {
    _dir = (UNIVERSITY_ROWS as unknown as RawRow[])
      .filter((r) => r[0] && r[2])
      .map(([name, country, domain]) => ({ name, country, domain }));
  }
  return _dir;
}

const normName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Fast token/prefix/substring match on name, domain and country. */
export function searchLocalUniversities(q: string, limit = 15): DirectoryEntry[] {
  const query = q.trim().toLowerCase();
  if (!query) return [];
  const tokens = query.split(/\s+/);
  const scored: { e: DirectoryEntry; s: number }[] = [];
  for (const e of localDirectory()) {
    const name = e.name.toLowerCase();
    const dom = e.domain.toLowerCase();
    const ctry = e.country.toLowerCase();
    if (!tokens.every((t) => name.includes(t) || dom.includes(t) || ctry.includes(t))) continue;
    let s = 0;
    if (name.startsWith(query)) s += 4;
    if (name.includes(query)) s += 2;
    if (dom.startsWith(query)) s += 2;
    if (dom.includes(query)) s += 1;
    if (ctry.includes(query)) s += 0.5;
    scored.push({ e, s });
  }
  return scored.sort((a, b) => b.s - a.s).slice(0, limit).map((x) => x.e);
}

// ---------- ROR v2 live fallback ----------

const ROR_TIMEOUT_MS = 3_000;

export async function searchRorApi(q: string, limit = 15): Promise<DirectoryEntry[]> {
  const query = q.trim();
  if (query.length < 2) return [];
  try {
    const res = await fetch(
      `https://api.ror.org/v2/organizations?query=${encodeURIComponent(query)}&filter=types:education`,
      { signal: AbortSignal.timeout(ROR_TIMEOUT_MS) },
    );
    if (!res.ok) return [];
    const data: any = await res.json();
    const items: any[] = Array.isArray(data?.items) ? data.items : [];
    const out: DirectoryEntry[] = [];
    for (const it of items) {
      const name: string =
        it?.names?.find((n: any) => n?.types?.includes?.("ror_display"))?.value
        ?? it?.names?.[0]?.value ?? "";
      const website = (it?.links ?? []).find((l: any) => l?.type === "website")?.value;
      const domain = normalizeOfficialDomain(website);
      if (!name || !domain) continue;
      const country = it?.locations?.[0]?.geonames_details?.country_name ?? null;
      out.push({ name, country, domain });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return []; // offline / rate-limited / timeout — silent graceful fallback
  }
}

// ---------- last-resort AI canonicalization (no web search) ----------

export const canonicalizeModel = () =>
  process.env.OPENAI_MODEL_PROFILER_CANONICALIZE || "gpt-4.1-mini";

const CANON_SCHEMA = {
  name: "profiler_univ_canonicalize",
  strict: true,
  schema: {
    type: "object", additionalProperties: false,
    required: ["canonicalName", "officialDomain", "country", "confident"],
    properties: {
      canonicalName: { type: "string" },
      officialDomain: { anyOf: [{ type: "string" }, { type: "null" }] },
      country: { anyOf: [{ type: "string" }, { type: "null" }] },
      confident: { type: "boolean" },
    },
  },
} as const;

async function canonicalizeViaAi(client: OpenAI, universityName: string): Promise<DirectoryEntry | null> {
  try {
    const res: any = await (client as any).responses.create({
      model: canonicalizeModel(),
      input: [
        { role: "system", content: [{ type: "input_text", text: "Identify the real university the counselor typed. Return its canonical English name, its OFFICIAL root domain (e.g. mit.edu — never a subdomain, aggregator or social site), its country, and whether you are confident. When not confident, return confident=false and null domain — never guess." }] },
        { role: "user", content: [{ type: "input_text", text: universityName }] },
      ],
      text: { format: { type: "json_schema", name: CANON_SCHEMA.name, strict: true, schema: CANON_SCHEMA.schema } },
      max_output_tokens: 120,
    }, { signal: AbortSignal.timeout(15_000), timeout: 15_000, maxRetries: 0 });
    const text = res?.output_text ?? "";
    if (!text) return null;
    const d = JSON.parse(text);
    if (!d?.confident) return null;
    const domain = normalizeOfficialDomain(d.officialDomain);
    if (!domain) return null;
    return { name: d.canonicalName?.trim() || universityName, country: d.country ?? null, domain };
  } catch {
    return null;
  }
}

// ---------- OpenAI official-domain-only web_search ----------

export const guidelineSearchModel = () =>
  process.env.OPENAI_MODEL_PROFILER_SEARCH || process.env.OPENAI_MODEL_PROFILER_SOP || "gpt-6.1-sol";

const GUIDELINES_SCHEMA = {
  name: "profiler_univ_guidelines",
  strict: true,
  schema: {
    type: "object", additionalProperties: false,
    required: ["hasOfficialGuidelines", "wordLimitMin", "wordLimitMax", "pageLimit",
      "formattingRules", "requiredTopics", "explicitDonts", "degreeNotes", "summary", "sourceUrls"],
    properties: {
      hasOfficialGuidelines: { type: "boolean" },
      wordLimitMin: { anyOf: [{ type: "number" }, { type: "null" }] },
      wordLimitMax: { anyOf: [{ type: "number" }, { type: "null" }] },
      pageLimit: { anyOf: [{ type: "number" }, { type: "null" }] },
      formattingRules: { type: "array", items: { type: "string" } },
      requiredTopics: { type: "array", items: { type: "string" } },
      explicitDonts: { type: "array", items: { type: "string" } },
      degreeNotes: {
        type: "object", additionalProperties: false,
        required: ["graduate", "undergraduate", "mba", "phd"],
        properties: {
          graduate: { anyOf: [{ type: "string" }, { type: "null" }] },
          undergraduate: { anyOf: [{ type: "string" }, { type: "null" }] },
          mba: { anyOf: [{ type: "string" }, { type: "null" }] },
          phd: { anyOf: [{ type: "string" }, { type: "null" }] },
        },
      },
      summary: { type: "string" },
      sourceUrls: {
        type: "array",
        items: {
          type: "object", additionalProperties: false, required: ["title", "url"],
          properties: { title: { type: "string" }, url: { type: "string" } },
        },
      },
    },
  },
} as const;

const SEARCH_SYSTEM = (domain: string) => `You extract a university's OFFICIALLY PUBLISHED Statement of Purpose / Personal Statement guidelines.
You may ONLY use pages hosted on the official domain ${domain} or its subdomains (e.g. gradadmissions.${domain}).
Extract: word/page limits, formatting rules, required prompts/questions or topics, explicit don'ts, and degree-specific notes (graduate, undergraduate, mba, phd).
If ${domain} does not publish official SOP guidelines, return hasOfficialGuidelines=false — NEVER guess, infer, or borrow rules from other sites.
sourceUrls must list ONLY the ${domain} pages actually consulted — never third-party aggregators.
Write every text field (summary, formattingRules, requiredTopics, explicitDonts, degreeNotes) as clean plain text — NO Markdown links, inline citations or URLs inside the prose. URLs belong ONLY in sourceUrls.`;

interface GuidelineSearchResult {
  data: any | null;
  /** url_citation annotations — pages the answer actually cites. */
  citedUrls: SourceUrl[];
  /** web_search_call.action.sources — everything consulted (fallback only). */
  consultedUrls: SourceUrl[];
  usage: { inputTokens: number; outputTokens: number };
}

/** Host-guarded, deduped, cited-first source list for a search result. */
function curateSearchSources(search: GuidelineSearchResult, domain: string): SourceUrl[] {
  const structured: SourceUrl[] = Array.isArray(search.data?.sourceUrls) ? search.data.sourceUrls : [];
  return curateSourceUrls({ primary: [...structured, ...search.citedUrls], fallback: search.consultedUrls }, domain);
}

async function searchOfficialGuidelines(client: OpenAI, domain: string, canonicalName: string): Promise<GuidelineSearchResult> {
  const usage = { inputTokens: 0, outputTokens: 0 };
  const res: any = await (client as any).responses.create({
    model: guidelineSearchModel(),
    input: [
      { role: "system", content: [{ type: "input_text", text: SEARCH_SYSTEM(domain) }] },
      { role: "user", content: [{ type: "input_text", text: `University: ${canonicalName}\nOfficial domain: ${domain}\nReturn the official SOP/Personal Statement guidelines found on this domain only.` }] },
    ],
    tools: [{ type: "web_search", filters: { allowed_domains: [domain] } }],
    include: ["web_search_call.action.sources"],
    text: { format: { type: "json_schema", name: GUIDELINES_SCHEMA.name, strict: true, schema: GUIDELINES_SCHEMA.schema } },
    max_output_tokens: 4000,
  }, { signal: AbortSignal.timeout(90_000), timeout: 90_000, maxRetries: 0 });

  usage.inputTokens = res?.usage?.input_tokens ?? 0;
  usage.outputTokens = res?.usage?.output_tokens ?? 0;

  // Cited pages (url_citation annotations) are kept separate from the raw
  // consulted list (web_search_call.action.sources), which is only a fallback.
  const cited: SourceUrl[] = [];
  const consulted: SourceUrl[] = [];
  const push = (list: SourceUrl[], url: any, title?: any) => {
    if (typeof url === "string" && url) list.push({ url, title: typeof title === "string" ? title : url });
  };
  for (const item of res?.output ?? []) {
    if (item?.type === "web_search_call") {
      for (const s of item?.action?.sources ?? []) push(consulted, s?.url, s?.title);
    }
    for (const c of item?.content ?? []) {
      for (const a of c?.annotations ?? []) {
        if (a?.type === "url_citation") push(cited, a?.url, a?.title);
      }
    }
  }

  const text = res?.output_text ?? "";
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { data, citedUrls: cited, consultedUrls: consulted, usage };
}

// ---------- domain resolution ----------

interface DomainGuess { domain: string | null; canonicalName: string; country: string | null; }

async function resolveDomainForName(name: string, client: OpenAI | null): Promise<DomainGuess> {
  // 1. cache by exact canonical name
  const cached = await findGuidelineByName(name);
  if (cached) {
    return { domain: cached.officialDomain, canonicalName: cached.canonicalName, country: cached.country };
  }
  // 2. local ~10k index — exact or unambiguous match
  const locals = searchLocalUniversities(name, 3);
  const exact = locals.find((e) => normName(e.name) === normName(name));
  if (exact) return { domain: normalizeOfficialDomain(exact.domain), canonicalName: exact.name, country: exact.country };
  if (locals.length === 1 && normName(locals[0].name).startsWith(normName(name))) {
    return { domain: normalizeOfficialDomain(locals[0].domain), canonicalName: locals[0].name, country: locals[0].country };
  }
  // 3. ROR v2
  const rors = await searchRorApi(name, 3);
  const rorExact = rors.find((e) => normName(e.name) === normName(name));
  if (rorExact) return { domain: normalizeOfficialDomain(rorExact.domain), canonicalName: rorExact.name, country: rorExact.country };
  if (rors.length === 1) return { domain: normalizeOfficialDomain(rors[0].domain), canonicalName: rors[0].name, country: rors[0].country };
  // 4. last resort — one tiny no-search canonicalization call
  if (client) {
    const ai = await canonicalizeViaAi(client, name);
    if (ai) return { domain: ai.domain, canonicalName: ai.name, country: ai.country };
  }
  return { domain: null, canonicalName: name, country: null };
}

// ---------- resolution engine (cache-first, once-in-a-lifetime) ----------

const inflight = new Map<string, Promise<GuidelineResolution>>();

function resolutionFromRecord(rec: GuidelineRecord, cached: boolean): GuidelineResolution {
  if (rec.lookupStatus === "FOUND") {
    return {
      mode: cached ? "official_cached" : "official_searched_now",
      universityId: rec.id,
      canonicalName: rec.canonicalName,
      officialDomain: rec.officialDomain,
      country: rec.country,
      lookupStatus: "FOUND",
      summary: rec.guidelines?.summary,
      sourceUrls: rec.sourceUrls,
      guidelines: rec.guidelines ?? ({} as UniversityGuidelines),
    };
  }
  return {
    mode: cached ? "universal_fallback_cached" : "universal_fallback_searched",
    universityId: rec.id,
    canonicalName: rec.canonicalName,
    officialDomain: rec.officialDomain,
    country: rec.country,
    lookupStatus: "NOT_FOUND",
    guidelines: UNIVERSAL_SOP_GUIDELINES as unknown as UniversityGuidelines,
    sourceUrls: [],
  };
}

async function resolveLocked(domainKey: string, ctx: {
  domain: string | null;
  canonicalName: string;
  country: string | null;
  client: OpenAI | null;
  consultantId?: string | null;
}): Promise<GuidelineResolution> {
  const existing = await findGuidelineByDomainKey(domainKey);
  if (existing?.lookupStatus === "FOUND" || existing?.lookupStatus === "NOT_FOUND") {
    return resolutionFromRecord(existing, true); // 0 tokens, never expires
  }

  // ---- no verified domain: record NOT_FOUND once, universal forever ----
  if (!ctx.domain) {
    const rec = await upsertGuideline({
      domainKey, canonicalName: ctx.canonicalName, country: ctx.country,
      officialDomain: null, lookupStatus: "NOT_FOUND",
      guidelines: {}, sourceUrls: [], createdByConsultantId: ctx.consultantId ?? null,
    });
    emitEvent("profilerUniversitySearch", { university: domainKey, status: "NOT_FOUND", reason: "no_official_domain", stage: "profilerUniversitySearch" });
    return resolutionFromRecord(rec, false);
  }

  const client = ctx.client ?? getOpenAIClient();
  if (!client) {
    // AI not configured — don't poison the cache with a negative.
    return {
      mode: "universal_fallback_searched",
      canonicalName: ctx.canonicalName, officialDomain: ctx.domain, country: ctx.country,
      guidelines: UNIVERSAL_SOP_GUIDELINES as unknown as UniversityGuidelines,
      sourceUrls: [],
    };
  }

  // ---- the one-and-only official-domain-scoped web_search ----
  const model = guidelineSearchModel();
  let search: GuidelineSearchResult;
  try {
    search = await searchOfficialGuidelines(client, ctx.domain, ctx.canonicalName);
  } catch {
    search = { data: null, citedUrls: [], consultedUrls: [], usage: { inputTokens: 0, outputTokens: 0 } };
  }

  // ---- mandatory server-side host guard ----
  const sourceUrls = curateSearchSources(search, ctx.domain);

  const hasRules = !!search.data?.hasOfficialGuidelines && !!(
    (search.data.requiredTopics?.length ?? 0)
    + (search.data.explicitDonts?.length ?? 0)
    + (search.data.formattingRules?.length ?? 0)
    + (search.data.wordLimitMax ?? search.data.wordLimitMin ?? search.data.pageLimit ?? 0)
  );

  const status: LookupStatus = hasRules && sourceUrls.length > 0 ? "FOUND" : "NOT_FOUND";
  const rec = await upsertGuideline({
    domainKey,
    canonicalName: search.data?.canonicalName?.trim?.() || ctx.canonicalName,
    country: ctx.country,
    officialDomain: ctx.domain,
    lookupStatus: status,
    guidelines: status === "FOUND" ? {
      wordLimitMin: search.data.wordLimitMin ?? null,
      wordLimitMax: search.data.wordLimitMax ?? null,
      pageLimit: search.data.pageLimit ?? null,
      formattingRules: search.data.formattingRules ?? [],
      requiredTopics: search.data.requiredTopics ?? [],
      explicitDonts: search.data.explicitDonts ?? [],
      degreeNotes: search.data.degreeNotes ?? {},
      summary: search.data.summary ?? "",
    } : {},
    sourceUrls: status === "FOUND" ? sourceUrls : [],
    searchModel: model,
    createdByConsultantId: ctx.consultantId ?? null,
  });

  emitEvent("profilerUniversitySearch", {
    university: domainKey, status, model,
    inputTokens: search.usage.inputTokens, outputTokens: search.usage.outputTokens,
    stage: "profilerUniversitySearch",
  });

  return resolutionFromRecord(rec, false);
}

/**
 * Resolve official SOP guidelines for a university. Cache-first, strictly
 * once-per-institution-forever; concurrent callers share one search.
 */
export function resolveUniversityGuidelines(opts: {
  universityName?: string | null;
  officialDomain?: string | null;
  country?: string | null;
  client?: OpenAI | null;
  consultantId?: string | null;
}): Promise<GuidelineResolution> {
  const name = (opts.universityName ?? "").trim();
  if (!name) {
    return Promise.resolve({
      mode: "universal_no_university",
      guidelines: UNIVERSAL_SOP_GUIDELINES as unknown as UniversityGuidelines,
      sourceUrls: [],
    });
  }

  // Dedupe under two keys: the raw name (covers the pre-resolution
  // window) and the final domain_key (covers two different spellings
  // resolving to the same institution).
  const guessKey = `lookup:${normName(name)}`;
  const pendingGuess = inflight.get(guessKey);
  if (pendingGuess) return pendingGuess;

  const p = (async (): Promise<GuidelineResolution> => {
    let domain = normalizeOfficialDomain(opts.officialDomain);
    let canonicalName = name;
    let country: string | null = (opts.country && opts.country.trim()) || countryForDomain(domain);
    if (!domain) {
      const guess = await resolveDomainForName(name, opts.client ?? null);
      domain = guess.domain;
      canonicalName = guess.canonicalName || name;
      country = guess.country;
    }

    const domainKey = domain ?? `manual:${slugify(canonicalName)}`;
    const pending = inflight.get(domainKey);
    if (pending) return pending;

    const rp = resolveLocked(domainKey, {
      domain, canonicalName, country,
      client: opts.client ?? null,
      consultantId: opts.consultantId ?? null,
    }).finally(() => inflight.delete(domainKey));
    inflight.set(domainKey, rp);
    return rp;
  })().finally(() => inflight.delete(guessKey));
  inflight.set(guessKey, p);
  return p;
}

// ---------- manual registration + admin refresh ----------

/** Combobox "+ Add manually" — a PENDING row so it appears in Layer 1 for everyone. */
export async function registerManualUniversity(input: {
  canonicalName: string;
  country?: string | null;
  officialWebsite?: string | null;
  consultantId?: string | null;
}): Promise<GuidelineRecord> {
  const domain = normalizeOfficialDomain(input.officialWebsite);
  const canonicalName = input.canonicalName.trim();
  const domainKey = domain ?? `manual:${slugify(canonicalName)}`;
  return upsertGuideline({
    domainKey,
    canonicalName,
    country: input.country?.trim() || null,
    officialDomain: domain,
    lookupStatus: "PENDING",
    guidelines: {}, sourceUrls: [],
    createdByConsultantId: input.consultantId ?? null,
  });
}

/** Admin-only explicit re-search — the ONLY way a cached row is ever re-looked-up. */
export async function refreshGuideline(id: string): Promise<GuidelineRecord | null> {
  const rec = await getGuidelineById(id);
  if (!rec) return null;
  const client = getOpenAIClient();
  if (rec.officialDomain && client) {
    const search = await searchOfficialGuidelines(client, rec.officialDomain, rec.canonicalName).catch(() => null);
    if (search?.data?.hasOfficialGuidelines) {
      const verified = curateSearchSources(search, rec.officialDomain);
      if (verified.length) {
        await updateGuideline(rec.id, {
          lookupStatus: "FOUND",
          guidelines: {
            wordLimitMin: search.data.wordLimitMin ?? null,
            wordLimitMax: search.data.wordLimitMax ?? null,
            pageLimit: search.data.pageLimit ?? null,
            formattingRules: search.data.formattingRules ?? [],
            requiredTopics: search.data.requiredTopics ?? [],
            explicitDonts: search.data.explicitDonts ?? [],
            degreeNotes: search.data.degreeNotes ?? {},
            summary: search.data.summary ?? "",
          },
          sourceUrls: verified,
        });
        emitEvent("profilerUniversitySearch", { university: rec.domainKey, status: "FOUND", reason: "admin_refresh", stage: "profilerUniversitySearch" });
        return getGuidelineById(id);
      }
    }
  }
  await updateGuideline(rec.id, { lookupStatus: "NOT_FOUND", sourceUrls: [] });
  emitEvent("profilerUniversitySearch", { university: rec.domainKey, status: "NOT_FOUND", reason: "admin_refresh", stage: "profilerUniversitySearch" });
  return getGuidelineById(id);
}
