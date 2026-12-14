-- Counselor settings (WhatsApp number + message template).
-- Additive only: creates one new table, alters nothing, drops nothing.
-- The app also creates this table lazily on first use, so applying this
-- file by hand is optional. The core `consultants` table is untouched.
CREATE TABLE IF NOT EXISTS counselor_settings (
  consultant_id VARCHAR(36) PRIMARY KEY,
  whatsapp_phone VARCHAR(32) NULL,
  whatsapp_template TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
