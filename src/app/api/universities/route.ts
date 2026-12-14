// ============================================================
// GET  /api/universities?q=&country= — Universities management list.
// POST /api/universities            — add a university two ways:
//   { mode: "fetch",  universityName, officialDomain?, country? }
//       runs the existing once-forever official-domain lookup and
//       caches the result (409 when the institution is already saved).
//   { mode: "manual", canonicalName, country?, officialWebsite?,
//     guidelines? } — counselor-entered record; FOUND when concrete
//       rules are supplied, PENDING otherwise.
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import {
  listGuidelines, listGuidelineCountries, findGuidelineByDomainKey, findGuidelineByName,
  getGuidelineById, upsertGuideline, resolveUniversityGuidelines,
  normalizeOfficialDomain, normalizeGuidelines, hasConcreteRules,
  domainKeyForInput, guidelineDto, universityManagementDto,
} from "@/lib/profiler/university-guidelines";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    await requireUser(request);
    const q = request.nextUrl.searchParams.get("q") ?? undefined;
    const country = request.nextUrl.searchParams.get("country") ?? undefined;
    const [rows, countries] = await Promise.all([listGuidelines(q, country), listGuidelineCountries()]);
    return jsonNoStore({ universities: rows.map(universityManagementDto), countries });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("universities list error:", error);
    return jsonNoStore({ error: "Failed to load universities.", code: "LIST_ERROR" }, { status: 500 });
  }
}

const MAX_TEXT = 4000;
const cleanList = (v: any) => (Array.isArray(v)
  ? v.filter((s) => typeof s === "string" && s.trim()).map((s: string) => s.trim().slice(0, 500)).slice(0, 30)
  : []);
const cleanNum = (v: any): number | null => {
  const n = typeof v === "string" ? Number(v.trim()) : v;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n * 10) / 10 : null;
};
const cleanNote = (v: any) => (typeof v === "string" && v.trim() ? v.trim().slice(0, MAX_TEXT) : null);

export async function POST(request: NextRequest) {
  try {
    const consultant = await requireUser(request);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonNoStore({ error: "Expected a JSON body.", code: "BAD_REQUEST" }, { status: 400 });
    }
    const mode = body.mode === "manual" ? "manual" : "fetch";
    const name = (typeof body.universityName === "string" ? body.universityName : body.canonicalName)?.trim?.() ?? "";
    if (!name) {
      return jsonNoStore({ error: "Enter the university name.", code: "BAD_REQUEST" }, { status: 400 });
    }
    const domain = normalizeOfficialDomain(
      typeof body.officialDomain === "string" ? body.officialDomain
        : typeof body.officialWebsite === "string" ? body.officialWebsite : null,
    );
    const country = typeof body.country === "string" && body.country.trim() ? body.country.trim().slice(0, 120) : null;

    // ---- duplicate guards (same domain or same saved name) ----
    const domainKey = domainKeyForInput(name, domain);
    const dup = (await findGuidelineByDomainKey(domainKey)) ?? await findGuidelineByName(name);
    if (dup) {
      return jsonNoStore({
        error: `${dup.canonicalName} is already saved.`,
        code: "DUPLICATE", existingId: dup.id, university: guidelineDto(dup),
      }, { status: 409 });
    }

    if (mode === "fetch") {
      const resolution = await resolveUniversityGuidelines({
        universityName: name, officialDomain: domain, country, consultantId: consultant.id,
      });
      if (!resolution.universityId) {
        return jsonNoStore({
          error: "Couldn't complete the lookup right now — the AI search isn't configured. Try Add Manually instead.",
          code: "LOOKUP_UNAVAILABLE",
        }, { status: 503 });
      }
      const rec = (await getGuidelineById(resolution.universityId))!;
      // Resolved to an already-cached row via a different spelling.
      if (resolution.mode === "official_cached" || resolution.mode === "universal_fallback_cached") {
        return jsonNoStore({
          error: `${rec.canonicalName} is already saved.`,
          code: "DUPLICATE", existingId: rec.id, university: guidelineDto(rec),
        }, { status: 409 });
      }
      return jsonNoStore({ university: universityManagementDto(rec) }, { status: 201 });
    }

    // ---- manual entry ----
    const g = normalizeGuidelines({
      wordLimitMin: cleanNum(body.guidelines?.wordLimitMin),
      wordLimitMax: cleanNum(body.guidelines?.wordLimitMax),
      pageLimit: cleanNum(body.guidelines?.pageLimit),
      formattingRules: cleanList(body.guidelines?.formattingRules),
      requiredTopics: cleanList(body.guidelines?.requiredTopics),
      explicitDonts: cleanList(body.guidelines?.explicitDonts),
      degreeNotes: {
        undergraduate: cleanNote(body.guidelines?.degreeNotes?.undergraduate),
        graduate: cleanNote(body.guidelines?.degreeNotes?.graduate),
        mba: cleanNote(body.guidelines?.degreeNotes?.mba),
        phd: cleanNote(body.guidelines?.degreeNotes?.phd),
      },
      summary: typeof body.guidelines?.summary === "string" ? body.guidelines.summary.trim().slice(0, MAX_TEXT) : "",
    });
    if (g.wordLimitMin && g.wordLimitMax && g.wordLimitMin > g.wordLimitMax) {
      return jsonNoStore({ error: "Minimum words can't be more than maximum words.", code: "BAD_LIMIT" }, { status: 400 });
    }
    const rec = await upsertGuideline({
      domainKey,
      canonicalName: name,
      country,
      officialDomain: domain,
      lookupStatus: hasConcreteRules(g) ? "FOUND" : "PENDING",
      guidelines: g,
      sourceUrls: [],
      createdByConsultantId: consultant.id,
    });
    return jsonNoStore({ university: universityManagementDto(rec) }, { status: 201 });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("universities create error:", error);
    return jsonNoStore({ error: "Failed to add the university.", code: "CREATE_ERROR" }, { status: 500 });
  }
}
