# Day 1 requirement-to-test traceability

| Requirement | Evidence/test |
|---|---|
| One shared foundation, two tracks | `module-ownership-matrix.md`; `boundaries.test.mjs` |
| No cross-domain or Common reverse imports | `boundaries.test.mjs` |
| Web/mobile do not access PostgreSQL | `boundaries.test.mjs` |
| Contracts contain no implementation logic | `boundaries.test.mjs` |
| `/api/v1` skeleton and shared conventions | `platform.openapi.json`; `openapi.test.mjs` |
| Client upload has no ledger effect | `accounting-invariants.md`; `invariants.test.mjs` |
| Client correction cannot modify financial data | `accounting-invariants.md`; `invariants.test.mjs` |
| Opening/fair-value rules remain Accounting-owned | `accounting-invariants.md`; `invariants.test.mjs` |

## Day 4 common database traceability

| Requirement | Evidence/test |
|---|---|
| Common, Practice and Accounting namespaces; no application tables in `public` | Common bootstrap migration; `common-schema.integration.test.mjs` |
| One organization/client identity and organization-owned branch/FY | `ADR-003-common-database-schema.md`; tenant/identity migration; integration fixtures |
| Tenant-root/global exceptions and non-null tenant keys are explicit | `common-database-schema.md`; exhaustive PostgreSQL catalogue assertion |
| Same-tenant and provider/client references are composite, indexed and concurrency-safe | DDL constraints; FK-index catalogue assertion; two-session race fixtures |
| Current document version belongs to the same tenant and document | composite current-version FK; wrong-document and cross-tenant tests |
| Immutable version content, terminal scan transition and append-only releases | document triggers/checks; positive and negative integration fixtures |
| No polymorphic document links or duplicate/cross-domain masters | fail-closed lexical migration ownership validator; formatted, commented, ordinary/escape/dollar-string, direct-setting and cross-domain policy fixtures |
| Audit actor context is user/membership/grant consistent and append-only | composite actor FK, explicit context check and Docker-backed positive/negative tests |
| Notification read/dismissal and tenant-scoped delivery/idempotency | timestamp checks and Docker-backed recipient/delivery/inbox fixtures |
| Migration bootstrap, checksum, ordering, concurrency, rollback, missing history, lock timeout and forward fix | direct-`pg` runner; migration integration tests |
| Relational integrity is not misrepresented as runtime row security | ADR-003 and Common schema architecture documentation |
| Existing architecture, OpenAPI and Day 3 stack remain unchanged | complete `pnpm verify` |

## Day 6 Common API contract traceability

| Requirement | Evidence/test |
|---|---|
| Versioned sign-in, sign-out, renewal, current-principal, membership and active-organization contracts | `platform.openapi.json`; `common-api.test.mjs`; `openapi.test.mjs` |
| Opaque cookie and CSRF posture without bearer/access/refresh tokens in JSON | `common-api-authentication-organization-contracts.md`; OpenAPI security scheme/headers; secret-field contract tests |
| Global user with multiple memberships and server-resolved active organization | shared TypeScript contracts/validators; positive and negative principal/selection tests |
| Fail-closed tenant context and cross-tenant non-disclosure | status/code contract; OpenAPI `404`; documentation invariant tests |
| RFC 9457-compatible errors for `400`, `401`, `403`, `404`, `409`, `422` and `429` | Status-discriminated `ProblemDetails`; deterministic status/code and URI-reference tests |
| Canonical authentication and organization security-audit event envelopes | `SecurityAuditEvent`; event-name, actor/subject and safe-metadata tests |
| Runtime authentication, sessions, middleware, RBAC and persistence remain deferred | Day 6 architecture boundary; no app or migration path in the Day 6 scope |
| Fresh worktrees do not require untracked empty future-domain migration directories | migration loader; isolated migration-discovery regression test |

## Revised WP-001 tenant and authentication foundation traceability

