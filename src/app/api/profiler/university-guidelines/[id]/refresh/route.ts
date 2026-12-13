// ============================================================
// POST /api/profiler/university-guidelines/[id]/refresh — ADMIN
// only. The single explicit way a cached institution is ever
// re-searched (universities changing rules years later); the
// automatic path never re-looks-up a cached row.
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireAdmin } from "@/lib/auth/rbac";
import { refreshGuideline, guidelineDto } from "@/lib/profiler/university-guidelines";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, { params }: Params) {
  try {
    await requireAdmin(request);
    const { id } = await params;
    const rec = await refreshGuideline(id);
    if (!rec) return jsonNoStore({ error: "University not found.", code: "NOT_FOUND" }, { status: 404 });
    return jsonNoStore({ university: guidelineDto(rec) });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("guideline refresh error:", error);
    return jsonNoStore({ error: "Refresh failed.", code: "REFRESH_ERROR" }, { status: 500 });
  }
}
