CREATE TABLE common.outbox_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  event_type text NOT NULL,
  schema_version integer NOT NULL,
  producer text NOT NULL,
  actor_user_id uuid,
  aggregate_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  correlation_id text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'PENDING',
  occurred_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  available_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  delivered_at timestamptz,
  attempt_count integer NOT NULL DEFAULT 0,
  CONSTRAINT outbox_events_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT outbox_events_organization_fk FOREIGN KEY (organization_id)
    REFERENCES common.organizations (id) ON DELETE RESTRICT,
  CONSTRAINT outbox_events_actor_fk FOREIGN KEY (actor_user_id)
    REFERENCES common.users (id) ON DELETE RESTRICT,
  CONSTRAINT outbox_events_event_type_present CHECK (btrim(event_type) <> ''),
  CONSTRAINT outbox_events_schema_version_positive CHECK (schema_version > 0),
  CONSTRAINT outbox_events_producer_present CHECK (btrim(producer) <> ''),
  CONSTRAINT outbox_events_aggregate_type_present CHECK (btrim(aggregate_type) <> ''),
  CONSTRAINT outbox_events_correlation_present CHECK (btrim(correlation_id) <> ''),
  CONSTRAINT outbox_events_payload_object CHECK (jsonb_typeof(payload) = 'object'),
  CONSTRAINT outbox_events_status_valid CHECK (status IN ('PENDING', 'PROCESSING', 'DELIVERED', 'FAILED', 'DEAD_LETTER')),
  CONSTRAINT outbox_events_attempt_count_valid CHECK (attempt_count >= 0),
  CONSTRAINT outbox_events_delivery_consistent CHECK (
    (status = 'DELIVERED' AND delivered_at IS NOT NULL)
    OR (status <> 'DELIVERED' AND delivered_at IS NULL)
  )
);

CREATE INDEX outbox_events_dispatch_idx
  ON common.outbox_events (status, available_at, occurred_at);
CREATE INDEX outbox_events_actor_idx
  ON common.outbox_events (actor_user_id);

CREATE TABLE common.inbox_receipts (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  consumer_name text NOT NULL,
  event_id uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT inbox_receipts_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT inbox_receipts_idempotency_key UNIQUE (organization_id, consumer_name, event_id),
  CONSTRAINT inbox_receipts_organization_fk FOREIGN KEY (organization_id)
    REFERENCES common.organizations (id) ON DELETE RESTRICT,
  CONSTRAINT inbox_receipts_consumer_present CHECK (btrim(consumer_name) <> '')
);

CREATE TABLE common.notifications (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  source_event_id uuid,
  notification_kind text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'PENDING',
  version bigint NOT NULL DEFAULT 1,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT notifications_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT notifications_organization_fk FOREIGN KEY (organization_id)
    REFERENCES common.organizations (id) ON DELETE RESTRICT,
  CONSTRAINT notifications_kind_present CHECK (btrim(notification_kind) <> ''),
  CONSTRAINT notifications_payload_object CHECK (jsonb_typeof(payload) = 'object'),
  CONSTRAINT notifications_status_valid CHECK (status IN ('PENDING', 'ACTIVE', 'COMPLETED', 'ARCHIVED')),
  CONSTRAINT notifications_version_positive CHECK (version > 0),
  CONSTRAINT notifications_archive_consistent CHECK (
    (status = 'ARCHIVED' AND archived_at IS NOT NULL)
    OR (status <> 'ARCHIVED' AND archived_at IS NULL)
  )
);

CREATE INDEX notifications_source_event_idx
  ON common.notifications (organization_id, source_event_id);

CREATE TABLE common.notification_preferences (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  notification_kind text NOT NULL,
  channel text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT notification_preferences_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT notification_preferences_business_key UNIQUE (
    organization_id,
    membership_id,
    notification_kind,
    channel
  ),
  CONSTRAINT notification_preferences_membership_fk FOREIGN KEY (organization_id, membership_id)
    REFERENCES common.memberships (organization_id, id) ON DELETE RESTRICT,
  CONSTRAINT notification_preferences_kind_present CHECK (btrim(notification_kind) <> ''),
  CONSTRAINT notification_preferences_channel_valid CHECK (channel IN ('IN_APP', 'EMAIL', 'PUSH')),
  CONSTRAINT notification_preferences_version_positive CHECK (version > 0)
);

