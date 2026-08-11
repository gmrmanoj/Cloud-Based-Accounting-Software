CREATE FUNCTION common.reject_immutable_row_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Rows in %.% are append-only.', TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = '55000';
END;
$$;

CREATE TABLE common.documents (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  classification text NOT NULL DEFAULT 'INTERNAL',
  status text NOT NULL DEFAULT 'DRAFT',
  current_version_id uuid,
  retention_until date,
  created_by_user_id uuid NOT NULL,
  version bigint NOT NULL DEFAULT 1,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT documents_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT documents_current_version_key UNIQUE (organization_id, id, current_version_id),
  CONSTRAINT documents_organization_fk FOREIGN KEY (organization_id)
    REFERENCES common.organizations (id) ON DELETE RESTRICT,
  CONSTRAINT documents_created_by_fk FOREIGN KEY (created_by_user_id)
    REFERENCES common.users (id) ON DELETE RESTRICT,
  CONSTRAINT documents_classification_valid CHECK (
    classification IN ('PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED')
  ),
  CONSTRAINT documents_status_valid CHECK (
    status IN ('DRAFT', 'ACTIVE', 'QUARANTINED', 'RETAINED', 'ARCHIVED')
  ),
  CONSTRAINT documents_version_positive CHECK (version > 0),
  CONSTRAINT documents_archive_consistent CHECK (
    (status = 'ARCHIVED' AND archived_at IS NOT NULL)
    OR (status <> 'ARCHIVED' AND archived_at IS NULL)
  )
);

CREATE INDEX documents_created_by_idx
  ON common.documents (created_by_user_id);

CREATE TABLE common.document_versions (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  document_id uuid NOT NULL,
  version_number integer NOT NULL,
  storage_key text NOT NULL UNIQUE,
  original_filename text NOT NULL,
  content_type text NOT NULL,
  byte_length bigint NOT NULL,
  checksum_algorithm text NOT NULL DEFAULT 'SHA256',
  checksum text NOT NULL,
  malware_scan_status text NOT NULL DEFAULT 'PENDING',
  malware_scanned_at timestamptz,
  created_by_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT document_versions_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT document_versions_document_version_key UNIQUE (organization_id, document_id, version_number),
  CONSTRAINT document_versions_current_pointer_key UNIQUE (organization_id, document_id, id),
  CONSTRAINT document_versions_document_fk FOREIGN KEY (organization_id, document_id)
    REFERENCES common.documents (organization_id, id) ON DELETE RESTRICT,
  CONSTRAINT document_versions_created_by_fk FOREIGN KEY (created_by_user_id)
    REFERENCES common.users (id) ON DELETE RESTRICT,
  CONSTRAINT document_versions_number_positive CHECK (version_number > 0),
  CONSTRAINT document_versions_storage_key_present CHECK (btrim(storage_key) <> ''),
  CONSTRAINT document_versions_filename_present CHECK (btrim(original_filename) <> ''),
  CONSTRAINT document_versions_content_type_present CHECK (btrim(content_type) <> ''),
  CONSTRAINT document_versions_byte_length_positive CHECK (byte_length > 0),
  CONSTRAINT document_versions_checksum_algorithm_valid CHECK (checksum_algorithm IN ('SHA256')),
  CONSTRAINT document_versions_checksum_format CHECK (checksum ~ '^[0-9a-f]{64}$'),
  CONSTRAINT document_versions_scan_status_valid CHECK (
    malware_scan_status IN ('PENDING', 'CLEAN', 'QUARANTINED', 'FAILED')
  ),
  CONSTRAINT document_versions_scan_state_consistent CHECK (
    (malware_scan_status = 'PENDING' AND malware_scanned_at IS NULL)
    OR (malware_scan_status IN ('CLEAN', 'QUARANTINED', 'FAILED') AND malware_scanned_at IS NOT NULL)
  ),
  CONSTRAINT document_versions_scan_time_valid CHECK (
    malware_scanned_at IS NULL OR malware_scanned_at >= created_at
  )
);

CREATE INDEX document_versions_created_by_idx
  ON common.document_versions (created_by_user_id);

ALTER TABLE common.documents
  ADD CONSTRAINT documents_current_version_fk
  FOREIGN KEY (organization_id, id, current_version_id)
  REFERENCES common.document_versions (organization_id, document_id, id)
  ON DELETE RESTRICT
  DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION common.validate_document_version_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Document versions cannot be deleted.' USING ERRCODE = '55000';
  END IF;

  IF ROW(
    NEW.id,
    NEW.organization_id,
    NEW.document_id,
    NEW.version_number,
    NEW.storage_key,
    NEW.original_filename,
    NEW.content_type,
    NEW.byte_length,
    NEW.checksum_algorithm,
    NEW.checksum,
    NEW.created_by_user_id,
    NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.id,
    OLD.organization_id,
    OLD.document_id,
    OLD.version_number,
    OLD.storage_key,
    OLD.original_filename,
    OLD.content_type,
    OLD.byte_length,
    OLD.checksum_algorithm,
    OLD.checksum,
    OLD.created_by_user_id,
    OLD.created_at
  ) THEN
    RAISE EXCEPTION 'Document version content and identity metadata are immutable.' USING ERRCODE = '55000';
  END IF;

  IF OLD.malware_scan_status <> 'PENDING'
    OR OLD.malware_scanned_at IS NOT NULL
    OR NEW.malware_scan_status NOT IN ('CLEAN', 'QUARANTINED', 'FAILED')
    OR NEW.malware_scanned_at IS NULL THEN
    RAISE EXCEPTION 'Only one PENDING-to-terminal malware scan transition is permitted.' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER document_versions_immutable_content
