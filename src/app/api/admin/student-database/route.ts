// ============================================================
// GET /api/admin/student-database — admin-only visual database
// over profiler_profiles. ?q= / ?stage= / ?counselorId= /
// ?englishTier= filters; ?format=csv downloads the filtered rows.
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireAdmin } from "@/lib/auth/rbac";
import {
  counselorMap, filterStudentRows, listAllStudentRecords,
  studentRowDto, studentSummary, studentsToCsv,
} from "@/lib/admin/student-database";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    await requireAdmin(request);
    const sp = new URL(request.url).searchParams;
    const filters = {
      q: sp.get("q") ?? undefined,
      stage: sp.get("stage") ?? undefined,
      counselorId: sp.get("counselorId") ?? undefined,
      englishTier: sp.get("englishTier") ?? undefined,
    };

    const [recs, counselors] = await Promise.all([listAllStudentRecords(), counselorMap()]);
    const rows = filterStudentRows(recs.map(r => studentRowDto(r, counselors)), filters);

    if ((sp.get("format") ?? "").toLowerCase() === "csv") {
      const csv = studentsToCsv(rows);
      return new Response(csv, {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="student-database-${new Date().toISOString().slice(0, 10)}.csv"`,
          "cache-control": "no-store",
        },
      });
    }

    return jsonNoStore({
      summary: studentSummary(recs),
      counselors: [...counselors.values()],
      students: rows,
    });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("GET /api/admin/student-database error:", error);
    return jsonNoStore({ error: "Failed to load the student database.", code: "LIST_ERROR" }, { status: 500 });
  }
}
