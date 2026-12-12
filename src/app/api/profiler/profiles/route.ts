// ============================================================
// GET /api/profiler/profiles — list profiler cases (search by name).
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import { listProfilerProfiles } from "@/lib/profiler/profiler-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    await requireUser(request);
    const search = new URL(request.url).searchParams.get("q") ?? undefined;
    const profiles = await listProfilerProfiles(search);
    return jsonNoStore({ profiles });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("profiler list error:", error);
    return jsonNoStore({ error: "Failed to load profiles.", code: "LIST_ERROR" }, { status: 500 });
  }
}
