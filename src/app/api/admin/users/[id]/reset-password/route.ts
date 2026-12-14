// ============================================================
// POST /api/admin/users/[id]/reset-password — admin sets a new
// password for any account. The user's sessions are invalidated so
// they must sign in again with the new credentials.
// ============================================================

import { NextRequest } from "next/server";
import { AuthError, authErrorResponse, hashPassword } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireAdmin } from "@/lib/auth/rbac";
import {
  findConsultantById,
  invalidateConsultantSessions,
  updateConsultantPassword,
} from "@/lib/auth/user-management";

const MIN_PASSWORD_LENGTH = 8;

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(request: NextRequest, { params }: RouteContext) {
  try {
    await requireAdmin(request);

    const target = await findConsultantById((await params).id);
    if (!target) {
      return jsonNoStore({ error: "User not found.", code: "USER_NOT_FOUND" }, { status: 404 });
    }

    const body = await request.json().catch(() => ({}));
    const password = (body.password || "").toString();

    if (password.length < MIN_PASSWORD_LENGTH) {
      return jsonNoStore(
        { error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`, code: "PASSWORD_TOO_SHORT" },
        { status: 400 },
      );
    }

    await updateConsultantPassword(target.id, hashPassword(password));
    await invalidateConsultantSessions(target.id);

    return jsonNoStore({ success: true });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("POST /api/admin/users/[id]/reset-password error:", error);
    return jsonNoStore({ error: "Failed to reset password.", code: "PASSWORD_RESET_ERROR" }, { status: 500 });
  }
}
