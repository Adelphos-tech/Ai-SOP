// ============================================================
// GET / PATCH /api/profiler/university-guidelines/[id]
// GET   — one saved university's rules (detail view).
// PATCH — counselor edits to the saved rules / rule type. 0 OpenAI
//         tokens. Source links are only ever kept when they live on
//         the university's own official domain.
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import {
  getGuidelineById, updateGuideline, isOnDomainUrl, guidelineDto,
  normalizeGuidelines, hasConcreteRules,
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
/** number | numeric string | null → number | null; anything else → undefined (leave as is). */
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
    return jsonNoStore({ university: guidelineDto(rec) });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("guideline get error:", error);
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

    const patch: Parameters<typeof updateGuideline>[1] = {};
    if (typeof body.canonicalName === "string" && body.canonicalName.trim()) patch.canonicalName = body.canonicalName.trim();
    if (body.country !== undefined) patch.country = typeof body.country === "string" && body.country.trim() ? body.country.trim() : null;
    if (body.lookupStatus !== undefined && STATUSES.has(body.lookupStatus)) patch.lookupStatus = body.lookupStatus;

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

    // Saving as "Official University Rules" requires at least one concrete rule.
    if (patch.lookupStatus === "FOUND" && !hasConcreteRules(merged)) {
      return jsonNoStore({
        error: "Add at least one rule — a length limit, something to include, a formatting rule or something to avoid.",
        code: "NO_RULES",
      }, { status: 400 });
    }

    // Source links may only ever point at the official domain itself.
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
    return jsonNoStore({ university: guidelineDto(rec!), droppedLinks });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("guideline patch error:", error);
    return jsonNoStore({ error: "Failed to save changes.", code: "PATCH_ERROR" }, { status: 500 });
  }
}
