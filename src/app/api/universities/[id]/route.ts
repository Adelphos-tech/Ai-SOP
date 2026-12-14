// ============================================================
// GET    /api/universities/[id] — full record + parsed guidelines.
// PATCH  /api/universities/[id] — edit metadata & guideline fields;
//        { action: "refresh" } re-fetches via the existing
//        official-domain lookup pipeline.
// DELETE /api/universities/[id] — remove a cached/custom entry
//        (profiles only keep the university's name as text).
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import {
  getGuidelineById, updateGuideline, deleteGuideline, refreshGuideline,
  findGuidelineByDomainKey, isOnDomainUrl, normalizeOfficialDomain,
  normalizeGuidelines, hasConcreteRules, domainKeyForInput,
  guidelineDto, universityManagementDto,
} from "@/lib/profiler/university-guidelines";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const STATUSES = new Set(["PENDING", "FOUND", "NOT_FOUND"]);
const MAX_ITEMS = 30;
const MAX_TEXT = 4000;

const cleanList = (v: any) => (Array.isArray(v)
  ? v.filter((s) => typeof s === "string" && s.trim()).map((s: string) => s.trim().slice(0, 500)).slice(0, MAX_ITEMS)
  : undefined);
const cleanNum = (v: any): number | null | undefined => {
  if (v === null || v === "") return null;
  const n = typeof v === "string" ? Number(v.trim()) : v;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n * 10) / 10 : undefined;
};
const cleanNote = (v: any) => (typeof v === "string" && v.trim() ? v.trim().slice(0, MAX_TEXT) : null);

