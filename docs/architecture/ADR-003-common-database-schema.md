# ADR-003: Common database schemas and tenant-safe relational model

- Status: Accepted for Day 4 implementation
- Date: 2026-08-10

## Decision

The integrated PostgreSQL database uses three application schemas: `common`, `practice`, and `accounting`. Common owns the shared tenant, identity, client, branch/fiscal-year, document, notification, activity, audit, outbox, and inbox records. Practice and Accounting schemas are reserved on Day 4 but contain no business tables.

`organization` is both the tenant root and legal-entity identity. A client legal entity is an organization with an optional `common.client_profiles` extension. Accounting books will later belong directly to that client organization. There is no separate client identity, accounting-company master, or accounting-entity table. Branch and fiscal-year references belong to the same organization.

Tenant-owned parent tables expose `UNIQUE (organization_id, id)`. Same-tenant child relationships use composite foreign keys containing `organization_id`. An access grant is the deliberate cross-organization relationship: composite keys prove its provider, client organization, service relationship, and optional client-owned branch/fiscal year agree.

Active or suspended access grants lock and validate the referenced relationship during insert and every relevant update, including status-only reactivation. Relationship status/date changes validate existing grants under a conflicting row lock. This serialization ensures concurrent relationship and grant transactions cannot both commit an invalid active grant. Every Common foreign key has a child-side index whose leading columns match the complete foreign-key column order.

Global or root records do not receive a meaningless tenant column. The exceptions are:

- `common.schema_migrations`: infrastructure metadata;
- `common.organizations`: tenant root;
- `common.users`: global identity metadata;
- `common.permission_catalog`: global permission-key catalogue.

Documents and immutable versions are Common-owned. Content identity and version metadata cannot change or be deleted. The sole operational exception is one `PENDING`-to-terminal malware-scan transition with a required scan timestamp. A current version must match both the document and tenant. Document releases are append-only evidence; release revocation is deferred rather than represented by overwriting a release. No polymorphic document-link table is created. Future Practice and Accounting link tables must be domain-owned and use genuine foreign keys to their business parent and the Common document.

Audit actor context has four explicit forms: system actor, global user, same-tenant membership, and cross-organization membership with a matching access grant. Composite membership keys prove that a membership belongs to the recorded user. Explicit null checks prevent partial actor/grant context from bypassing integrity through SQL three-valued logic.

Notification recipient state distinguishes unread, read, and dismissed timestamps. `UNREAD` has neither timestamp; `READ` requires `read_at`; `DISMISSED` requires `dismissed_at` and may retain an earlier `read_at`. Recorded transition timestamps cannot precede recipient creation.

Migrations are versioned SQL files executed explicitly by a direct-`pg` runner. The runner uses one session, a bounded advisory lock, deterministic ordering, transactional execution, and SHA-256 checksums recorded in `common.schema_migrations`. Before every migration query it establishes transaction-local `standard_conforming_strings = on` as defense in depth. API startup never runs migrations. Applied files are immutable; corrections are forward migrations. No destructive production rollback command is introduced.

Repository migration ownership is additionally checked by a small fail-closed SQL lexical scanner before it recognizes schema-qualified `CREATE TABLE`, `ALTER TABLE`, and `REFERENCES` constructs. It understands line and nested block comments, ordinary strings, explicit PostgreSQL `E'...'` escape strings, quoted identifiers, and dollar-quoted bodies. Ordinary strings containing backslashes are rejected because their meaning is session-dependent; migrations requiring escape semantics must use `E'...'`. Executable `SET`, `RESET`, or direct `set_config` attempts targeting `standard_conforming_strings` are prohibited when the direct call uses a supported ordinary, escape, or dollar-quoted literal. Dollar-quoted procedural bodies remain opaque. Unterminated or unsupported lexical forms are rejected rather than allowed to hide later DDL. It is governance enforcement, not PostgreSQL authorization or a complete SQL parser. Dynamic DDL or configuration changes hidden inside an executable function body are outside the scanner and prohibited by review; database-role separation remains the future runtime control.

## Security boundary and limitations

Day 4 provides relational tenant integrity: non-null tenant keys, composite candidate keys, composite foreign keys, checks, and cross-tenant negative tests. These constraints prevent invalid cross-tenant references. They do not prevent an incorrectly authorized query or update from selecting another tenant's otherwise valid row. Runtime authorization filters remain mandatory, and PostgreSQL RLS remains a later defense-in-depth control.

The current local Compose configuration uses the same PostgreSQL role for migration ownership and API connectivity. Append-only triggers reject ordinary `UPDATE` and `DELETE` statements against audit rows and releases, reject version deletion/content changes, and permit only the defined scan transition. Foreign keys do not cascade-delete audit history. A table owner, superuser, or role able to disable/replace triggers can bypass that mechanism. Production must separate migration-owner and runtime privileges; Day 4 does not introduce a production role-management system.

## Consequences

- Common masters cannot be duplicated in Practice or Accounting migrations.
- Practice and Accounting cannot reference one another's internal tables.
- Application tables remain outside `public`.
- Authentication credentials, MFA, sessions, devices, RLS, delivery workers, publishers, consumers, business APIs, UI, mobile behavior, and domain tables remain deferred.
- The existing `/api/v1/document-links` abstraction is unchanged; no API or UI behavior changes on Day 4.
