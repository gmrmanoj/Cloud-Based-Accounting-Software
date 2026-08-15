CREATE TABLE common.user_credentials (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL UNIQUE,
  normalized_login_identifier text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'ACTIVE',
  password_algorithm text NOT NULL,
  password_algorithm_version integer NOT NULL,
  password_salt bytea NOT NULL,
  password_tag bytea NOT NULL,
  password_memory_kib integer NOT NULL,
  password_passes integer NOT NULL,
  password_parallelism integer NOT NULL,
  password_tag_length integer NOT NULL,
  password_changed_at timestamptz NOT NULL,
  disabled_at timestamptz,
  archived_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT user_credentials_user_fk FOREIGN KEY (user_id)
    REFERENCES common.users (id) ON DELETE RESTRICT,
  CONSTRAINT user_credentials_identifier_present CHECK (
    normalized_login_identifier = btrim(normalized_login_identifier)
    AND char_length(normalized_login_identifier) BETWEEN 1 AND 320
  ),
  CONSTRAINT user_credentials_status_valid CHECK (status IN ('ACTIVE', 'DISABLED', 'ARCHIVED')),
  CONSTRAINT user_credentials_algorithm_valid CHECK (
    password_algorithm = 'ARGON2ID'
    AND password_algorithm_version = 19
    AND password_memory_kib >= 19456
    AND password_passes >= 2
    AND password_parallelism = 1
    AND password_tag_length >= 32
    AND octet_length(password_salt) >= 16
    AND octet_length(password_tag) = password_tag_length
  ),
  CONSTRAINT user_credentials_status_timestamps_valid CHECK (
    (status = 'ACTIVE' AND disabled_at IS NULL AND archived_at IS NULL)
    OR (status = 'DISABLED' AND disabled_at IS NOT NULL AND archived_at IS NULL)
    OR (status = 'ARCHIVED' AND archived_at IS NOT NULL)
  ),
  CONSTRAINT user_credentials_version_positive CHECK (version > 0)
);

COMMENT ON TABLE common.user_credentials IS
  'One immutable local login identifier per global Common user. Rows are disabled or archived, never deleted or reassigned.';

CREATE FUNCTION common.enforce_user_credential_identity_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.user_id IS DISTINCT FROM OLD.user_id
    OR NEW.normalized_login_identifier IS DISTINCT FROM OLD.normalized_login_identifier
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'credential identity and login identifier are immutable';
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION common.reject_user_credential_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'user credentials must be disabled or archived, not deleted';
END
$$;

CREATE TRIGGER user_credentials_identity_immutable
BEFORE UPDATE ON common.user_credentials
FOR EACH ROW EXECUTE FUNCTION common.enforce_user_credential_identity_immutable();

CREATE TRIGGER user_credentials_delete_rejected
BEFORE DELETE ON common.user_credentials
FOR EACH ROW EXECUTE FUNCTION common.reject_user_credential_delete();

CREATE TABLE common.sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  token_digest bytea NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'ACTIVE',
  authenticated_at timestamptz NOT NULL,
  issued_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  idle_expires_at timestamptz NOT NULL,
  absolute_expires_at timestamptz NOT NULL,
  active_organization_id uuid,
  active_membership_id uuid,
  active_organization_selected_at timestamptz,
  rotated_from_session_id uuid,
  revoked_at timestamptz,
  revocation_reason text,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT sessions_user_fk FOREIGN KEY (user_id)
    REFERENCES common.users (id) ON DELETE RESTRICT,
  CONSTRAINT sessions_active_membership_fk FOREIGN KEY (
    active_organization_id,
    active_membership_id,
    user_id
  ) REFERENCES common.memberships (organization_id, id, user_id) ON DELETE RESTRICT,
  CONSTRAINT sessions_rotated_from_fk FOREIGN KEY (rotated_from_session_id)
    REFERENCES common.sessions (id) ON DELETE RESTRICT,
  CONSTRAINT sessions_token_digest_length CHECK (octet_length(token_digest) = 32),
  CONSTRAINT sessions_status_valid CHECK (status IN ('ACTIVE', 'EXPIRED', 'REVOKED')),
  CONSTRAINT sessions_context_complete CHECK (
    (
      active_organization_id IS NULL
      AND active_membership_id IS NULL
      AND active_organization_selected_at IS NULL
    )
    OR (
      active_organization_id IS NOT NULL
      AND active_membership_id IS NOT NULL
      AND active_organization_selected_at IS NOT NULL
    )
  ),
  CONSTRAINT sessions_timestamps_valid CHECK (
    authenticated_at <= issued_at
    AND issued_at <= last_seen_at
    AND last_seen_at < idle_expires_at
    AND idle_expires_at <= last_seen_at + INTERVAL '30 minutes'
    AND idle_expires_at <= absolute_expires_at
    AND absolute_expires_at = authenticated_at + INTERVAL '8 hours'
    AND (
      active_organization_selected_at IS NULL
      OR active_organization_selected_at BETWEEN authenticated_at AND issued_at
    )
  ),
  CONSTRAINT sessions_revocation_valid CHECK (
    (status = 'REVOKED' AND revoked_at IS NOT NULL AND revocation_reason IS NOT NULL)
    OR (status <> 'REVOKED' AND revoked_at IS NULL AND revocation_reason IS NULL)
  ),
  CONSTRAINT sessions_revocation_reason_valid CHECK (
    revocation_reason IS NULL
    OR revocation_reason IN (
      'SESSION_REVOKED',
      'SESSION_ROTATED',
      'USER_DISABLED',
      'USER_ARCHIVED',
      'PASSWORD_CHANGED',
      'CREDENTIAL_COMPROMISED'
    )
  )
);

