# Common database architecture

## Namespace ownership

| Schema | Owner | Day 4 content |
|---|---|---|
| `common` | Shared Foundation | Shared masters and infrastructure tables listed below |
| `practice` | Practice | Reserved; no Day 4 business tables |
| `accounting` | Accounting | Reserved; no Day 4 business tables |

Application tables are prohibited in `public`. Namespace creation is a Common platform bootstrap action and is not interpreted as Common ownership of future Practice or Accounting tables.

## Common table inventory

| Table | Ownership and purpose |
|---|---|
| `schema_migrations` | Global infrastructure migration ledger; no `organization_id` |
| `organizations` | Tenant root and legal-entity identity; no `organization_id` |
| `organization_relationships` | Tenant-owned directional provider/client relationships |
| `users` | Global identity metadata; no `organization_id` |
| `user_credentials` | One immutable normalized local login per global user with versioned Argon2id metadata; no organization key |
| `sessions` | Digest-only opaque web sessions with bounded lifetime and optional validated organization/membership context |
| `authentication_throttles` | PostgreSQL-backed pseudonymized identifier/source failure windows and cooldown state |
| `memberships` | User membership in an organization; WP-002 adds an optional non-identity administrative reference |
| `staff_profiles` | Organization-scoped staff extension of a membership |
| `client_profiles` | Optional one-to-one extension of the client organization |
| `permission_catalog` | Global permission-key catalogue; no `organization_id`; WP-002 seeds exactly 21 active Common administration keys |
| `roles`, `role_permissions`, `membership_roles` | Organization-scoped protected/custom role metadata, exact permission mappings and assignments |
| `branches`, `fiscal_years` | References owned by the relevant organization |
| `access_grants` | Explicit provider-to-client organization access scope |
| `documents`, `document_versions` | Common metadata and immutable file versions |
| `document_access_rules`, `document_releases` | Direct access and auditable release of a specific Common version |
| `notifications`, `notification_preferences`, `notification_recipients`, `notification_deliveries` | Notification aggregate, preference, recipient state, and delivery attempts |
| `activity_events` | Permission-filtered operational history |
| `audit_events` | Append-only evidence with actor/cross-organization context plus constrained global Common authentication and global-user administration events |
| `outbox_events`, `inbox_receipts` | Transactional event envelope and tenant-scoped idempotency receipt |

The SQL migrations are the exact source for columns, types, nullability, defaults, indexes, checks, and delete behavior. Identifiers are application-generated opaque UUIDv7-compatible values; no UUID extension is required. System times use UTC `timestamptz`, business/effective periods use `date`, states use text plus checks, and mutable roots carry a positive optimistic `version`. Every foreign key has a child-side primary, unique, or ordinary index whose leading columns match the complete foreign-key column list in order; an integration catalogue assertion enforces this convention.

## Tenant-safe foreign keys

Every UUID-keyed tenant-owned parent exposes a candidate key containing its tenant. A child reference repeats the tenant key:

```text
(organization_id, membership_id)
  -> common.memberships (organization_id, id)
```

The same convention covers roles, branches, fiscal years, documents, versions, notifications, and recipients. Separate foreign keys to an organization and a record ID are insufficient because they do not prove that the record belongs to that organization.

`access_grants` is intentionally cross-organization. Its three-column relationship foreign key proves the relationship is owned by the provider and targets the declared client. Optional branch and fiscal-year foreign keys use `client_organization_id`, so a provider branch/FY cannot be substituted. `scope_type` checks define whether neither, either, or both narrower references are required. Grant validation runs for inserts and every relevant relationship, provider/client, branch/FY, scope, status, and date update. Active/suspended grants select the relationship `FOR SHARE`; relationship status/date updates take a conflicting PostgreSQL row lock. Whichever transaction locks first completes into a valid state, while the conflicting transaction revalidates after waiting and is rejected if it would create an invalid grant.

This is relational integrity, not complete runtime tenant isolation. Data repositories must still filter every read and mutation by trusted server-side context. RLS is deferred as documented in ADR-003.

## Documents and typed links

`documents.current_version_id` uses a deferrable composite foreign key over `(organization_id, document_id, version_id)`. It rejects a version from another organization and a version from another document in the same organization. Document-version content, ownership, checksum, object key, byte length, authorship, version number, and creation timestamp are immutable, and versions cannot be deleted. The only update is one `PENDING`-to-`CLEAN`, `QUARANTINED`, or `FAILED` malware-scan transition with `malware_scanned_at`; terminal states cannot change again.

`document_releases` is append-only: ordinary update and delete operations fail. Release revocation is deferred because mutating a release would rewrite evidence; a future design requires a separate immutable revocation record or equivalent audited event.

There is no generic `entity_type/entity_id` document-link table. A future `practice.engagement_document_links` or `accounting.voucher_document_links` table may be created only with its domain parent and must have genuine foreign keys to that parent and `common.documents`.

## Audit and events

Audit events support exactly four actor forms: a system actor with no user context, a global user without membership context, a same-tenant user/membership without a grant, and a cross-organization user/membership with the matching provider/client grant. The membership candidate key and composite FK prove the membership belongs to the recorded user. Explicit null-complete checks prevent partial context and avoid accidental `NULL` success. WP-001 adds explicit request ID, reason code and source fields and permits `organization_id IS NULL` for the frozen pre-context Common authentication events. WP-002 adds a separate administration catalogue and narrowly allows null organization for successful global-user lifecycle events and validated global-user mutation denials; tenant events require organization context. WP-002 metadata is closed to safe states, changed-field names, opaque IDs and versions. Audit rows reject ordinary update/delete operations. No Common or domain foreign key cascades into audit deletion.

