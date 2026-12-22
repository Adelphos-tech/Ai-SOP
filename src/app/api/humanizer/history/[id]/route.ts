// ============================================================
// GET    /api/humanizer/history/[id] — full run (text + reports).
// PATCH  /api/humanizer/history/[id] — update text/report/metadata.
// DELETE /api/humanizer/history/[id] — remove one saved version.
// 401 unauth · 403 cross-counselor on unlinked runs · 404 missing.
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse, requireConsultantSession } from "@/lib/auth/consultant-session";
import { jsonNoStore } from "@/lib/auth/rbac";
import {
  canAccessRun, deleteRun, getRun, getRunRow, updateRun,
} from "@/lib/writing-review/humanizer-history";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** Load + authorize in one step — null = 404, "denied" = 403. */
async function loadAuthorized(request: NextRequest, id: string) {
  const consultant = await requireConsultantSession(request);
  const row = await getRunRow(id);
  if (!row) return { consultant, row: null as any };
  if (!canAccessRun(consultant, row)) return { consultant, row: "denied" as const };
  return { consultant, row };
}

export async function GET(request: NextRequest, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const { row } = await loadAuthorized(request, id);
    if (!row) return jsonNoStore({ error: "Run not found.", code: "NOT_FOUND" }, { status: 404 });
    if (row === "denied") return jsonNoStore({ error: "You do not have access to this run.", code: "FORBIDDEN" }, { status: 403 });
    const run = await getRun(id);
    return jsonNoStore({ run });
  } catch (e: any) {
    if (e instanceof AuthError) return authErrorResponse(e);
    console.error("humanizer history get error:", e);
    return jsonNoStore({ error: "Failed to load run.", code: "GET_ERROR" }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const { row } = await loadAuthorized(request, id);
    if (!row) return jsonNoStore({ error: "Run not found.", code: "NOT_FOUND" }, { status: 404 });
    if (row === "denied") return jsonNoStore({ error: "You do not have access to this run.", code: "FORBIDDEN" }, { status: 403 });
    const body = await request.json().catch(() => ({}));
    const ok = await updateRun(id, {
      humanizedText: typeof body.humanizedText === "string" ? body.humanizedText : undefined,
      detectionReport: body.detectionReport,
      qaAudit: body.qaAudit,
      applicantName: typeof body.applicantName === "string" ? body.applicantName.trim() : undefined,
      targetUniversity: body.targetUniversity !== undefined ? (body.targetUniversity ? String(body.targetUniversity).slice(0, 255) : null) : undefined,
      program: body.program !== undefined ? (body.program ? String(body.program).slice(0, 255) : null) : undefined,
      country: body.country !== undefined ? (body.country ? String(body.country).slice(0, 255) : null) : undefined,
    });
    if (!ok) return jsonNoStore({ error: "Run not found.", code: "NOT_FOUND" }, { status: 404 });
    const run = await getRun(id);
    return jsonNoStore({ run });
  } catch (e: any) {
    if (e instanceof AuthError) return authErrorResponse(e);
    console.error("humanizer history patch error:", e);
    return jsonNoStore({ error: "Failed to update run.", code: "PATCH_ERROR" }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const { row } = await loadAuthorized(request, id);
    if (!row) return jsonNoStore({ error: "Run not found.", code: "NOT_FOUND" }, { status: 404 });
    if (row === "denied") return jsonNoStore({ error: "You do not have access to this run.", code: "FORBIDDEN" }, { status: 403 });
    await deleteRun(id);
    return jsonNoStore({ ok: true });
  } catch (e: any) {
    if (e instanceof AuthError) return authErrorResponse(e);
    console.error("humanizer history delete error:", e);
    return jsonNoStore({ error: "Failed to delete run.", code: "DELETE_ERROR" }, { status: 500 });
  }
}