CREATE TABLE common.notification_recipients (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  notification_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'UNREAD',
  read_at timestamptz,
  dismissed_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT notification_recipients_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT notification_recipients_notification_key UNIQUE (organization_id, notification_id, id),
  CONSTRAINT notification_recipients_business_key UNIQUE (organization_id, notification_id, membership_id),
  CONSTRAINT notification_recipients_notification_fk FOREIGN KEY (organization_id, notification_id)
    REFERENCES common.notifications (organization_id, id) ON DELETE RESTRICT,
  CONSTRAINT notification_recipients_membership_fk FOREIGN KEY (organization_id, membership_id)
    REFERENCES common.memberships (organization_id, id) ON DELETE RESTRICT,
  CONSTRAINT notification_recipients_status_valid CHECK (status IN ('UNREAD', 'READ', 'DISMISSED')),
  CONSTRAINT notification_recipients_read_consistent CHECK (
    (status = 'UNREAD' AND read_at IS NULL AND dismissed_at IS NULL)
    OR (status = 'READ' AND read_at IS NOT NULL AND dismissed_at IS NULL)
    OR (status = 'DISMISSED' AND dismissed_at IS NOT NULL)
  ),
  CONSTRAINT notification_recipients_timestamps_valid CHECK (
    (read_at IS NULL OR read_at >= created_at)
    AND (dismissed_at IS NULL OR dismissed_at >= created_at)
  ),
  CONSTRAINT notification_recipients_version_positive CHECK (version > 0)
);

CREATE INDEX notification_recipients_membership_idx
  ON common.notification_recipients (organization_id, membership_id);

CREATE TABLE common.notification_deliveries (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  notification_recipient_id uuid NOT NULL,
  channel text NOT NULL,
  attempt_number integer NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  provider_reference text,
  safe_error_code text,
  attempted_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  delivered_at timestamptz,
  CONSTRAINT notification_deliveries_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT notification_deliveries_attempt_key UNIQUE (
    organization_id,
    notification_recipient_id,
    channel,
    attempt_number
  ),
  CONSTRAINT notification_deliveries_recipient_fk FOREIGN KEY (
    organization_id,
    notification_recipient_id
  ) REFERENCES common.notification_recipients (organization_id, id) ON DELETE RESTRICT,
  CONSTRAINT notification_deliveries_channel_valid CHECK (channel IN ('IN_APP', 'EMAIL', 'PUSH')),
  CONSTRAINT notification_deliveries_attempt_positive CHECK (attempt_number > 0),
  CONSTRAINT notification_deliveries_status_valid CHECK (status IN ('PENDING', 'SENT', 'DELIVERED', 'FAILED')),
  CONSTRAINT notification_deliveries_delivery_consistent CHECK (
    (status = 'DELIVERED' AND delivered_at IS NOT NULL)
    OR (status <> 'DELIVERED' AND delivered_at IS NULL)
  )
);

CREATE TABLE common.activity_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  actor_user_id uuid,
  event_type text NOT NULL,
  target_domain text NOT NULL,
  target_type text NOT NULL,
  target_id uuid NOT NULL,
  correlation_id text NOT NULL,
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT activity_events_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT activity_events_organization_fk FOREIGN KEY (organization_id)
    REFERENCES common.organizations (id) ON DELETE RESTRICT,
  CONSTRAINT activity_events_actor_fk FOREIGN KEY (actor_user_id)
    REFERENCES common.users (id) ON DELETE RESTRICT,
  CONSTRAINT activity_events_event_type_present CHECK (btrim(event_type) <> ''),
  CONSTRAINT activity_events_target_domain_valid CHECK (target_domain IN ('COMMON', 'PRACTICE', 'ACCOUNTING')),
  CONSTRAINT activity_events_target_type_present CHECK (btrim(target_type) <> ''),
  CONSTRAINT activity_events_correlation_present CHECK (btrim(correlation_id) <> ''),
  CONSTRAINT activity_events_summary_object CHECK (jsonb_typeof(summary) = 'object')
);

