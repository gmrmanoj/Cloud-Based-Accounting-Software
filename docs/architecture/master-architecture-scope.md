# Master Architecture and Scope

- Status: Canonical prospective product scope from Day 5
- Historical baseline: Days 1–4 remain completed and unchanged
- Decision: [ADR-004](./ADR-004-modular-commercial-product-strategy.md)

## One product and seven logical domains

The platform is one integrated commercial product in one monorepo, one controlled codebase and one release lineage. Its seven logical domains are Common Core, Accounting, Financial Statement Preparation & Reporting, Financial Projection & Scenario Modelling, Practice & Task Management, OCR Company Document Preparation, and Android/Mobile Data Capture.

Exactly one Common Core exists. It owns authentication, sessions, organizations, users/staff, memberships, shared RBAC infrastructure, the client/legal-party master, branches, shared financial-year references, document metadata/storage identity, notifications, activity/audit infrastructure, global search, shared API contracts, and backup/recovery foundations.

## Ownership matrix

| Domain | Canonical responsibilities | Must not own or do |
|---|---|---|
| Common Core | Shared identity, tenants, masters, contracts and infrastructure | Domain books, workflows, reporting logic or OCR meaning |
| Accounting | Actual books, Accounting configuration, COA, openings, vouchers, ledger, inventory, TB, period and close controls | Practice workflow, reporting-only adjustments or duplicate Common masters |
| Financial Reporting | Reporting snapshots, WTB, reporting/reclassification adjustments, ATB, mappings, lead schedules, notes, statements, validations and final snapshots | A ledger, silent opening balances or Accounting commands |
| Projection | Base snapshots, assumptions, drivers, scenarios, deterministic calculations, results, ratios and sensitivities | Mutation of actuals or finalized reporting data |
| Practice | Engagements, assignments, tasks, staff workflow and practice operations | Duplicate users, clients, branches or financial years |
| Company Documents/OCR | Templates, OCR jobs, candidate fields, human verification and generated document versions | Treat unverified extraction as authoritative Common data |
| Mobile | Local capture and synchronization through APIs | Authoritative backend ownership or direct database access |

Only Accounting owns voucher posting and ledger effects. Client Portal users cannot create, alter, approve or post accounting entries.

## Shared concepts versus domain concepts

| Shared Common concept | Domain extension |
|---|---|
| Client/legal-party organization | Accounting-company configuration and books |
| Shared financial-year reference | Accounting periods, locks and book close |
| File/object identity and immutable versions | Typed domain meaning, links and workflow |
| Audit envelope and infrastructure | Domain event catalogue and payload semantics |
| Shared role/permission infrastructure | Domain permissions extending shared RBAC |

Consumers never become co-owners. Shared masters have one canonical owner; domains store only their own extensions and references.

## Acyclic dependency model

```text
Common Core
  ├─> Accounting ──snapshots/queries──> Financial Reporting ──snapshots──> Projection
  ├─> Practice
  ├─> Company Documents/OCR
  └─> Mobile (API client of Common and enabled domains)

Shared composition: apps/api and apps/web compose contracts; they do not own domain data.
```

- Business domains depend on Common public contracts.
- Common never depends on Practice, Accounting, Reporting, Projection, OCR or Mobile.
- Cross-domain writes use authorized commands; reads use APIs, approved read models/imports or immutable snapshots.
- Direct cross-domain database access and direct Practice↔Accounting dependencies are prohibited.
- Reporting consumes an Accounting-owned TB/snapshot. Reporting Only uses an approved imported-TB snapshot.
- Projection is downstream and read-only with respect to actuals and finalized reports.
- Mobile and web never connect directly to PostgreSQL.

## Development sequence

Common Core → Accounting → Financial Reporting → Projection → Practice → Company Documents/OCR → Mobile → Integration → Selective Deployment → Stabilization.

Earlier architecture, sample and template preparation is permitted. Business logic may not precede stable dependencies.

## Supported commercial bundles

| Bundle | Required modules | Boundary condition |
|---|---|---|
| Accounting Only | Common Core + Accounting | Operates without Reporting; Accounting owns TB and close |
| Practice Only | Common Core + Practice | Does not require Accounting |
| Reporting Only | Common Core + Reporting + approved TB import | No ledger; imported snapshot is versioned and approved |
| Accounting + Reporting | Common Core + Accounting + Reporting | Reporting consumes Accounting-owned snapshots |
| Company Documents/OCR | Common Core + Company Documents/OCR | Candidate data needs authorized human verification |
| Full Suite | All seven domains | Same codebase, contracts and release lineage |

