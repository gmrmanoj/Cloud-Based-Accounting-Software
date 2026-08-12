# ADR-004: Modular commercial product strategy

- Status: Accepted for prospective work from Day 5
- Decision date: 2026-08-11
- Scope: Architecture and governance documentation only
- Supersedes: The 316-task plan prospectively from Day 5; it does not rewrite Days 1–4
- Related: [Master Architecture and Scope](./master-architecture-scope.md), [328-task roadmap](./roadmap-328-task-units.md), [ADR-001](./ADR-001-modular-monolith.md), [ADR-003](./ADR-003-common-database-schema.md)

## Context

Days 1–4 established one integrated monorepo, Common boundaries, repository governance, a reproducible local stack and the Common database foundation. The earlier roadmap described two principal business tracks. The approved commercial strategy now needs explicit logical domains for financial reporting, projection and company-document OCR while retaining one platform and the completed foundation.

This decision is prospective. The existing commits, historical Day 1–4 records, Common/Practice/Accounting boundaries, API conventions and database work remain completed and unchanged.

## Decision

The product is one cloud-native commercial platform with one controlled codebase and one release lineage. It has seven logical domains:

1. Mandatory Common Core.
2. Accounting.
3. Financial Statement Preparation & Reporting.
4. Financial Projection & Scenario Modelling.
5. Practice & Task Management.
6. OCR Company Document Preparation.
7. Android/Mobile Data Capture.

Every supported client bundle includes Common Core. A module is enabled through controlled configuration and a deployment profile, not by copying repositories, deleting source directories or creating a separate release lineage.

## Common Core ownership

Common Core is the sole shared foundation for authentication, sessions, organizations, users and staff, memberships, shared roles and permission infrastructure, the client/legal-party master, branches, shared financial-year references, file and storage identity, notifications, activity and audit infrastructure, global search, shared API contracts, and backup and recovery foundations.

Shared ownership does not transfer domain meaning. In particular:

- Common owns client/legal-party identity; Accounting owns accounting-company configuration.
- Common owns the shared financial-year reference; Accounting owns accounting periods and close controls.
- Common owns file/storage identity; each domain owns the meaning and workflow of its documents.
- Common owns the immutable audit envelope and infrastructure; each domain owns its event catalogue and meaningful payload.

## Domain responsibilities and prohibitions

- Accounting owns actual books, configuration, chart of accounts, openings, vouchers, transactions, general ledger, inventory accounting, Trial Balance, period controls and book-close status. Only Accounting may create ledger effects.
- Financial Reporting owns reporting snapshots, Working Trial Balance, reporting/reclassification adjustments, Adjusted Trial Balance, mappings, lead schedules, notes, primary statements, validations and finalized reporting snapshots. It must not become a second ledger or silent opening-balance store.
- Projection owns base-year snapshot references, assumptions, drivers, scenarios, deterministic calculations, results, ratios and sensitivities. It cannot modify actual Accounting data or finalized Reporting data.
- Practice owns engagements, assignments, tasks, staff workflow and practice operations. It references Common masters rather than duplicating them.
- Company Documents/OCR owns template versions, OCR jobs, candidate fields, verification workflow and generated document versions. OCR output remains candidate data until an authorized human verifies it.
- Mobile is an API client and local capture/synchronization surface. It is not an authoritative backend and never accesses PostgreSQL directly.

## Dependency direction

Business domains may consume Common public contracts; Common never depends on a business domain. Cross-domain work uses versioned APIs, authorized commands, events, approved imports or immutable snapshots. Direct cross-domain table access is prohibited. Practice and Accounting do not import one another.

Reporting consumes an Accounting-owned Trial Balance/snapshot. Reporting Only may consume an approved imported-TB snapshot without creating a ledger. Projection consumes approved actual or reporting snapshots and cannot issue actual-changing commands. Web and API applications are shared composition layers, not business-domain owners. Mobile consumes APIs only.

## Selective deployment

The supported bundles are Accounting Only, Practice Only, Reporting Only, Accounting + Reporting, Company Documents/OCR and Full Suite. All include Common Core.

Module entitlement and user permission are independent deny-by-default controls; both must pass. Disabled modules are absent from navigation and blocked server-side, including routes, jobs, exports and integrations. Disabling a module does not delete its data. Re-enabling uses the same release lineage and controlled existing data. These are principles only; entitlement and deployment-profile implementation is scheduled for Days 287–298.

## No-client-fork decision

Allowed variation is limited to controlled configuration, approved feature flags, templates, branding, deployment profiles and versioned bounded extensions. Copied client repositories, permanent client branches, client-specific core variants, duplicate Common services, independent bundle applications, source deletion and independent release lineages are prohibited.

## Development order

Development remains sequential:

Common Core → Accounting → Financial Reporting → Projection → Practice → Company Documents/OCR → Mobile → Integration → Selective Deployment → Stabilization.

Architecture and samples may be prepared earlier, but dependent business logic waits until its prerequisite module is stable. Developing all business modules simultaneously is rejected.

## Consequences

Benefits include canonical shared masters, explicit ownership, one upgrade path, configurable commercial bundles and auditable integrations. Trade-offs include stronger contract discipline, composition-layer complexity, entitlement governance, compatibility testing across bundles and the need to retain inactive-module data safely.

The 328-task roadmap in [roadmap-328-task-units.md](./roadmap-328-task-units.md) supersedes the 316-task plan only for prospective execution from Day 5. Days 287–298 implement selective deployment and product packaging; this ADR does not implement them.

## Rejected alternatives

- Independent applications for each commercial bundle.
- Duplicate Common Cores or shared masters.
- Client-specific forks or permanent client branches.
- Physical source deletion for packaging.
- Direct cross-domain table access.
- Reporting as another ledger.
- Simultaneous implementation of all business modules.

## Security, audit and compatibility

Tenant isolation, authoritative Common membership, shared RBAC plus domain permissions, and server-side module enforcement remain mandatory. OCR verification, Reporting adjustments/finalization and module activation require controlled authorization and audit events. Projection cannot alter actuals.

Day 5 creates no runtime entitlement, API, database migration, package, UI or business behavior. RLS, runtime authorization details and production role separation remain governed by their existing schedules and ADRs.