## WP-002 organization and authorization roots

The permission catalogue contains exactly 21 Common administration keys and no audit, catalogue-admin or future-domain permissions. Newly created or explicitly bootstrapped organizations receive two protected built-ins transactionally: `organization_owner` maps to all 21 keys and `organization_admin` maps to the 20 keys other than `common.organization.admin`. Existing organizations and memberships receive no inferred roles or authority.

Roles and their permission/assignment joins remain organization-scoped through composite keys. Runtime uses transaction advisory locks for owner-affecting changes and delegation decisions, then re-reads active user, organization, membership, staff, role, mapping and permission rows. That post-lock revalidation also applies when membership or staff reactivation could make dormant protected or delegated authority effective. Existing organization relationships, access grants and client-owned branches are the only narrower-scope evidence. No invitation, direct-user permission, inheritance, explicit-deny or scope-assignment table is added.

The optional membership `administrative_reference` is persisted unchanged only when it is 1–128 characters with no surrounding whitespace; validation rejects noncanonical input before the check constraint can fail. Public staff and custom-role creation recognize only `staff_profiles_code_key` and `roles_business_key` as expected organization-local uniqueness conflicts. Savepoint recovery keeps the containing transaction usable for the required safe denial audit; every other PostgreSQL error retains internal-failure semantics.

## WP-001 credential, session and throttle roots

`user_credentials` is a deliberate global Common security-infrastructure root. Its normalized login identifier remains globally unique in `ACTIVE`, `DISABLED` and `ARCHIVED` states; user binding and identifier are immutable, and ordinary deletion is rejected. The table stores algorithm/version/salt/tag/parameter metadata only and has no organization identifier.

`sessions` stores only the SHA-256 digest of a 256-bit opaque token. Checks enforce a 30-minute idle boundary, an eight-hour absolute boundary from original authentication, coherent rotation/context fields and status-specific revocation timestamps. Organization and membership foreign keys are composite and child-indexed. `authentication_throttles` stores only HMAC pseudonyms for normalized identifiers and sources and uses a database function with row locking for cross-instance failure accounting. Obsolete rows carry explicit expiry for bounded cleanup.

The local migration/API role currently owns the tables, so a privileged role can bypass triggers. Production runtime and migration ownership must later be separated. Activity, notification, outbox, and inbox tables establish persistence contracts only; Day 4 implements no workers or delivery behavior.

Notification recipient state uses these timestamp rules:

- `UNREAD`: `read_at` and `dismissed_at` are null.
- `READ`: `read_at` is present and `dismissed_at` is null.
- `DISMISSED`: `dismissed_at` is present; `read_at` may be present if the notification was read first or null for unread dismissal.

Neither timestamp may precede recipient creation.

## Migration operation

Migration files remain in their owner folder and use `YYYYMMDDTHHMMSSZ_domain_description.sql`. The direct-`pg` runner:

1. loads all three folders and rejects malformed or duplicate timestamp identifiers;
2. obtains a bounded session advisory lock;
3. detects whether `common.schema_migrations` exists;
4. applies the bootstrap SQL transactionally and records its checksum after the ledger exists;
5. applies later migrations in deterministic order;
6. treats unchanged recorded migrations as no-ops;
7. rejects changed checksums, missing history, and ambiguous order;
8. establishes transaction-local `standard_conforming_strings = on` before every migration query;
9. releases the session and lock on success or failure.

Migration SQL is sent directly to PostgreSQL without an unsafe client-side statement splitter. SQL files contain no secrets, and errors do not print the database URL. Migrations run only through the explicit command. Applied migrations are append-only; recovery uses backup/restore or a reviewed forward fix rather than destructive automatic rollback.

The repository validator uses fail-closed lexical scanning for line and nested block comments, ordinary strings, explicit PostgreSQL `E'...'` escape strings, quoted identifiers, and dollar-quoted bodies before recognizing schema-qualified table creation, alteration, and references. Ordinary strings containing backslashes are rejected as ambiguous, and explicit `E'...'` syntax is required for escape semantics. Token-aware checks prohibit executable `SET`, `RESET`, and direct `set_config` changes to `standard_conforming_strings`; direct calls are recognized when their setting target uses a supported ordinary, escape, or dollar-quoted literal. The runner independently establishes the known mode before each migration. Dollar-quoted procedural bodies remain opaque. The scanner catches multiline, quoted, commented, inline-FK, and `ALTER TABLE ... ADD CONSTRAINT` forms, and rejects unterminated or unsupported prefixed strings instead of silently skipping later DDL. It intentionally does not execute SQL or inspect dynamic DDL or configuration changes inside function bodies; those constructs are prohibited by review. This is repository governance, not database-role authorization or a complete SQL parser.

## Runtime impact

Revised WP-001 adds the bounded Common browser authentication/tenant foundation described above. Revised WP-002 adds only Common organization/global-user/membership/staff administration and shared RBAC evaluation. It adds no invitations, recovery, MFA, OAuth, Mobile authentication, module entitlement, RLS, UI, client/branch/financial-year CRUD, Practice workflow, Accounting book/voucher/ledger/inventory table, future-domain permission, document upload, notification worker, outbox publisher or inbox consumer. Existing accounting invariants and Client Portal restrictions are unchanged.