Unsupported combinations are rejected unless architecture governance adds a versioned profile. A bundle without Common Core is never supported.

## Selective-deployment principles

Configuration and deployment profiles determine enabled modules. Entitlement answers whether an organization/deployment may use a module; RBAC answers what a user may do inside it. Both must pass. Menu filtering is not security: disabled routes, jobs, exports and integrations are denied server-side.

Disabling preserves data and audit history. Re-enabling uses the same lineage and controlled data. Source directories are never deleted. Entitlement/deployment implementation is deferred to Days 287–298.

## Repository ownership map

These are logical owners; future paths are documentation reservations, not directories created on Day 5.

| Repository path | Logical owner/status |
|---|---|
| `packages/common` | Common Core; existing |
| `packages/contracts` | Shared contracts; existing |
| `packages/config` | Shared configuration; existing |
| `packages/accounting` | Accounting; existing placeholder/package boundary |
| `packages/practice` | Practice; existing placeholder/package boundary |
| `packages/reporting` | Financial Reporting; future, not created |
| `packages/projection` | Projection; future, not created |
| `packages/company-documents` | Company Documents/OCR; future, not created |
| `apps/mobile` | Mobile API client; existing placeholder |
| `apps/web` | Shared web composition; existing placeholder |
| `apps/api` | Shared API composition; existing |
| `database/migrations/common` | Common migrations; existing |
| `database/migrations/accounting` | Accounting migration ownership boundary; currently no integrated business migrations |
| Future domain migration paths | Corresponding domain only; not created by Day 5 |
| `docs` | Architecture and project governance under named document owners |

Existing names are preserved. No package or migration path is renamed.

## UI, permission and workflow principles

One login and shared shell provide organization, branch and financial-year context, module-filtered navigation, module dashboards and consistent documents, notifications, activity and audit access. Server authorization is independent of visibility. There is no per-module login or duplicate client master.

Common identity and organization membership are authoritative. Tenant membership is validated rather than trusted from payload identifiers. Domain permissions extend shared RBAC. Deny by default applies to entitlement and permission. Production secrets and client data never belong in documentation or source control.

## Audit principles

Common owns the immutable event envelope. Domains define event meanings. Later events include tenant, actor, action, subject, timestamp and correlation information. Activation/configuration, reporting snapshot/adjustment/approval/finalization, projection assumption/scenario changes, and OCR extraction/correction/verification/finalization are auditable.

## Edge-case decisions

- Reporting Only replaces or reapproves an imported TB as a new controlled snapshot; it never mutates a ledger it does not own.
- Enabling a module creates entitlement/configuration through later governed work. Disabling preserves data and blocks execution; re-enabling restores controlled access.
- Unique client requests use configuration, approved flags, templates, branding, deployment profiles or versioned bounded extensions—not forks.
- OCR conflicts with Common masters remain candidates for human resolution; OCR cannot overwrite canonical data automatically.
- Cross-domain convenience never justifies direct table access.
- Future package names document ownership without creating empty packages.
- English and Nepali templates use Unicode. Kokila is presentation-only, never a legacy data encoding.
- Baseline mismatch, unrelated worktree changes or an unrestorable checkpoint block the next task. Empty PostgreSQL/MinIO state is recorded honestly rather than populated artificially.
- Continuation from another device or account uses the portable checkpoint and `HANDOFF.md`, not conversation history.

## Compatibility and exclusions

Day 5 needs no data migration and permits no database migration. It does not rename packages, alter APIs, implement entitlements, UI, Accounting, Reporting, Projection, Practice, OCR or Mobile logic, or change Days 1–4. Existing ADRs are supplemented, not silently rewritten. The 328-unit roadmap is prospective from Day 5.

Related registers: [Data Dictionary and Ownership](./data-dictionary-ownership-register.md), [API and Integration Contracts](./api-integration-contract-register.md), [Governance Registers](./governance-registers.md), [Development Continuity](./development-continuity-handoff-policy.md).
