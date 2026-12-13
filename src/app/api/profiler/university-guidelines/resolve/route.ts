// ============================================================
// POST /api/profiler/university-guidelines/resolve — on-demand
// resolution preview. Cache-first (0 tokens on a hit); runs the
// once-in-a-lifetime official-domain search only on a miss.
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import { resolveUniversityGuidelines } from "@/lib/profiler/university-guidelines";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  try {
    const consultant = await requireUser(request);
    const body = await request.json().catch(() => ({}));
    const universityName = typeof body?.universityName === "string" ? body.universityName : "";
    const officialDomain = typeof body?.officialDomain === "string" ? body.officialDomain : null;
    const country = typeof body?.country === "string" && body.country.trim() ? body.country.trim().slice(0, 120) : null;
    const resolution = await resolveUniversityGuidelines({
      universityName, officialDomain, country, consultantId: consultant.id,
    });
    return jsonNoStore({ resolution });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("guidelines resolve error:", error);
    return jsonNoStore({ error: "Guideline lookup failed.", code: "RESOLVE_ERROR" }, { status: 500 });
  }
}