CREATE INDEX activity_events_timeline_idx
  ON common.activity_events (organization_id, occurred_at DESC);
CREATE INDEX activity_events_actor_idx
  ON common.activity_events (actor_user_id);

CREATE TABLE common.audit_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  actor_user_id uuid,
  actor_membership_organization_id uuid,
  actor_membership_id uuid,
  access_grant_id uuid,
  action text NOT NULL,
  outcome text NOT NULL,
  correlation_id text NOT NULL,
  target_domain text NOT NULL,
  target_type text NOT NULL,
  target_id uuid,
  change_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  source_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT audit_events_tenant_key UNIQUE (organization_id, id),
  CONSTRAINT audit_events_organization_fk FOREIGN KEY (organization_id)
    REFERENCES common.organizations (id) ON DELETE RESTRICT,
  CONSTRAINT audit_events_actor_user_fk FOREIGN KEY (actor_user_id)
    REFERENCES common.users (id) ON DELETE RESTRICT,
  CONSTRAINT audit_events_actor_membership_fk FOREIGN KEY (
    actor_membership_organization_id,
    actor_membership_id,
    actor_user_id
  ) REFERENCES common.memberships (organization_id, id, user_id) ON DELETE RESTRICT,
  CONSTRAINT audit_events_access_grant_fk FOREIGN KEY (
    actor_membership_organization_id,
    organization_id,
    access_grant_id
  ) REFERENCES common.access_grants (
    organization_id,
    client_organization_id,
    id
  ) ON DELETE RESTRICT,
  CONSTRAINT audit_events_actor_context_valid CHECK (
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
      actor_user_id IS NOT NULL
      AND actor_membership_organization_id IS NOT NULL
      AND actor_membership_id IS NOT NULL
      AND actor_membership_organization_id IS NOT DISTINCT FROM organization_id
      AND access_grant_id IS NULL
    )
    OR (
      actor_user_id IS NOT NULL
      AND actor_membership_organization_id IS NOT NULL
      AND actor_membership_id IS NOT NULL
      AND actor_membership_organization_id IS DISTINCT FROM organization_id
      AND access_grant_id IS NOT NULL
    )
  ),
  CONSTRAINT audit_events_action_present CHECK (btrim(action) <> ''),
  CONSTRAINT audit_events_outcome_valid CHECK (outcome IN ('SUCCESS', 'DENIED', 'FAILURE')),
  CONSTRAINT audit_events_correlation_present CHECK (btrim(correlation_id) <> ''),
  CONSTRAINT audit_events_target_domain_valid CHECK (target_domain IN ('COMMON', 'PRACTICE', 'ACCOUNTING')),
  CONSTRAINT audit_events_target_type_present CHECK (btrim(target_type) <> ''),
  CONSTRAINT audit_events_change_summary_object CHECK (jsonb_typeof(change_summary) = 'object'),
  CONSTRAINT audit_events_source_metadata_object CHECK (jsonb_typeof(source_metadata) = 'object')
);

CREATE INDEX audit_events_tenant_timeline_idx
  ON common.audit_events (organization_id, occurred_at DESC);
CREATE INDEX audit_events_correlation_idx
  ON common.audit_events (organization_id, correlation_id);
CREATE INDEX audit_events_actor_user_idx
  ON common.audit_events (actor_user_id);
CREATE INDEX audit_events_actor_membership_idx
  ON common.audit_events (actor_membership_organization_id, actor_membership_id, actor_user_id);
CREATE INDEX audit_events_access_grant_idx
  ON common.audit_events (actor_membership_organization_id, organization_id, access_grant_id);

CREATE TRIGGER audit_events_append_only
BEFORE UPDATE OR DELETE ON common.audit_events
FOR EACH ROW EXECUTE FUNCTION common.reject_immutable_row_change();

COMMENT ON TABLE common.audit_events IS
  'Append-only through ordinary SQL operations. The current local migration/API role owns tables and could disable or replace triggers; production role separation remains required.';
