// ============================================================
// PATCH /api/admin/users/[id] — update name / role / isActive (admin only)
// ============================================================
// Guards:
//  - Self-lockout: an admin cannot disable or demote their own account.
//  - Last-admin: the change must not leave zero active ADMIN accounts.
// Deactivating a user also deletes their consultant_sessions rows so
// revocation is immediate.
// ============================================================

import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { ADMIN_ROLE, ASSIGNABLE_ROLES, jsonNoStore, requireAdmin } from "@/lib/auth/rbac";
import {
  findConsultantById,
  invalidateConsultantSessions,
  listActiveAdminIds,
  toAdminUserDto,
  updateConsultantRecord,
} from "@/lib/auth/user-management";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function PATCH(request: NextRequest, { params }: RouteContext) {
  try {
    const actor = await requireAdmin(request);
    const targetId = (await params).id;

    const target = await findConsultantById(targetId);
    if (!target) {
      return jsonNoStore({ error: "User not found.", code: "USER_NOT_FOUND" }, { status: 404 });
    }

    const body = await request.json().catch(() => ({}));

    const nextName = body.name !== undefined
      ? (body.name || "").toString().trim()
      : target.name;
    const nextRole = body.role !== undefined
      ? (body.role || "").toString().toUpperCase()
      : target.role;
    const nextActive = body.isActive !== undefined
      ? !!body.isActive
      : !!target.is_active;

    if (!nextName) {
      return jsonNoStore({ error: "Name cannot be empty.", code: "NAME_REQUIRED" }, { status: 400 });
    }
    if (!(ASSIGNABLE_ROLES as readonly string[]).includes(nextRole)) {
      return jsonNoStore({ error: `Role must be one of: ${ASSIGNABLE_ROLES.join(", ")}.`, code: "INVALID_ROLE" }, { status: 400 });
    }

    // ---- Self-lockout guard ----
    if (target.id === actor.id) {
      if (!nextActive) {
        return jsonNoStore(
          { error: "You cannot disable your own account.", code: "SELF_LOCKOUT" },
          { status: 400 },
        );
      }
      if (target.role === ADMIN_ROLE && nextRole !== ADMIN_ROLE) {
        return jsonNoStore(
          { error: "You cannot demote your own admin account.", code: "SELF_DEMOTION" },
          { status: 400 },
        );
      }
    }

    // ---- Last-admin guard ----
    const targetIsActiveAdmin = target.role === ADMIN_ROLE && !!target.is_active;
    const wouldRemainAdmin = nextRole === ADMIN_ROLE && nextActive;
    if (targetIsActiveAdmin && !wouldRemainAdmin) {
      const otherActiveAdmins = (await listActiveAdminIds()).filter(id => id !== target.id);
      if (otherActiveAdmins.length === 0) {
        return jsonNoStore(
          { error: "This is the last active admin account. Promote another user to admin first.", code: "LAST_ADMIN" },
          { status: 400 },
        );
      }
    }

    await updateConsultantRecord(target.id, {
      name: nextName,
      role: nextRole,
      isActive: nextActive,
    });

    // Deactivation → kill active sessions so access ends immediately.
    if (!nextActive && !!target.is_active) {
      await invalidateConsultantSessions(target.id);
    }

    const updated = await findConsultantById(target.id);
    return jsonNoStore({ user: toAdminUserDto(updated!) });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("PATCH /api/admin/users/[id] error:", error);
    return jsonNoStore({ error: "Failed to update user.", code: "USER_UPDATE_ERROR" }, { status: 500 });
  }
}
