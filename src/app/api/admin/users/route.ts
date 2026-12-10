// ============================================================
// GET  /api/admin/users  — list consultants (admin only, ?q= search)
// POST /api/admin/users  — create a consultant account (admin only)
// ============================================================

import { NextRequest } from "next/server";
import { AuthError, authErrorResponse, hashPassword } from "@/lib/auth/consultant-session";
import { ASSIGNABLE_ROLES, jsonNoStore, requireAdmin } from "@/lib/auth/rbac";
import {
  consultantCounts,
  createConsultantRecord,
  findConsultantByEmail,
  listConsultants,
  toAdminUserDto,
} from "@/lib/auth/user-management";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 8;

export async function GET(request: NextRequest) {
  try {
    await requireAdmin(request);

    const q = new URL(request.url).searchParams.get("q") || undefined;
    const [rows, counts] = await Promise.all([listConsultants(q), consultantCounts()]);

    return jsonNoStore({
      users: rows.map(toAdminUserDto),
      total: counts.total,
      active: counts.active,
    });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("GET /api/admin/users error:", error);
    return jsonNoStore({ error: "Failed to load users.", code: "USERS_LIST_ERROR" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    await requireAdmin(request);

    const body = await request.json().catch(() => ({}));
    const name = (body.name || "").toString().trim();
    const email = (body.email || "").toString().trim().toLowerCase();
    const role = (body.role || "CONSULTANT").toString().toUpperCase();
    const password = (body.password || "").toString();

    if (!name) {
      return jsonNoStore({ error: "Name is required.", code: "NAME_REQUIRED" }, { status: 400 });
    }
    if (!email || !EMAIL_RE.test(email)) {
      return jsonNoStore({ error: "A valid email address is required.", code: "INVALID_EMAIL" }, { status: 400 });
    }
    if (!(ASSIGNABLE_ROLES as readonly string[]).includes(role)) {
      return jsonNoStore({ error: `Role must be one of: ${ASSIGNABLE_ROLES.join(", ")}.`, code: "INVALID_ROLE" }, { status: 400 });
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      return jsonNoStore({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`, code: "PASSWORD_TOO_SHORT" }, { status: 400 });
    }

    const existing = await findConsultantByEmail(email);
    if (existing) {
      return jsonNoStore({ error: "A user with this email already exists.", code: "EMAIL_TAKEN" }, { status: 409 });
    }

    const row = await createConsultantRecord({
      name,
      email,
      role,
      passwordHash: hashPassword(password),
    });

    return jsonNoStore({ user: toAdminUserDto(row) }, { status: 201 });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    // Unique-key race: two admins creating the same email concurrently.
    if (error?.code === "ER_DUP_ENTRY") {
      return jsonNoStore({ error: "A user with this email already exists.", code: "EMAIL_TAKEN" }, { status: 409 });
    }
    console.error("POST /api/admin/users error:", error);
    return jsonNoStore({ error: "Failed to create user.", code: "USER_CREATE_ERROR" }, { status: 500 });
  }
}
