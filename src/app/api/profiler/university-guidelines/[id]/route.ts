// ============================================================
// PATCH /api/profiler/university-guidelines/[id] — manual edit of
// a cached row (notes, name, status). 0 OpenAI tokens.
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import { getGuidelineById, updateGuideline, isOnDomainUrl } from "@/lib/profiler/university-guidelines";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const STATUSES = new Set(["PENDING", "FOUND", "NOT_FOUND"]);
const strArr = (v: any) => (Array.isArray(v) ? v.filter((s) => typeof s === "string").slice(0, 30) : undefined);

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

    if (body.guidelines !== undefined && typeof body.guidelines === "object") {
      const g = body.guidelines;
      patch.guidelines = {
        ...(existing.guidelines ?? {}),
        ...(typeof g.summary === "string" ? { summary: g.summary.slice(0, 4000) } : {}),
        ...(strArr(g.formattingRules) ? { formattingRules: strArr(g.formattingRules) } : {}),
        ...(strArr(g.requiredTopics) ? { requiredTopics: strArr(g.requiredTopics) } : {}),
        ...(strArr(g.explicitDonts) ? { explicitDonts: strArr(g.explicitDonts) } : {}),
        ...(g.degreeNotes && typeof g.degreeNotes === "object" ? { degreeNotes: g.degreeNotes } : {}),
        ...(typeof g.wordLimitMin === "number" || g.wordLimitMin === null ? { wordLimitMin: g.wordLimitMin } : {}),
        ...(typeof g.wordLimitMax === "number" || g.wordLimitMax === null ? { wordLimitMax: g.wordLimitMax } : {}),
        ...(typeof g.pageLimit === "number" || g.pageLimit === null ? { pageLimit: g.pageLimit } : {}),
      };
    }

    // sourceUrls may only ever point at the official domain itself.
    if (Array.isArray(body.sourceUrls)) {
      const clean = body.sourceUrls
        .filter((u: any) => u && typeof u.url === "string")
        .filter((u: any) => !existing.officialDomain || isOnDomainUrl(u.url, existing.officialDomain))
        .slice(0, 20)
        .map((u: any) => ({ title: typeof u.title === "string" ? u.title : u.url, url: u.url }));
      patch.sourceUrls = clean;
    }

    if (!Object.keys(patch).length) {
      return jsonNoStore({ error: "Nothing to update.", code: "EMPTY_PATCH" }, { status: 400 });
    }
    await updateGuideline(id, patch);
    return jsonNoStore({ university: await getGuidelineById(id) });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("guideline patch error:", error);
    return jsonNoStore({ error: "Failed to save changes.", code: "PATCH_ERROR" }, { status: 500 });
  }
}
