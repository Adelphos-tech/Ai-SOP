// ============================================================
// POST /api/profiler/universities/manual — combobox "+ Add manually".
// Saves a PENDING guidelines row so the institution shows up in
// Layer 1 for every counselor (and can be searched once for
// official guidelines later).
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import { registerManualUniversity } from "@/lib/profiler/university-guidelines";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  try {
    const consultant = await requireUser(request);
    const body = await request.json().catch(() => null);
    const canonicalName = typeof body?.canonicalName === "string" ? body.canonicalName.trim() : "";
    if (!canonicalName) {
      return jsonNoStore({ error: "canonicalName is required.", code: "BAD_REQUEST" }, { status: 400 });
    }
    const rec = await registerManualUniversity({
      canonicalName,
      country: typeof body?.country === "string" ? body.country : null,
      officialWebsite: typeof body?.officialWebsite === "string" ? body.officialWebsite : null,
      consultantId: consultant.id,
    });
    return jsonNoStore({
      university: {
        id: rec.id, canonicalName: rec.canonicalName, country: rec.country,
        officialDomain: rec.officialDomain, cachedStatus: rec.lookupStatus,
      },
    }, { status: 201 });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("manual university error:", error);
    return jsonNoStore({ error: "Failed to save the university.", code: "MANUAL_ERROR" }, { status: 500 });
  }
}