COMMENT ON TABLE common.sessions IS
  'Opaque web sessions. Only SHA-256 token digests are stored; active organization context is always backed by the same user membership.';

CREATE INDEX sessions_user_active_oldest_idx
  ON common.sessions (user_id, issued_at, id)
  WHERE status = 'ACTIVE';
CREATE INDEX sessions_user_fk_idx
  ON common.sessions (user_id);
CREATE INDEX sessions_active_membership_idx
  ON common.sessions (active_organization_id, active_membership_id, user_id)
  WHERE active_organization_id IS NOT NULL;
CREATE INDEX sessions_active_membership_fk_idx
  ON common.sessions (active_organization_id, active_membership_id, user_id);
CREATE INDEX sessions_rotated_from_idx
  ON common.sessions (rotated_from_session_id)
  WHERE rotated_from_session_id IS NOT NULL;
CREATE INDEX sessions_rotated_from_fk_idx
  ON common.sessions (rotated_from_session_id);
CREATE INDEX sessions_expiry_idx
  ON common.sessions (idle_expires_at, absolute_expires_at)
  WHERE status = 'ACTIVE';

CREATE FUNCTION common.enforce_session_identity_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.user_id IS DISTINCT FROM OLD.user_id
    OR NEW.token_digest IS DISTINCT FROM OLD.token_digest
    OR NEW.authenticated_at IS DISTINCT FROM OLD.authenticated_at
    OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
    OR NEW.absolute_expires_at IS DISTINCT FROM OLD.absolute_expires_at
    OR NEW.active_organization_id IS DISTINCT FROM OLD.active_organization_id
    OR NEW.active_membership_id IS DISTINCT FROM OLD.active_membership_id
    OR NEW.active_organization_selected_at IS DISTINCT FROM OLD.active_organization_selected_at
    OR NEW.rotated_from_session_id IS DISTINCT FROM OLD.rotated_from_session_id
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'session identity, token, lifetime and selected context are immutable; rotate instead';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER sessions_identity_immutable
BEFORE UPDATE ON common.sessions
FOR EACH ROW EXECUTE FUNCTION common.enforce_session_identity_immutable();

CREATE TABLE common.authentication_throttles (
  id uuid PRIMARY KEY,
  throttle_scope text NOT NULL,
  key_digest bytea NOT NULL,
  failure_count integer NOT NULL DEFAULT 0,
  window_started_at timestamptz NOT NULL,
  last_failed_at timestamptz,
  cooldown_until timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT authentication_throttles_key UNIQUE (throttle_scope, key_digest),
  CONSTRAINT authentication_throttles_scope_valid CHECK (throttle_scope IN ('IDENTIFIER', 'SOURCE')),
  CONSTRAINT authentication_throttles_digest_length CHECK (octet_length(key_digest) = 32),
  CONSTRAINT authentication_throttles_failure_count_valid CHECK (failure_count >= 0),
  CONSTRAINT authentication_throttles_timestamps_valid CHECK (
    (last_failed_at IS NULL OR window_started_at <= last_failed_at)
    AND (cooldown_until IS NULL OR last_failed_at IS NOT NULL)
    AND expires_at > window_started_at
  )
);

COMMENT ON TABLE common.authentication_throttles IS
  'Multi-instance authentication failure counters keyed only by HMAC-pseudonymized identifier or source; raw submitted values are never stored.';

