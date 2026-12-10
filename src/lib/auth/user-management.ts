// ============================================================
// USER MANAGEMENT — admin CRUD over the consultants table.
// ============================================================
// Server-only repository helpers used by /api/admin/users/*.
// Every function returns or accepts a safe DTO — password_hash is
// never exposed to callers of the API layer.
// ============================================================

import { randomUUID } from "crypto";
import { getDbPool } from "@/lib/application/db";

// ------------------------------------------------------------
// DTO — the ONLY shape allowed to leave the admin API.
// ------------------------------------------------------------
export interface AdminUserDto {
  id: string;
  name: string;
  email: string;
  role: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

interface ConsultantRow {
  id: string;
  email: string;
  password_hash: string;
  name: string;
  role: string;
  organization_id: string | null;
  is_active: number | boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

export function toAdminUserDto(row: ConsultantRow): AdminUserDto {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    isActive: !!row.is_active,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

// ------------------------------------------------------------
// READS
// ------------------------------------------------------------

/** All consultants, newest first. `q` filters on name OR email. */
export async function listConsultants(query?: string): Promise<ConsultantRow[]> {
  const pool = getDbPool();
  const q = query?.trim();
  if (q) {
    const like = `%${q}%`;
    const [rows] = await pool.execute(
      `SELECT id, email, password_hash, name, role, organization_id, is_active, created_at, updated_at
       FROM consultants
       WHERE name LIKE ? OR email LIKE ?
       ORDER BY created_at DESC, id DESC`,
      [like, like],
    );
    return rows as ConsultantRow[];
  }
  const [rows] = await pool.execute(
    `SELECT id, email, password_hash, name, role, organization_id, is_active, created_at, updated_at
     FROM consultants
     ORDER BY created_at DESC, id DESC`,
  );
  return rows as ConsultantRow[];
}

/** Portal-wide totals (not affected by search filters). */
export async function consultantCounts(): Promise<{ total: number; active: number }> {
  const pool = getDbPool();
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS total, COALESCE(SUM(is_active), 0) AS active FROM consultants`,
  );
  const row = (rows as any[])[0] || {};
  return { total: Number(row.total) || 0, active: Number(row.active) || 0 };
}

export async function findConsultantByEmail(email: string): Promise<ConsultantRow | null> {
  const pool = getDbPool();
  const [rows] = await pool.execute(
    `SELECT id, email, password_hash, name, role, organization_id, is_active, created_at, updated_at
     FROM consultants WHERE email = ? LIMIT 1`,
    [email],
  );
  return (rows as ConsultantRow[])[0] || null;
}

export async function findConsultantById(id: string): Promise<ConsultantRow | null> {
  const pool = getDbPool();
  const [rows] = await pool.execute(
    `SELECT id, email, password_hash, name, role, organization_id, is_active, created_at, updated_at
     FROM consultants WHERE id = ? LIMIT 1`,
    [id],
  );
  return (rows as ConsultantRow[])[0] || null;
}

/** IDs of all currently-active ADMIN accounts. */
export async function listActiveAdminIds(): Promise<string[]> {
  const pool = getDbPool();
  const [rows] = await pool.execute(
    `SELECT id FROM consultants WHERE role = 'ADMIN' AND is_active = TRUE`,
  );
  return (rows as any[]).map(r => r.id);
}

// ------------------------------------------------------------
// WRITES
// ------------------------------------------------------------

export async function createConsultantRecord(input: {
  name: string;
  email: string;
  role: string;
  passwordHash: string;
}): Promise<ConsultantRow> {
  const pool = getDbPool();
  const id = randomUUID();
  await pool.execute(
    `INSERT INTO consultants (id, email, password_hash, name, role, is_active)
     VALUES (?, ?, ?, ?, ?, TRUE)`,
    [id, input.email, input.passwordHash, input.name, input.role],
  );
  const row = await findConsultantById(id);
  if (!row) throw new Error("Failed to create user.");
  return row;
}

export async function updateConsultantRecord(
  id: string,
  fields: { name: string; role: string; isActive: boolean },
): Promise<void> {
  const pool = getDbPool();
  await pool.execute(
    `UPDATE consultants SET name = ?, role = ?, is_active = ? WHERE id = ?`,
    [fields.name, fields.role, fields.isActive, id],
  );
}

export async function updateConsultantPassword(id: string, passwordHash: string): Promise<void> {
  const pool = getDbPool();
  await pool.execute(
    `UPDATE consultants SET password_hash = ? WHERE id = ?`,
    [passwordHash, id],
  );
}

/**
 * Drop every session belonging to a consultant. Called on
 * deactivation and admin password resets so revocation is immediate
 * rather than waiting for cookie expiry. (The live is_active check in
 * getConsultantSession already blocks deactivated users, but removing
 * the sessions also forces a clean re-login for password resets.)
 */
export async function invalidateConsultantSessions(consultantId: string): Promise<void> {
  const pool = getDbPool();
  await pool.execute(
    `DELETE FROM consultant_sessions WHERE consultant_id = ?`,
    [consultantId],
  );
}
