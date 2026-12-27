ALTER TABLE jobs ADD COLUMN model TEXT DEFAULT 'veo-3';

CREATE INDEX IF NOT EXISTS idx_jobs_model ON jobs (model);

INSERT OR IGNORE INTO schema_migrations (version, applied_at)
VALUES ('0004_jobs_model', unixepoch());
