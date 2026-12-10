// ============================================================
// CENTRALIZED RBAC — role-based access control for the portal.
// ============================================================
// requireUser(request)  → any authenticated, active consultant.
// requireAdmin(request) → authenticated consultant with role=ADMIN.
//
// Both resolve the session via getConsultantSession(), which on
// EVERY request JOINs consultant_sessions → consultants and reads
// the CURRENT role + is_active from MySQL. A deactivated user or a
// demoted admin therefore loses access immediately on the next
// request — nothing is cached in the cookie/JWT.
// ============================================================

import { NextRequest, NextResponse } from "next/server";
import {
  AuthError,
  Consultant,
  getConsultantSession,
} from "./consultant-session";

export const ADMIN_ROLE = "ADMIN";
export const CONSULTANT_ROLE = "CONSULTANT";

/** Roles an admin may assign via the user-management APIs. */
export const ASSIGNABLE_ROLES = [ADMIN_ROLE, CONSULTANT_ROLE] as const;
export type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

/**
 * Require an authenticated, active consultant.
 * Throws AuthError(401) when there is no valid session — including
 * the case where the consultant was disabled after signing in.
 */
export async function requireUser(request: NextRequest): Promise<Consultant> {
  const session = await getConsultantSession(request);
  if (!session) {
    throw new AuthError(401, "UNAUTHENTICATED", "Authentication required. Please log in.");
  }
  return session.consultant;
}

/**
 * Require an authenticated, active consultant with the ADMIN role.
 * The role is read live from MySQL on every call, so a demoted
 * admin gets 403 on their very next request.
 * Throws AuthError(401) unauthenticated / AuthError(403) non-admin.
 */
export async function requireAdmin(request: NextRequest): Promise<Consultant> {
  const consultant = await requireUser(request);
  if (consultant.role !== ADMIN_ROLE) {
    throw new AuthError(403, "FORBIDDEN", "Administrator access required.");
  }
  return consultant;
}

/**
 * JSON response that must never be cached — user-management payloads
 * are private admin data.
 */
export function jsonNoStore(body: unknown, init?: ResponseInit): NextResponse {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
