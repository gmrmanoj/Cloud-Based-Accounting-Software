CREATE SCHEMA common;
CREATE SCHEMA practice;
CREATE SCHEMA accounting;

CREATE TABLE common.schema_migrations (
  migration_id text PRIMARY KEY,
  file_path text NOT NULL UNIQUE,
  checksum_sha256 text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT schema_migrations_id_format CHECK (
    migration_id ~ E'^\\d{8}T\\d{6}Z_(common|practice|accounting)_[a-z0-9]+(?:-[a-z0-9]+)*$'
  ),
  CONSTRAINT schema_migrations_checksum_format CHECK (checksum_sha256 ~ '^[0-9a-f]{64}$')
);

COMMENT ON TABLE common.schema_migrations IS
  'Versioned migration metadata. This infrastructure table is intentionally not tenant-owned.';
COMMENT ON SCHEMA practice IS 'Reserved for Practice-owned domain tables and migrations.';
COMMENT ON SCHEMA accounting IS 'Reserved for Accounting-owned domain tables and migrations.';