| Requirement | Evidence/test |
|---|---|
| Trusted tenant context revalidates session, user, organization and membership on every protected request | `tenant-context.ts`; PostgreSQL integration and hostile tenant tests |
| Request-supplied organization is only a candidate; tenant reads bind the trusted organization and use non-disclosing `404` | `requireTenantResource`; organization-selection and outsider tests |
| One immutable global local credential per `common.users` identity | WP-001 Common migration constraints/triggers; database negative tests |
| Argon2id, NFC, blocklist fail-closed policy and automatic rehash | `authentication.ts`; independent password-policy and database sign-in tests |
| Digest-only 256-bit sessions, 30-minute idle, eight-hour absolute, rotation and five-session maximum | Common migration/service; session lifecycle and concurrent-eviction tests |
| Session-independent signed CSRF bootstrap and exact-origin controls | `csrf.ts`; `GET /auth/csrf`; API and hostile origin/proxy tests |
| PostgreSQL-backed identifier/source throttling with no raw keys | throttle table/function/service; multi-instance integration tests |
| Pre-context Common authentication events reuse append-only `audit_events` without tenant or secret leakage | constrained forward migration; audit catalogue/database tests |
| Public route, runtime type, OpenAPI and documentation parity | `common-auth-routes.ts`; Common contract/OpenAPI/API tests |
| Day 9/10 administration and RBAC do not leak into the bounded WP-001 commit | WP-001 scope declaration; architecture boundary tests; separate WP-002 forward migration and scope |

## Revised WP-002 organization administration and RBAC traceability

| Requirement | Evidence/test |
|---|---|
| Exact 21-key production catalogue; no audit, permission-admin or future-domain keys | WP-002 forward migration; `COMMON_PERMISSION_CATALOGUE`; contract and PostgreSQL catalogue assertions |
| Exact protected owner/admin mappings, protected-role mutation rules and no inferred legacy authority | `PROTECTED_ROLE_PERMISSION_MAPPINGS`; bootstrap service; mapping, protected-assignment and legacy bootstrap tests |
| Organization/global-user/membership/staff/role lifecycles use optimistic versions and terminal archival/end rules | Common administration service and validators; lifecycle, stale-version and PostgreSQL integration tests |
| Internal creation, credential, provisioning, bootstrap and reactivation services have no HTTP/header/claim/environment exposure | exported internal TypeScript interfaces; exact route inventory and forbidden-exposure contract/development tests |
| Public administration route list and OpenAPI are exact; no public membership creation, reactivation or catalogue mutation | `common-administration-routes.ts`; `platform.openapi.json`; route parity/absence tests |
| Organization administrators cannot search global identity or manage credential/user lifecycle | request/response contracts and route inventory; identity-field/secret inspection tests |
| Reusable evaluator re-reads PostgreSQL, uses exact permission and existing client/branch grant relationships, and fails closed | `organization-rbac.ts`; authorization, scope isolation and concurrent authority-removal tests |
| Delegation ceiling prevents self-escalation after transaction locking | custom-role permission/assignment service; administrator/protected-role denial and PostgreSQL delegation race tests |
| Membership/staff reactivation cannot activate dormant protected authority outside the delegation ceiling | post-lock target-chain and protected-assignment revalidation; Owner/Admin positive/negative, rollback, session and separate-pool race tests |
| Every active organization retains a fully active protected owner and transfer is atomic | advisory-lock owner checks; concurrent owner suspension, last-owner global-user denial and ownership tests |
| Material authority changes revoke affected contextual sessions; global disable/archive revokes all user sessions | revocation service; frozen event pair plus administration-cause and lifecycle integration assertions |
| Inactive organization reactivation is internal and requires complete live owner chain; archived/incomplete candidates fail | internal reactivation service; complete, incomplete and archived PostgreSQL fixtures |
| Successful/denied administration uses a separate safe audit catalogue without identity or credential leakage | WP-002 audit constraint; contracts; audit privacy and transactional denial tests |
| Administrative references and known organization-local uniqueness conflicts have deterministic public semantics | literal validator/OpenAPI/HTTP tests; direct-service persistence checks; exact-constraint savepoint, audit and separate-pool duplicate tests |
| Offline frozen dependency preparation leaves lockfile and tracked state unchanged | scope evidence; `wp-002-organization-rbac.test.mjs`; recorded pre/post SHA-256 and Git status |
| Genuine PostgreSQL serialization covers ownership, delegation, live authorization and bootstrap | isolated `.test` database suite with simultaneous transactions and advisory-lock assertions |
