-- Humanizer run history (per-applicant, versioned v1/v2/v3…).
-- Additive only: creates one new table, alters nothing, drops nothing.
-- The app also creates this table lazily on first use, so applying this
-- file by hand is optional. All 21 existing tables are untouched.
CREATE TABLE IF NOT EXISTS humanizer_runs (
  id VARCHAR(36) PRIMARY KEY,
  created_by_user_id VARCHAR(64) NOT NULL,
  student_id VARCHAR(36) NULL,
  profiler_profile_id VARCHAR(36) NULL,
  application_id VARCHAR(36) NULL,
  applicant_key VARCHAR(255) NOT NULL,
  applicant_name VARCHAR(255) NOT NULL DEFAULT 'Untitled Applicant',
  target_university VARCHAR(255) NULL,
  program VARCHAR(255) NULL,
  country VARCHAR(255) NULL,
  version_number INT NOT NULL,
  ryne_mode VARCHAR(32) NOT NULL,
  fine_tune_json JSON NULL,
  original_text MEDIUMTEXT NOT NULL,
  humanized_text MEDIUMTEXT NOT NULL,
  original_word_count INT NOT NULL DEFAULT 0,
  humanized_word_count INT NOT NULL DEFAULT 0,
  detection_report_json LONGTEXT NULL,
  qa_audit_json LONGTEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_hr_applicant_version (applicant_key, version_number),
  INDEX idx_hr_creator_updated (created_by_user_id, updated_at),
  INDEX idx_hr_application (application_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
