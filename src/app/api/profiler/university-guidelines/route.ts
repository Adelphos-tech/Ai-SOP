// ============================================================
// GET /api/profiler/university-guidelines?q= — list/search the
// cached university guidelines (management modal).
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import { listGuidelines } from "@/lib/profiler/university-guidelines";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    await requireUser(request);
    const q = request.nextUrl.searchParams.get("q") ?? undefined;
    const rows = await listGuidelines(q);
    return jsonNoStore({
      universities: rows.map((r) => ({
        id: r.id, canonicalName: r.canonicalName, country: r.country,
        officialDomain: r.officialDomain, lookupStatus: r.lookupStatus,
        summary: r.guidelines?.summary ?? null, sourceUrls: r.sourceUrls,
        updatedAt: r.updatedAt,
      })),
    });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("guidelines list error:", error);
    return jsonNoStore({ error: "Failed to load cached universities.", code: "LIST_ERROR" }, { status: 500 });
  }
}
