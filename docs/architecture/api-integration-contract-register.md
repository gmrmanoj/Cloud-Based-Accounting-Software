# API and Integration Contract Register

- Owner: Shared contract governance with the named domain owner
- Status: Architecture register; revised WP-001 implements the Day 6 Common authentication and organization-context contracts
- Version rule: Cross-domain contracts are versioned and cannot bypass the canonical owner

| Contract | Accountable owner | Consumers | Direction | Class | Integration method | Tenant context | Authorization responsibility | Version status | Current implementation status | Planned task range |
|---|---|---|---|---|---|---|---|---|---|---|
| API liveness/readiness | Common Core | Operations | Operations → Common Core API | Query | Versioned REST API | No business data | Common Core operational policy | `v1` — active | Implemented — Day 3 | Existing Day 3 |
| Common authentication/session | Common Core | Web and enabled domains; future Mobile adapter | Clients/domains → Common Core | Command/query | Versioned REST API | Derived from revalidated opaque server session | Common Core | `v1` — implemented by WP-001 | Local credential, session, CSRF, throttling and frozen browser routes implemented; MFA/recovery/Mobile deferred | WP-001 (original Days 7–8) |
| Organization/membership context | Common Core | All clients and enabled domains | Clients/domains → Common Core | Command/query | Versioned REST API | Server-resolved active membership | Common Core | `v1` — implemented by WP-001 | Eligible-list, explicit selection, token rotation and protected-request revalidation implemented; administration/RBAC deferred | WP-001; authorization extension later |
| Module entitlement evaluation | Common Core | Shared composition and enabled domains | Consumers → Common Core | Query | Configuration/API | Organization/deployment | Common Core | Unversioned — prospective contract | Planned — not implemented | Days 287–298 |
| Accounting posting command | Accounting | Authorized Web and Mobile clients | Authorized clients → Accounting | Command | Versioned REST API | Organization/book/FY | Accounting with shared RBAC | Unversioned — prospective contract | Planned — not implemented | Days 14–91 |
| Accounting Trial Balance snapshot | Accounting | Financial Reporting and Financial Projection | Accounting → Reporting/Projection | Immutable snapshot/query | API/immutable snapshot | Organization/book/FY/version | Accounting | Unversioned — prospective contract | Planned — not implemented | Days 14–91 |
| Imported-TB acceptance | Financial Reporting | Authorized Reporting importer | Importer → Financial Reporting | Command/import | Approved import | Organization/FY/version | Financial Reporting controlled approval | Unversioned — prospective contract | Planned — not implemented | Days 92–121 |
| Reporting snapshot query | Financial Reporting | Financial Projection and authorized UI | Financial Reporting → Projection/UI | Query/immutable snapshot | API/immutable snapshot | Organization/FY/version | Financial Reporting | Unversioned — prospective contract | Planned — not implemented | Days 92–121 |
| Reporting adjustment/finalization | Financial Reporting | Authorized Reporting UI | Authorized UI → Financial Reporting | Command/event | Versioned API/event | Organization/snapshot | Financial Reporting controlled permissions | Unversioned — prospective contract | Planned — not implemented | Days 92–121 |
| Projection scenario command | Financial Projection | Authorized Projection UI | Authorized UI → Financial Projection | Command | Versioned REST API | Organization/base snapshot | Financial Projection | Unversioned — prospective contract | Planned — not implemented | Days 122–139 |
| Projection result query | Financial Projection | Authorized UI and exports | Financial Projection → UI/export | Query/snapshot | API/immutable result snapshot | Organization/scenario/version | Financial Projection | Unversioned — prospective contract | Planned — not implemented | Days 122–139 |
| Practice task/engagement | Practice | Web and Mobile clients | UI/Mobile → Practice | Command/query/event | Versioned API/event | Organization with Common master references | Practice with shared RBAC | Unversioned — prospective contract | Planned — not implemented | Days 140–191 |
| OCR extraction request | Company Documents/OCR | Authorized OCR UI | UI → Company Documents/OCR | Command/event | Versioned API/event | Organization/document/template | Company Documents/OCR | Unversioned — prospective contract | Planned — not implemented | Days 192–206 |
| OCR candidate verification | Company Documents/OCR | Authorized human verifier and Common handoff | Verifier → Company Documents/OCR | Command/event | Verification command/event | Organization/job/candidate | Company Documents/OCR with explicit verifier authorization | Unversioned — prospective contract | Planned — not implemented | Days 192–206 |
| Common capture synchronization | Common Core | Mobile and the receiving enabled domain | Mobile ↔ Common Core; Common Core → receiving domain | Command/query/event | Versioned API/synchronization envelope | Server-validated membership/device context | Common Core for transport; receiving domain for its business command | Unversioned — prospective contract | Planned — not implemented | Days 207–258 |
| Common document metadata access | Common Core | All document-producing domains | Domains ↔ Common Core | Command/query | Versioned Common API/reference ID | Same organization and authorized document context | Common Core document access policy | Unversioned — prospective contract | Planned — not implemented | Applicable domain phase after parent records exist |

## Contract rules

- Cross-domain writes are authorized commands. Cross-domain reads use APIs, approved snapshots, imports or read models.
- Tenant identity cannot be accepted solely from an untrusted request payload; Common authentication and membership establish context.
- Reporting’s interaction with Accounting is read-only from Reporting’s perspective. Reporting Only consumes an approved imported-TB snapshot and never creates a ledger.
- Projection cannot issue commands that change actual or finalized reporting data.
- Mobile and web are API clients and never access database tables directly.
- Common does not depend on domain contracts. Direct Practice↔Accounting and other cross-domain database dependencies are prohibited.
- Common Core owns shared client/legal-party identity, financial-year references, file/storage identity and metadata, and the immutable audit envelope. Accounting separately owns Accounting company configuration, accounting periods and book-close controls. Each domain separately owns the meaning and workflow of its documents and its meaningful event catalogue; those contracts are registered under that single domain owner when their parent records exist.
- Each row names one accountable owner. Consumers, composition packages and authorization collaborators do not become co-owners.
- Common authentication, principal, membership and active-organization contracts were frozen on Day 6 and implemented by revised WP-001. Domain contracts and the later permission matrix remain scheduled work.

WP-001 composes Common-owned HTTP handlers and PostgreSQL services for the frozen browser lifecycle. It does not move ownership into the API composition layer or create domain authorization.