CREATE INDEX authentication_throttles_expiry_idx
  ON common.authentication_throttles (expires_at);
CREATE INDEX authentication_throttles_cooldown_idx
  ON common.authentication_throttles (cooldown_until)
  WHERE cooldown_until IS NOT NULL;

CREATE FUNCTION common.register_authentication_failure(
  throttle_id uuid,
  requested_scope text,
  requested_key_digest bytea,
  failure_limit integer
)
RETURNS TABLE (limited boolean, retry_after_seconds integer)
LANGUAGE plpgsql
AS $$
DECLARE
  current_failure_count integer;
  current_window_started_at timestamptz;
  current_cooldown_until timestamptz;
  reference_timestamp timestamptz := clock_timestamp();
  next_failure_count integer;
  next_window_started_at timestamptz;
  next_cooldown_until timestamptz;
BEGIN
  IF failure_limit <= 0 THEN
    RAISE EXCEPTION 'authentication throttle limit must be positive';
  END IF;

  INSERT INTO common.authentication_throttles (
    id,
    throttle_scope,
    key_digest,
    failure_count,
    window_started_at,
    expires_at
  ) VALUES (
    throttle_id,
    requested_scope,
    requested_key_digest,
    0,
    reference_timestamp,
    reference_timestamp + INTERVAL '30 minutes'
  )
  ON CONFLICT (throttle_scope, key_digest) DO NOTHING;

  SELECT failure_count, window_started_at, cooldown_until
    INTO current_failure_count, current_window_started_at, current_cooldown_until
  FROM common.authentication_throttles
  WHERE throttle_scope = requested_scope
    AND key_digest = requested_key_digest
  FOR UPDATE;

  -- A concurrent caller may have waited for the row lock. Refresh the database
  -- time after lock acquisition so timestamps remain monotonic across instances.
  reference_timestamp := clock_timestamp();

  IF current_cooldown_until IS NOT NULL AND current_cooldown_until > reference_timestamp THEN
    RETURN QUERY SELECT true, CEIL(EXTRACT(EPOCH FROM current_cooldown_until - reference_timestamp))::integer;
    RETURN;
  END IF;

  IF current_window_started_at + INTERVAL '15 minutes' <= reference_timestamp THEN
    next_failure_count := 1;
    next_window_started_at := reference_timestamp;
  ELSE
    next_failure_count := current_failure_count + 1;
    next_window_started_at := current_window_started_at;
  END IF;

  IF next_failure_count >= failure_limit THEN
    next_cooldown_until := reference_timestamp + INTERVAL '15 minutes';
  ELSE
    next_cooldown_until := NULL;
  END IF;

  UPDATE common.authentication_throttles
  SET failure_count = next_failure_count,
      window_started_at = next_window_started_at,
      last_failed_at = reference_timestamp,
      cooldown_until = next_cooldown_until,
      expires_at = COALESCE(next_cooldown_until, reference_timestamp) + INTERVAL '30 minutes',
      updated_at = reference_timestamp
  WHERE throttle_scope = requested_scope
    AND key_digest = requested_key_digest;

  RETURN QUERY SELECT
    next_cooldown_until IS NOT NULL,
    CASE
      WHEN next_cooldown_until IS NULL THEN 0
      ELSE CEIL(EXTRACT(EPOCH FROM next_cooldown_until - reference_timestamp))::integer
    END;
END
$$;

ALTER TABLE common.audit_events
  DROP CONSTRAINT audit_events_organization_fk,
  DROP CONSTRAINT audit_events_actor_context_valid,
  ALTER COLUMN organization_id DROP NOT NULL,
  ADD COLUMN request_id text,
  ADD COLUMN reason_code text,
  ADD COLUMN source text;

