ALTER TABLE common.memberships
  ADD COLUMN administrative_reference text,
  ADD CONSTRAINT memberships_administrative_reference_valid CHECK (
    administrative_reference IS NULL
    OR (
      administrative_reference = btrim(administrative_reference)
      AND char_length(administrative_reference) BETWEEN 1 AND 128
    )
  );

INSERT INTO common.permission_catalog (
  permission_key,
  domain_name,
  resource_name,
  action_name,
  description
) VALUES
  ('common.organization.read', 'common', 'organization', 'read', 'View the active organization administration record.'),
  ('common.organization.edit', 'common', 'organization', 'edit', 'Edit approved organization administration fields.'),
  ('common.organization.admin', 'common', 'organization', 'admin', 'Inactivate or archive an active organization.'),
  ('common.membership.read', 'common', 'membership', 'read', 'View organization membership administration records.'),
  ('common.membership.create', 'common', 'membership', 'create', 'Provision an active membership through a trusted internal service.'),
  ('common.membership.edit', 'common', 'membership', 'edit', 'Edit approved membership administration fields.'),
  ('common.membership.assign', 'common', 'membership', 'assign', 'Assign organization roles to active memberships.'),
  ('common.membership.admin', 'common', 'membership', 'admin', 'Suspend, reactivate or end organization memberships.'),
  ('common.staff.read', 'common', 'staff', 'read', 'View organization staff profiles.'),
  ('common.staff.create', 'common', 'staff', 'create', 'Create a staff profile for an active membership.'),
  ('common.staff.edit', 'common', 'staff', 'edit', 'Edit approved staff profile fields.'),
  ('common.staff.assign', 'common', 'staff', 'assign', 'Associate organization administration work with staff profiles.'),
  ('common.staff.admin', 'common', 'staff', 'admin', 'Inactivate, reactivate or archive staff profiles.'),
  ('common.role.read', 'common', 'role', 'read', 'View organization roles and their active Common permissions.'),
  ('common.role.create', 'common', 'role', 'create', 'Create organization-defined custom roles.'),
  ('common.role.edit', 'common', 'role', 'edit', 'Edit approved custom-role fields.'),
  ('common.role.assign', 'common', 'role', 'assign', 'Assign or remove roles within the actor delegation ceiling.'),
  ('common.role.admin', 'common', 'role', 'admin', 'Inactivate, reactivate or archive custom roles.'),
  ('common.permission.read', 'common', 'permission', 'read', 'View the active Common permission catalogue.'),
  ('common.permission.review', 'common', 'permission', 'review', 'Review effective role authority without mutating the catalogue.'),
  ('common.permission.assign', 'common', 'permission', 'assign', 'Delegate permissions that the actor effectively possesses.');

ALTER TABLE common.audit_events
  DROP CONSTRAINT audit_events_global_context_valid;

ALTER TABLE common.audit_events
  ADD CONSTRAINT audit_events_global_context_valid CHECK (
    organization_id IS NOT NULL
    OR (
      (
        action IN (
          'auth.sign_in.succeeded',
          'auth.sign_in.failed',
          'auth.sign_out.succeeded',
          'auth.session.renewed',
          'auth.session.expired',
          'auth.session.revoked',
          'organization.context.selection_denied',
          'organization.membership.access_denied',
          'user.created',
          'user.credential.established',
          'user.status.changed'
        )
        OR (
          action = 'administration.mutation.denied'
          AND target_type = 'user'
          AND target_id IS NOT NULL
        )
      )
      AND target_domain = 'COMMON'
      AND actor_membership_organization_id IS NULL
      AND actor_membership_id IS NULL
      AND access_grant_id IS NULL
    )
  ),
  ADD CONSTRAINT audit_events_wp002_administration_contract_valid CHECK (
    action NOT IN (
      'user.created',
      'user.credential.established',
      'user.status.changed',
      'organization.created',
      'organization.updated',
      'organization.status.changed',
      'organization.reactivated',
      'membership.provisioned',
      'membership.updated',
      'membership.status.changed',
      'staff.created',
      'staff.updated',
      'staff.status.changed',
      'role.created',
      'role.updated',
      'role.status.changed',
      'role.permission.assigned',
      'role.permission.removed',
      'role.assignment.assigned',
      'role.assignment.removed',
      'organization.owner.bootstrapped',
      'organization.owner.transferred',
      'organization.owner.protection_denied',
      'authorization.permission.denied',
      'administration.mutation.denied'
    )
    OR (
      request_id IS NOT NULL
      AND reason_code IS NOT NULL
      AND source IS NOT NULL
      AND target_domain = 'COMMON'
      AND source_metadata = '{}'::jsonb
      AND access_grant_id IS NULL
      AND change_summary - ARRAY[
        'changedFields',
        'fromStatus',
        'toStatus',
        'expectedVersion',
        'newVersion',
        'relatedIds'
      ]::text[] = '{}'::jsonb
      AND (
        NOT (change_summary ? 'changedFields')
        OR jsonb_typeof(change_summary -> 'changedFields') = 'array'
      )
      AND (
        NOT (change_summary ? 'fromStatus')
        OR jsonb_typeof(change_summary -> 'fromStatus') = 'string'
      )
      AND (
        NOT (change_summary ? 'toStatus')
        OR jsonb_typeof(change_summary -> 'toStatus') = 'string'
      )
      AND (
        NOT (change_summary ? 'expectedVersion')
        OR jsonb_typeof(change_summary -> 'expectedVersion') = 'number'
      )
      AND (
        NOT (change_summary ? 'newVersion')
        OR jsonb_typeof(change_summary -> 'newVersion') = 'number'
      )
      AND (
        NOT (change_summary ? 'relatedIds')
        OR jsonb_typeof(change_summary -> 'relatedIds') = 'array'
      )
      AND (
        (
          action IN (
            'organization.owner.protection_denied',
            'authorization.permission.denied',
            'administration.mutation.denied'
          )
          AND outcome = 'DENIED'
        )
        OR (
          action NOT IN (
            'organization.owner.protection_denied',
            'authorization.permission.denied',
            'administration.mutation.denied'
          )
          AND outcome = 'SUCCESS'
        )
      )
      AND (
        organization_id IS NOT NULL
        OR action IN ('user.created', 'user.credential.established', 'user.status.changed')
        OR (
          action = 'administration.mutation.denied'
          AND target_type = 'user'
          AND target_id IS NOT NULL
        )
      )
    )
  );

COMMENT ON COLUMN common.memberships.administrative_reference IS
  'Optional organization-local administrative reference. It is not a login identifier, invitation state or credential lookup field.';

COMMENT ON CONSTRAINT audit_events_wp002_administration_contract_valid ON common.audit_events IS
  'Constrains the WP-002 administration catalogue to safe metadata keys and separates it from the frozen authentication event contract.';
