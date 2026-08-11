CREATE TABLE common.organizations (
  id uuid PRIMARY KEY,
  code text NOT NULL UNIQUE,
  legal_name text NOT NULL,
  display_name text NOT NULL,
  timezone text NOT NULL DEFAULT 'Asia/Kathmandu',
  default_currency text NOT NULL DEFAULT 'NPR',
  status text NOT NULL DEFAULT 'ACTIVE',
  version bigint NOT NULL DEFAULT 1,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT organizations_code_format CHECK (code ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  CONSTRAINT organizations_legal_name_present CHECK (btrim(legal_name) <> ''),
  CONSTRAINT organizations_display_name_present CHECK (btrim(display_name) <> ''),
  CONSTRAINT organizations_timezone_present CHECK (btrim(timezone) <> ''),
  CONSTRAINT organizations_currency_format CHECK (default_currency ~ '^[A-Z]{3}$'),
  CONSTRAINT organizations_status_valid CHECK (status IN ('ACTIVE', 'INACTIVE', 'ARCHIVED')),
  CONSTRAINT organizations_version_positive CHECK (version > 0),
  CONSTRAINT organizations_archive_consistent CHECK (
    (status = 'ARCHIVED' AND archived_at IS NOT NULL)
    OR (status <> 'ARCHIVED' AND archived_at IS NULL)
  )
);

COMMENT ON TABLE common.organizations IS
  'Tenant root and legal-entity identity. A client legal entity is an organization, not a second client or accounting-company master.';

CREATE TABLE common.organization_relationships (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  related_organization_id uuid NOT NULL,
  relationship_type text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  effective_from date NOT NULL,
  effective_to date,
  version bigint NOT NULL DEFAULT 1,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT organization_relationships_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT organization_relationships_grant_key UNIQUE (organization_id, related_organization_id, id),
  CONSTRAINT organization_relationships_business_key UNIQUE (
    organization_id,
    related_organization_id,
    relationship_type,
    effective_from
  ),
  CONSTRAINT organization_relationships_owner_fk FOREIGN KEY (organization_id)
    REFERENCES common.organizations (id) ON DELETE RESTRICT,
  CONSTRAINT organization_relationships_related_fk FOREIGN KEY (related_organization_id)
    REFERENCES common.organizations (id) ON DELETE RESTRICT,
  CONSTRAINT organization_relationships_not_self CHECK (organization_id <> related_organization_id),
  CONSTRAINT organization_relationships_type_valid CHECK (
    relationship_type IN ('PROVIDES_SERVICE_TO', 'ACCOUNTING_SERVICE_FOR', 'AFFILIATED_WITH')
  ),
  CONSTRAINT organization_relationships_status_valid CHECK (status IN ('ACTIVE', 'INACTIVE', 'ARCHIVED')),
  CONSTRAINT organization_relationships_dates_valid CHECK (effective_to IS NULL OR effective_from <= effective_to),
  CONSTRAINT organization_relationships_version_positive CHECK (version > 0),
  CONSTRAINT organization_relationships_archive_consistent CHECK (
    (status = 'ARCHIVED' AND archived_at IS NOT NULL)
    OR (status <> 'ARCHIVED' AND archived_at IS NULL)
  )
);

CREATE INDEX organization_relationships_related_idx
  ON common.organization_relationships (related_organization_id, status);

CREATE TABLE common.users (
  id uuid PRIMARY KEY,
  identity_provider text NOT NULL,
  identity_subject text NOT NULL,
  display_name text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  version bigint NOT NULL DEFAULT 1,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT users_identity_key UNIQUE (identity_provider, identity_subject),
  CONSTRAINT users_provider_present CHECK (btrim(identity_provider) <> ''),
  CONSTRAINT users_subject_present CHECK (btrim(identity_subject) <> ''),
  CONSTRAINT users_display_name_present CHECK (btrim(display_name) <> ''),
  CONSTRAINT users_status_valid CHECK (status IN ('ACTIVE', 'DISABLED', 'ARCHIVED')),
  CONSTRAINT users_version_positive CHECK (version > 0),
  CONSTRAINT users_archive_consistent CHECK (
    (status = 'ARCHIVED' AND archived_at IS NOT NULL)
    OR (status <> 'ARCHIVED' AND archived_at IS NULL)
  )
);

COMMENT ON TABLE common.users IS
  'Global identity metadata. Authentication credentials, MFA, sessions and devices are outside Day 4.';

CREATE TABLE common.memberships (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  user_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  joined_on date NOT NULL,
  ended_on date,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT memberships_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT memberships_actor_key UNIQUE (organization_id, id, user_id),
  CONSTRAINT memberships_user_key UNIQUE (organization_id, user_id),
  CONSTRAINT memberships_organization_fk FOREIGN KEY (organization_id)
    REFERENCES common.organizations (id) ON DELETE RESTRICT,
  CONSTRAINT memberships_user_fk FOREIGN KEY (user_id)
    REFERENCES common.users (id) ON DELETE RESTRICT,
  CONSTRAINT memberships_status_valid CHECK (status IN ('INVITED', 'ACTIVE', 'SUSPENDED', 'ENDED')),
  CONSTRAINT memberships_dates_valid CHECK (ended_on IS NULL OR joined_on <= ended_on),
  CONSTRAINT memberships_ended_consistent CHECK (
    (status = 'ENDED' AND ended_on IS NOT NULL)
    OR (status <> 'ENDED' AND ended_on IS NULL)
  ),
  CONSTRAINT memberships_version_positive CHECK (version > 0)
);

CREATE INDEX memberships_user_idx ON common.memberships (user_id, status);

CREATE TABLE common.staff_profiles (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  staff_code text NOT NULL,
  job_title text,
  employment_status text NOT NULL DEFAULT 'ACTIVE',
  version bigint NOT NULL DEFAULT 1,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT staff_profiles_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT staff_profiles_membership_key UNIQUE (organization_id, membership_id),
  CONSTRAINT staff_profiles_code_key UNIQUE (organization_id, staff_code),
  CONSTRAINT staff_profiles_membership_fk FOREIGN KEY (organization_id, membership_id)
    REFERENCES common.memberships (organization_id, id) ON DELETE RESTRICT,
  CONSTRAINT staff_profiles_code_present CHECK (btrim(staff_code) <> ''),
  CONSTRAINT staff_profiles_status_valid CHECK (employment_status IN ('ACTIVE', 'INACTIVE', 'ARCHIVED')),
  CONSTRAINT staff_profiles_version_positive CHECK (version > 0),
  CONSTRAINT staff_profiles_archive_consistent CHECK (
    (employment_status = 'ARCHIVED' AND archived_at IS NOT NULL)
    OR (employment_status <> 'ARCHIVED' AND archived_at IS NULL)
  )
);

CREATE TABLE common.client_profiles (
  organization_id uuid PRIMARY KEY,
  client_status text NOT NULL DEFAULT 'ACTIVE',
  classification text,
  risk_category text,
  version bigint NOT NULL DEFAULT 1,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT client_profiles_organization_fk FOREIGN KEY (organization_id)
    REFERENCES common.organizations (id) ON DELETE RESTRICT,
  CONSTRAINT client_profiles_status_valid CHECK (client_status IN ('PROSPECT', 'ACTIVE', 'INACTIVE', 'ARCHIVED')),
  CONSTRAINT client_profiles_version_positive CHECK (version > 0),
  CONSTRAINT client_profiles_archive_consistent CHECK (
    (client_status = 'ARCHIVED' AND archived_at IS NOT NULL)
    OR (client_status <> 'ARCHIVED' AND archived_at IS NULL)
  )
);

COMMENT ON TABLE common.client_profiles IS
  'Optional one-to-one extension of an organization; the organization ID remains the only client legal-entity identity.';

CREATE TABLE common.permission_catalog (
  permission_key text PRIMARY KEY,
  domain_name text NOT NULL,
  resource_name text NOT NULL,
  action_name text NOT NULL,
  description text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT permission_catalog_key_format CHECK (permission_key ~ E'^[a-z]+\\.[a-z_]+\\.[a-z_]+$'),
  CONSTRAINT permission_catalog_parts_present CHECK (
    btrim(domain_name) <> '' AND btrim(resource_name) <> '' AND btrim(action_name) <> ''
  ),
  CONSTRAINT permission_catalog_status_valid CHECK (status IN ('ACTIVE', 'DEPRECATED'))
);

COMMENT ON TABLE common.permission_catalog IS
  'Global permission-key catalogue. Runtime authorization workflows are outside Day 4.';

CREATE TABLE common.roles (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  role_key text NOT NULL,
  display_name text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  is_builtin boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT roles_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT roles_business_key UNIQUE (organization_id, role_key),
  CONSTRAINT roles_organization_fk FOREIGN KEY (organization_id)
    REFERENCES common.organizations (id) ON DELETE RESTRICT,
  CONSTRAINT roles_key_format CHECK (role_key ~ '^[a-z][a-z0-9_]*$'),
  CONSTRAINT roles_display_name_present CHECK (btrim(display_name) <> ''),
  CONSTRAINT roles_status_valid CHECK (status IN ('ACTIVE', 'INACTIVE', 'ARCHIVED')),
  CONSTRAINT roles_version_positive CHECK (version > 0),
  CONSTRAINT roles_archive_consistent CHECK (
    (status = 'ARCHIVED' AND archived_at IS NOT NULL)
    OR (status <> 'ARCHIVED' AND archived_at IS NULL)
  )
);

CREATE TABLE common.role_permissions (
  organization_id uuid NOT NULL,
  role_id uuid NOT NULL,
  permission_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (organization_id, role_id, permission_key),
  CONSTRAINT role_permissions_role_fk FOREIGN KEY (organization_id, role_id)
    REFERENCES common.roles (organization_id, id) ON DELETE RESTRICT,
  CONSTRAINT role_permissions_permission_fk FOREIGN KEY (permission_key)
    REFERENCES common.permission_catalog (permission_key) ON DELETE RESTRICT
);

CREATE INDEX role_permissions_permission_idx
  ON common.role_permissions (permission_key);

CREATE TABLE common.membership_roles (
  organization_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  role_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (organization_id, membership_id, role_id),
  CONSTRAINT membership_roles_membership_fk FOREIGN KEY (organization_id, membership_id)
    REFERENCES common.memberships (organization_id, id) ON DELETE RESTRICT,
  CONSTRAINT membership_roles_role_fk FOREIGN KEY (organization_id, role_id)
    REFERENCES common.roles (organization_id, id) ON DELETE RESTRICT
);

CREATE INDEX membership_roles_role_idx
  ON common.membership_roles (organization_id, role_id);

CREATE TABLE common.branches (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  parent_branch_id uuid,
  status text NOT NULL DEFAULT 'ACTIVE',
  version bigint NOT NULL DEFAULT 1,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT branches_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT branches_business_key UNIQUE (organization_id, code),
  CONSTRAINT branches_organization_fk FOREIGN KEY (organization_id)
    REFERENCES common.organizations (id) ON DELETE RESTRICT,
  CONSTRAINT branches_parent_fk FOREIGN KEY (organization_id, parent_branch_id)
    REFERENCES common.branches (organization_id, id) ON DELETE RESTRICT,
  CONSTRAINT branches_code_present CHECK (btrim(code) <> ''),
  CONSTRAINT branches_name_present CHECK (btrim(name) <> ''),
  CONSTRAINT branches_not_own_parent CHECK (parent_branch_id IS NULL OR parent_branch_id <> id),
  CONSTRAINT branches_status_valid CHECK (status IN ('ACTIVE', 'INACTIVE', 'ARCHIVED')),
  CONSTRAINT branches_version_positive CHECK (version > 0),
  CONSTRAINT branches_archive_consistent CHECK (
    (status = 'ARCHIVED' AND archived_at IS NOT NULL)
    OR (status <> 'ARCHIVED' AND archived_at IS NULL)
  )
);

CREATE INDEX branches_parent_idx
  ON common.branches (organization_id, parent_branch_id);

CREATE TABLE common.fiscal_years (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  version bigint NOT NULL DEFAULT 1,
  closed_at timestamptz,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fiscal_years_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT fiscal_years_business_key UNIQUE (organization_id, code),
  CONSTRAINT fiscal_years_organization_fk FOREIGN KEY (organization_id)
    REFERENCES common.organizations (id) ON DELETE RESTRICT,
  CONSTRAINT fiscal_years_name_present CHECK (btrim(name) <> ''),
  CONSTRAINT fiscal_years_dates_valid CHECK (starts_on <= ends_on),
  CONSTRAINT fiscal_years_status_valid CHECK (status IN ('ACTIVE', 'CLOSED', 'ARCHIVED')),
  CONSTRAINT fiscal_years_version_positive CHECK (version > 0),
  CONSTRAINT fiscal_years_closed_consistent CHECK (
    (status = 'ACTIVE' AND closed_at IS NULL)
    OR (status IN ('CLOSED', 'ARCHIVED') AND closed_at IS NOT NULL)
  ),
  CONSTRAINT fiscal_years_archive_consistent CHECK (
    (status = 'ARCHIVED' AND archived_at IS NOT NULL)
    OR (status <> 'ARCHIVED' AND archived_at IS NULL)
  )
);

CREATE TABLE common.access_grants (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  client_organization_id uuid NOT NULL,
  organization_relationship_id uuid NOT NULL,
  branch_id uuid,
  fiscal_year_id uuid,
  scope_type text NOT NULL,
  domain_scope text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  effective_from date NOT NULL,
  effective_to date,
  version bigint NOT NULL DEFAULT 1,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT access_grants_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT access_grants_client_key UNIQUE (organization_id, client_organization_id, id),
  CONSTRAINT access_grants_organization_fk FOREIGN KEY (organization_id)
    REFERENCES common.organizations (id) ON DELETE RESTRICT,
  CONSTRAINT access_grants_membership_fk FOREIGN KEY (organization_id, membership_id)
    REFERENCES common.memberships (organization_id, id) ON DELETE RESTRICT,
  CONSTRAINT access_grants_relationship_fk FOREIGN KEY (
    organization_id,
    client_organization_id,
    organization_relationship_id
  ) REFERENCES common.organization_relationships (
    organization_id,
    related_organization_id,
    id
  ) ON DELETE RESTRICT,
  CONSTRAINT access_grants_branch_fk FOREIGN KEY (client_organization_id, branch_id)
    REFERENCES common.branches (organization_id, id) ON DELETE RESTRICT,
  CONSTRAINT access_grants_fiscal_year_fk FOREIGN KEY (client_organization_id, fiscal_year_id)
    REFERENCES common.fiscal_years (organization_id, id) ON DELETE RESTRICT,
  CONSTRAINT access_grants_not_self CHECK (organization_id <> client_organization_id),
  CONSTRAINT access_grants_scope_valid CHECK (
    (scope_type = 'ORGANIZATION' AND branch_id IS NULL AND fiscal_year_id IS NULL)
    OR (scope_type = 'BRANCH' AND branch_id IS NOT NULL AND fiscal_year_id IS NULL)
    OR (scope_type = 'FISCAL_YEAR' AND branch_id IS NULL AND fiscal_year_id IS NOT NULL)
    OR (scope_type = 'BRANCH_FISCAL_YEAR' AND branch_id IS NOT NULL AND fiscal_year_id IS NOT NULL)
  ),
  CONSTRAINT access_grants_domain_valid CHECK (domain_scope IN ('COMMON', 'PRACTICE', 'ACCOUNTING', 'ALL')),
  CONSTRAINT access_grants_status_valid CHECK (status IN ('ACTIVE', 'SUSPENDED', 'REVOKED', 'EXPIRED')),
  CONSTRAINT access_grants_dates_valid CHECK (effective_to IS NULL OR effective_from <= effective_to),
  CONSTRAINT access_grants_revocation_consistent CHECK (
    (status = 'REVOKED' AND revoked_at IS NOT NULL)
    OR (status <> 'REVOKED' AND revoked_at IS NULL)
  ),
  CONSTRAINT access_grants_version_positive CHECK (version > 0)
);

CREATE INDEX access_grants_membership_idx
  ON common.access_grants (organization_id, membership_id, status);
CREATE INDEX access_grants_client_idx
  ON common.access_grants (client_organization_id, domain_scope, status);
CREATE INDEX access_grants_relationship_idx
  ON common.access_grants (organization_id, client_organization_id, organization_relationship_id);
CREATE INDEX access_grants_branch_idx
  ON common.access_grants (client_organization_id, branch_id);
CREATE INDEX access_grants_fiscal_year_idx
  ON common.access_grants (client_organization_id, fiscal_year_id);

CREATE FUNCTION common.validate_access_grant_relationship()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  relationship_status text;
  relationship_from date;
  relationship_to date;
BEGIN
  SELECT status, effective_from, effective_to
    INTO relationship_status, relationship_from, relationship_to
  FROM common.organization_relationships
  WHERE organization_id = NEW.organization_id
    AND related_organization_id = NEW.client_organization_id
    AND id = NEW.organization_relationship_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Access grant requires its declared organization relationship.'
      USING ERRCODE = '23503';
  END IF;
  IF NEW.status IN ('ACTIVE', 'SUSPENDED') AND relationship_status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'Access grant requires an active organization relationship.'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.effective_from < relationship_from
    OR (relationship_to IS NOT NULL AND (NEW.effective_to IS NULL OR NEW.effective_to > relationship_to)) THEN
    RAISE EXCEPTION 'Access grant dates must be contained by the organization relationship.'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER access_grants_relationship_consistency
BEFORE INSERT OR UPDATE OF
  organization_id,
  client_organization_id,
  organization_relationship_id,
  branch_id,
  fiscal_year_id,
  scope_type,
  status,
  effective_from,
  effective_to
ON common.access_grants
FOR EACH ROW EXECUTE FUNCTION common.validate_access_grant_relationship();

CREATE FUNCTION common.validate_relationship_change_against_grants()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM common.access_grants AS grant_record
    WHERE grant_record.organization_id = NEW.organization_id
      AND grant_record.client_organization_id = NEW.related_organization_id
      AND grant_record.organization_relationship_id = NEW.id
      AND grant_record.status IN ('ACTIVE', 'SUSPENDED')
      AND (
        NEW.status <> 'ACTIVE'
        OR grant_record.effective_from < NEW.effective_from
        OR (NEW.effective_to IS NOT NULL AND (
          grant_record.effective_to IS NULL OR grant_record.effective_to > NEW.effective_to
        ))
      )
  ) THEN
    RAISE EXCEPTION 'Organization relationship change would invalidate an active access grant.'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER organization_relationships_grant_consistency
BEFORE UPDATE OF organization_id, related_organization_id, status, effective_from, effective_to
ON common.organization_relationships
FOR EACH ROW EXECUTE FUNCTION common.validate_relationship_change_against_grants();