ALTER TABLE common.audit_events
  ADD CONSTRAINT audit_events_organization_fk FOREIGN KEY (organization_id)
    REFERENCES common.organizations (id) ON DELETE RESTRICT,
  ADD CONSTRAINT audit_events_request_present CHECK (request_id IS NULL OR btrim(request_id) <> ''),
  ADD CONSTRAINT audit_events_reason_format CHECK (reason_code IS NULL OR reason_code ~ '^[A-Z][A-Z0-9_]{0,127}$'),
  ADD CONSTRAINT audit_events_source_valid CHECK (source IS NULL OR source IN ('WEB', 'MOBILE', 'API', 'SYSTEM')),
  ADD CONSTRAINT audit_events_actor_context_valid CHECK (
    (
      actor_user_id IS NULL
      AND actor_membership_organization_id IS NULL
      AND actor_membership_id IS NULL
      AND access_grant_id IS NULL
    )
    OR (
      actor_user_id IS NOT NULL
      AND actor_membership_organization_id IS NULL
      AND actor_membership_id IS NULL
      AND access_grant_id IS NULL
    )
    OR (
      organization_id IS NOT NULL
      AND actor_user_id IS NOT NULL
      AND actor_membership_organization_id IS NOT NULL
      AND actor_membership_id IS NOT NULL
      AND actor_membership_organization_id IS NOT DISTINCT FROM organization_id
      AND access_grant_id IS NULL
    )
    OR (
      organization_id IS NOT NULL
      AND actor_user_id IS NOT NULL
      AND actor_membership_organization_id IS NOT NULL
      AND actor_membership_id IS NOT NULL
      AND actor_membership_organization_id IS DISTINCT FROM organization_id
      AND access_grant_id IS NOT NULL
    )
  ),
  ADD CONSTRAINT audit_events_global_context_valid CHECK (
    organization_id IS NOT NULL
    OR (
      action IN (
        'auth.sign_in.succeeded',
        'auth.sign_in.failed',
        'auth.sign_out.succeeded',
        'auth.session.renewed',
        'auth.session.expired',
        'auth.session.revoked',
        'organization.context.selection_denied',
        'organization.membership.access_denied'
      )
      AND target_domain = 'COMMON'
      AND actor_membership_organization_id IS NULL
      AND actor_membership_id IS NULL
      AND access_grant_id IS NULL
    )
  ),
  ADD CONSTRAINT audit_events_security_contract_valid CHECK (
    action NOT IN (
      'auth.sign_in.succeeded',
      'auth.sign_in.failed',
      'auth.sign_out.succeeded',
      'auth.session.renewed',
      'auth.session.expired',
      'auth.session.revoked',
      'organization.context.selected',
      'organization.context.selection_denied',
      'organization.membership.access_denied'
    )
    OR (
      request_id IS NOT NULL
      AND reason_code IS NOT NULL
      AND source IS NOT NULL
      AND target_domain = 'COMMON'
      AND change_summary = '{}'::jsonb
      AND source_metadata = '{}'::jsonb
      AND access_grant_id IS NULL
      AND (
        action NOT LIKE 'auth.%'
        OR (actor_membership_organization_id IS NULL AND actor_membership_id IS NULL)
      )
      AND (
        (action = 'auth.sign_in.succeeded' AND outcome = 'SUCCESS' AND reason_code = 'AUTHENTICATED')
        OR (action = 'auth.sign_in.failed' AND outcome = 'FAILURE' AND reason_code IN ('INVALID_CREDENTIALS', 'RATE_LIMITED'))
        OR (action = 'auth.sign_out.succeeded' AND outcome = 'SUCCESS' AND reason_code IN ('SESSION_REVOKED', 'SESSION_ABSENT'))
        OR (action = 'auth.session.renewed' AND outcome = 'SUCCESS' AND reason_code = 'SESSION_RENEWED')
        OR (action = 'auth.session.expired' AND outcome = 'FAILURE' AND reason_code = 'SESSION_EXPIRED')
        OR (action = 'auth.session.revoked' AND outcome = 'FAILURE' AND reason_code = 'SESSION_REVOKED')
        OR (action = 'organization.context.selected' AND outcome = 'SUCCESS' AND reason_code = 'CONTEXT_SELECTED' AND organization_id IS NOT NULL)
        OR (
          action = 'organization.context.selection_denied'
          AND outcome = 'DENIED'
          AND reason_code IN ('USER_INACTIVE', 'ORGANIZATION_INACTIVE', 'MEMBERSHIP_INACTIVE', 'RESOURCE_NOT_FOUND')
        )
        OR (
          action = 'organization.membership.access_denied'
          AND outcome = 'DENIED'
          AND reason_code IN ('MEMBERSHIP_INACTIVE', 'ACTIVE_ORGANIZATION_REQUIRED', 'RESOURCE_NOT_FOUND')
          AND (organization_id IS NOT NULL OR reason_code = 'ACTIVE_ORGANIZATION_REQUIRED')
        )
      )
    )
  );

CREATE INDEX audit_events_global_security_timeline_idx
  ON common.audit_events (occurred_at DESC, action)
  WHERE organization_id IS NULL;
CREATE INDEX audit_events_request_idx
  ON common.audit_events (request_id)
  WHERE request_id IS NOT NULL;

COMMENT ON COLUMN common.audit_events.organization_id IS
  'Tenant context for domain events. Null is limited to frozen Common authentication or denied-selection events before a valid tenant context exists.';