export async function GET(request: NextRequest, { params }: Params) {
  try {
    await requireUser(request);
    const { id } = await params;
    const rec = await getGuidelineById(id);
    if (!rec) return jsonNoStore({ error: "University not found.", code: "NOT_FOUND" }, { status: 404 });
    return jsonNoStore({ university: universityManagementDto(rec) });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("university get error:", error);
    return jsonNoStore({ error: "Failed to load this university.", code: "GET_ERROR" }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest, { params }: Params) {
  try {
    await requireUser(request);
    const { id } = await params;
    const existing = await getGuidelineById(id);
    if (!existing) return jsonNoStore({ error: "University not found.", code: "NOT_FOUND" }, { status: 404 });

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonNoStore({ error: "Expected a JSON body.", code: "BAD_REQUEST" }, { status: 400 });
    }

    // ---- { action: "refresh" } — re-run the official-domain lookup ----
    if (body.action === "refresh") {
      if (!existing.officialDomain) {
        return jsonNoStore({
          error: "Add the university's official website first — guidelines can only be fetched from its own domain.",
          code: "NO_DOMAIN",
        }, { status: 400 });
      }
      const rec = await refreshGuideline(id);
      return jsonNoStore({ university: universityManagementDto(rec!) });
    }

    const patch: Parameters<typeof updateGuideline>[1] = {};
    const nextName = typeof body.canonicalName === "string" && body.canonicalName.trim()
      ? body.canonicalName.trim() : existing.canonicalName;
    if (typeof body.canonicalName === "string" && body.canonicalName.trim()) patch.canonicalName = nextName;
    if (body.country !== undefined) patch.country = typeof body.country === "string" && body.country.trim() ? body.country.trim().slice(0, 120) : null;
    if (body.lookupStatus !== undefined && STATUSES.has(body.lookupStatus)) patch.lookupStatus = body.lookupStatus;

    // ---- website/domain edits keep domain_key in step ----
    if (body.officialDomain !== undefined || body.officialWebsite !== undefined) {
      const raw = typeof body.officialDomain === "string" ? body.officialDomain : body.officialWebsite;
      const domain = raw === null || raw === "" ? null : normalizeOfficialDomain(raw);
      if (raw && !domain) {
        return jsonNoStore({ error: "That doesn't look like a valid website — e.g. stanford.edu.", code: "BAD_DOMAIN" }, { status: 400 });
      }
      const nextKey = domainKeyForInput(nextName, domain);
      if (nextKey !== existing.domainKey) {
        const clash = await findGuidelineByDomainKey(nextKey);
        if (clash && clash.id !== existing.id) {
          return jsonNoStore({ error: `${clash.canonicalName} already uses that website.`, code: "DUPLICATE", existingId: clash.id }, { status: 409 });
        }
        patch.officialDomain = domain;
        patch.domainKey = nextKey;
      }
    }

    let merged = normalizeGuidelines(existing.guidelines);
    if (body.guidelines !== undefined && body.guidelines && typeof body.guidelines === "object") {
      const g = body.guidelines;
      const next = { ...merged, degreeNotes: { ...merged.degreeNotes } };
      if (typeof g.summary === "string") next.summary = g.summary.trim().slice(0, MAX_TEXT);
      for (const k of ["formattingRules", "requiredTopics", "explicitDonts"] as const) {
        const list = cleanList(g[k]);
        if (list) next[k] = list;
      }
      for (const k of ["wordLimitMin", "wordLimitMax", "pageLimit"] as const) {
        if (g[k] === undefined) continue;
        const n = cleanNum(g[k]);
        if (n === undefined) {
          return jsonNoStore({ error: "Word and page limits must be positive numbers.", code: "BAD_LIMIT" }, { status: 400 });
        }
        next[k] = n;
      }
      if (next.wordLimitMin && next.wordLimitMax && next.wordLimitMin > next.wordLimitMax) {
        return jsonNoStore({ error: "Minimum words can't be more than maximum words.", code: "BAD_LIMIT" }, { status: 400 });
      }
      if (g.degreeNotes && typeof g.degreeNotes === "object") {
        for (const k of ["undergraduate", "graduate", "mba", "phd"] as const) {
          if (g.degreeNotes[k] !== undefined) next.degreeNotes[k] = cleanNote(g.degreeNotes[k]);
        }
      }
      merged = next;
      patch.guidelines = merged;
    }

    if (patch.lookupStatus === "FOUND" && !hasConcreteRules(merged)) {
      return jsonNoStore({
        error: "Add at least one rule — a length limit, something to include, a formatting rule or something to avoid.",
        code: "NO_RULES",
      }, { status: 400 });
    }

    let droppedLinks = 0;
    if (Array.isArray(body.sourceUrls)) {
      const seen = new Map<string, { title: string; url: string }>();
      for (const u of body.sourceUrls) {
        if (!u || typeof u.url !== "string") continue;
        const url = u.url.trim();
        const ok = existing.officialDomain ? isOnDomainUrl(url, existing.officialDomain) : /^https?:\/\//i.test(url);
        if (!ok) { droppedLinks++; continue; }
        if (seen.size < 20) seen.set(url, { title: typeof u.title === "string" && u.title.trim() ? u.title.trim() : url, url });
      }
      patch.sourceUrls = [...seen.values()];
    }

    if (!Object.keys(patch).length) {
      return jsonNoStore({ error: "Nothing to update.", code: "EMPTY_PATCH" }, { status: 400 });
    }
    await updateGuideline(id, patch);
    const rec = await getGuidelineById(id);
    return jsonNoStore({ university: universityManagementDto(rec!), droppedLinks });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("university patch error:", error);
    return jsonNoStore({ error: "Failed to save changes.", code: "PATCH_ERROR" }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest, { params }: Params) {
  try {
    await requireUser(request);
    const { id } = await params;
    const existing = await getGuidelineById(id);
    if (!existing) return jsonNoStore({ error: "University not found.", code: "NOT_FOUND" }, { status: 404 });
    await deleteGuideline(id);
    return jsonNoStore({ ok: true, deletedId: id, canonicalName: existing.canonicalName });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("university delete error:", error);
    return jsonNoStore({ error: "Failed to delete this university.", code: "DELETE_ERROR" }, { status: 500 });
  }
}
