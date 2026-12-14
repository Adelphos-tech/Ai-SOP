// ============================================================
// Counselor settings — one row per consultant, in its own table
// so the core `consultants` auth table is never altered. Created
// lazily on first use (same pattern as the profiler tables).
// ============================================================
import { getDbPool } from "../application/db";

const COUNSELOR_SETTINGS_SQL = `
CREATE TABLE IF NOT EXISTS counselor_settings (
  consultant_id VARCHAR(36) PRIMARY KEY,
  whatsapp_phone VARCHAR(32) NULL,
  whatsapp_template TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
`;

let _ensured: Promise<void> | null = null;
function ensureTable(): Promise<void> {
  if (!_ensured) {
    _ensured = (async () => { await getDbPool().execute(COUNSELOR_SETTINGS_SQL); })()
      .catch((e) => { _ensured = null; throw e; });
  }
  return _ensured;
}

export interface CounselorSettings {
  whatsappPhone: string | null;
  /** null = use the built-in default template. */
  whatsappTemplate: string | null;
  updatedAt: string | null;
}

export async function getCounselorSettings(consultantId: string): Promise<CounselorSettings> {
  await ensureTable();
  const [rows] = await getDbPool().execute(
    `SELECT * FROM counselor_settings WHERE consultant_id = ?`, [consultantId],
  );
  const r = (rows as any[])[0];
  return {
    whatsappPhone: r?.whatsapp_phone ?? null,
    whatsappTemplate: r?.whatsapp_template ?? null,
    updatedAt: r?.updated_at ? new Date(r.updated_at).toISOString() : null,
  };
}

export async function saveCounselorSettings(consultantId: string, s: { whatsappPhone: string | null; whatsappTemplate: string | null }): Promise<void> {
  await ensureTable();
  await getDbPool().execute(
    `INSERT INTO counselor_settings (consultant_id, whatsapp_phone, whatsapp_template) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE whatsapp_phone = VALUES(whatsapp_phone), whatsapp_template = VALUES(whatsapp_template)`,
    [consultantId, s.whatsappPhone, s.whatsappTemplate],
  );
}