BEFORE UPDATE OR DELETE ON common.document_versions
FOR EACH ROW EXECUTE FUNCTION common.validate_document_version_change();

CREATE TABLE common.document_access_rules (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  document_id uuid NOT NULL,
  subject_organization_id uuid NOT NULL,
  subject_membership_id uuid,
  organization_relationship_id uuid,
  subject_type text NOT NULL,
  access_level text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  effective_from date NOT NULL,
  effective_to date,
  version bigint NOT NULL DEFAULT 1,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT document_access_rules_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT document_access_rules_document_key UNIQUE (organization_id, document_id, id),
  CONSTRAINT document_access_rules_document_fk FOREIGN KEY (organization_id, document_id)
    REFERENCES common.documents (organization_id, id) ON DELETE RESTRICT,
  CONSTRAINT document_access_rules_subject_organization_fk FOREIGN KEY (subject_organization_id)
    REFERENCES common.organizations (id) ON DELETE RESTRICT,
  CONSTRAINT document_access_rules_subject_membership_fk FOREIGN KEY (
    subject_organization_id,
    subject_membership_id
  ) REFERENCES common.memberships (organization_id, id) ON DELETE RESTRICT,
  CONSTRAINT document_access_rules_relationship_fk FOREIGN KEY (
    organization_id,
    subject_organization_id,
    organization_relationship_id
  ) REFERENCES common.organization_relationships (
    organization_id,
    related_organization_id,
    id
  ) ON DELETE RESTRICT,
  CONSTRAINT document_access_rules_subject_valid CHECK (
    (subject_type = 'ORGANIZATION' AND subject_membership_id IS NULL)
    OR (subject_type = 'MEMBERSHIP' AND subject_membership_id IS NOT NULL)
  ),
  CONSTRAINT document_access_rules_relationship_valid CHECK (
    (subject_organization_id = organization_id AND organization_relationship_id IS NULL)
    OR (subject_organization_id <> organization_id AND organization_relationship_id IS NOT NULL)
  ),
  CONSTRAINT document_access_rules_access_valid CHECK (access_level IN ('READ', 'DOWNLOAD', 'SIGN')),
  CONSTRAINT document_access_rules_status_valid CHECK (status IN ('ACTIVE', 'REVOKED', 'EXPIRED')),
  CONSTRAINT document_access_rules_dates_valid CHECK (effective_to IS NULL OR effective_from <= effective_to),
  CONSTRAINT document_access_rules_revocation_consistent CHECK (
    (status = 'REVOKED' AND revoked_at IS NOT NULL)
    OR (status <> 'REVOKED' AND revoked_at IS NULL)
  ),
  CONSTRAINT document_access_rules_version_positive CHECK (version > 0)
);

CREATE INDEX document_access_rules_subject_idx
  ON common.document_access_rules (subject_organization_id, subject_membership_id, status);
CREATE INDEX document_access_rules_relationship_idx
  ON common.document_access_rules (organization_id, subject_organization_id, organization_relationship_id);

CREATE TABLE common.document_releases (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  document_id uuid NOT NULL,
  document_version_id uuid NOT NULL,
  access_rule_id uuid NOT NULL,
  released_by_user_id uuid NOT NULL,
  released_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT document_releases_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT document_releases_business_key UNIQUE (
    organization_id,
    document_id,
    document_version_id,
    access_rule_id
  ),
  CONSTRAINT document_releases_version_fk FOREIGN KEY (
    organization_id,
    document_id,
    document_version_id
  ) REFERENCES common.document_versions (organization_id, document_id, id) ON DELETE RESTRICT,
  CONSTRAINT document_releases_access_rule_fk FOREIGN KEY (
    organization_id,
    document_id,
    access_rule_id
  ) REFERENCES common.document_access_rules (organization_id, document_id, id) ON DELETE RESTRICT,
  CONSTRAINT document_releases_released_by_fk FOREIGN KEY (released_by_user_id)
    REFERENCES common.users (id) ON DELETE RESTRICT
);

CREATE INDEX document_releases_access_rule_idx
  ON common.document_releases (organization_id, document_id, access_rule_id);
CREATE INDEX document_releases_released_by_idx
  ON common.document_releases (released_by_user_id);

CREATE TRIGGER document_releases_append_only
BEFORE UPDATE OR DELETE ON common.document_releases
FOR EACH ROW EXECUTE FUNCTION common.reject_immutable_row_change();

COMMENT ON TABLE common.document_access_rules IS
  'Direct Common document access only. Practice and Accounting business-record links must be typed domain tables with real foreign keys.';
