# Common API, Authentication and Organization Contracts

- Status: Day 6 authentication/context freeze implemented by revised WP-001; bounded administration/RBAC extension implemented by revised WP-002 (original Days 9–10)
- Owner: Common Core
- Public version: `/api/v1`
- Canonical artifacts: `openapi/v1/platform.openapi.json` and `packages/contracts/src/`

## Boundary and existing evidence

Day 4 established one global `common.users` identity, organization roots and multi-organization memberships. It explicitly excluded authentication credentials, MFA, sessions and devices. Day 5 assigned authentication/session and organization/membership contracts to Common Core. Day 6 froze transport schemas, validation rules and security invariants. Revised WP-001 implements the original Days 7–8 foundation: tenant-context revalidation, local credentials, opaque web sessions, authentication throttling, the frozen HTTP lifecycle and the additive CSRF bootstrap. Revised WP-002 adds the separately governed original Days 9–10 organization administration and shared RBAC extension without changing those frozen authentication/session contracts.

The WP-001 forward Common migration adds `common.user_credentials`, `common.sessions` and `common.authentication_throttles`, and extends the existing append-only `common.audit_events`. The WP-002 forward migration adds only the organization-local membership administrative reference, the exact 21-key Common permission catalogue and constrained administration-audit rules. Neither adds another identity, membership or audit owner, and neither seeds production organizations, users, memberships, staff, roles or assignments.

## Conventions

- The external API uses versioned REST JSON at `/api/v1`, UTF-8 names and messages, canonical UUID identifiers, UTC ISO 8601 timestamps and explicit local business dates.
- Decimal values remain strings wherever relevant. Binary floating point is not a public money contract.
- `X-Correlation-ID` may carry a caller correlation value, but the server validates or replaces it and resolves its own request ID.
- New Common errors use RFC 9457-compatible `application/problem+json` with deterministic `code`, `correlationId`, `requestId`, retryability and structured validation issues.
- JSON-facing runtime validation accepts only plain records with either the standard `Object.prototype` or a `null` prototype. It rejects custom or polluted prototype chains, symbols, accessors, hidden non-enumerable properties and undeclared keys without executing getters. Iterative public-field inspection rejects cycles, repeated object references, nesting beyond 16 object/array edges, more than 256 visited objects/arrays or more than 1,024 inspected properties/array entries. Repeated references are rejected even when acyclic because JSON has no reference identity and public contracts do not require aliasing.
- Public responses never contain a bearer token, access token, refresh token, password, credential, cookie value, recovery secret or internal storage key.

## Authentication lifecycle

| Capability | Method and path | Contract result |
|---|---|---|
| CSRF bootstrap | `GET /api/v1/auth/csrf` | Signed session-independent proof in `X-CSRF-Token`; no ordinary JSON body; `Cache-Control: no-store` |
| Sign in | `POST /api/v1/auth/sign-in` | Raw login identifier limited to 320 Unicode code points and not whitespace-only; leading/trailing whitespace is allowed within that raw limit, then trimmed, NFKC-normalized and lowercased with the deterministic `en-US` locale, with post-normalization expansion beyond 320 rejected; raw and normalized values reject Unicode control, format, line-separator, paragraph-separator and unpaired-surrogate characters; password input; generic invalid-credentials problem; successful principal response plus opaque HttpOnly cookie header |
| Sign out | `POST /api/v1/auth/sign-out` | Idempotent session revocation/clearing; the opaque cookie is optional for this operation, while CSRF proof remains mandatory and session presence/absence returns the same success result |
| Renew | `POST /api/v1/auth/session/renew` | Rotation or bounded renewal of the opaque server session; no token JSON |
| Current principal | `GET /api/v1/auth/session` | User summary, session metadata, eligible memberships and current active-organization context |
| Eligible organizations | `GET /api/v1/organizations` | Active organizations reached only through the current active user’s eligible memberships; no organization CRUD |
| Eligible memberships | `GET /api/v1/memberships` | Active memberships only when the user and organization are also active |
| Select organization | `PUT /api/v1/auth/active-organization` | Revalidated organization and membership; session context only; updated principal response |

The browser posture is one opaque server-managed `__Host-platform_session` cookie. It is HttpOnly, Secure in production, explicitly `SameSite=Lax`, host-only with no `Domain` attribute, scoped to `/`, bounded in lifetime, rotated on renewal and revoked on sign-out. State-changing browser operations require the `X-CSRF-Token` contract. Authentication/session responses are `Cache-Control: no-store`, and tokens never enter browser local or session storage through this API.

The CSRF proof is separate from the authentication session. `GET /api/v1/auth/csrf` returns a signed, non-authenticating proof in a response header after exact configured-origin and Fetch Metadata validation. The proof contains a version, issue time, expiry, 256 random bits and an HMAC signature; its default lifetime is 15 minutes and its hard maximum is 30 minutes. Validation checks the proof, exact configured `Origin` or strictly parsed `Referer`, and requires `Sec-Fetch-Site: same-origin`, including when the session cookie is absent. Wildcard credentialed origins are prohibited. The browser may retain the proof through session rotation, expiry or sign-out because it is not session-bound.

Sign-out processes and revokes only a valid presented session when one exists. Present, invalid, expired, revoked and absent session cookies return the same generic `204` result when the independent CSRF proof is valid. Clearing uses the same `__Host-platform_session` name, `Path=/`, host-only `Domain` behavior, HttpOnly, Secure-in-production and `SameSite=Lax` attributes, plus an empty value, `Max-Age=0` and an `Expires` date in the past. Cookie and CSRF values never enter public JSON responses, examples, logs or audit payloads.

Internal principal types are transport-neutral. A later Mobile adapter may establish the same principal and tenant semantics through a separately approved transport, but Day 6 defines no Mobile authentication, bearer-token or device-session implementation.

The login canonicalization rule is exactly `trim` → NFKC → `toLocaleLowerCase("en-US")`; it is deterministic locale lowercasing, not full Unicode case folding. The normalized identifier is globally unique in every credential state, immutable and never released by ordinary deletion. A credential belongs to exactly one global `common.users` row and never contains an organization identifier. Confusable detection and stronger internationalized identity policy remain a later reviewed change.

## Credentials and password policy

WP-001 uses asynchronous Argon2id with algorithm version 19, memory of at least 19,456 KiB, at least two passes, parallelism exactly one, a per-credential random 128-bit salt and a 256-bit tag. Stored rows carry the algorithm, version, salt, tag and parameters. Configuration below the approved minimum fails closed, no pepper is used, and a successful sign-in automatically rehashes a valid lower-target hash inside the same transaction as audit and session creation.

Passwords are NFC-normalized without trimming, case-folding or truncation. Establishment/change requires 15 Unicode code points after NFC and accepts at most the frozen 1,024-code-point transport limit. Unicode, spaces, paste and password managers are supported; there are no composition or periodic-change rules. Establishment/change requires an approved blocklist provider and fails closed when it is unavailable. These are internal services only: WP-001 exposes no public credential creation, change or recovery endpoint, and test credential provisioning is limited to isolated `.test` fixtures.

## Session and throttling policy

Each web session begins with a cryptographically random 256-bit opaque token; PostgreSQL stores only its SHA-256 digest. The server enforces a 30-minute idle expiry and an eight-hour absolute expiry from original authentication. Renewal never extends the absolute expiry. Authentication, renewal, active-organization selection and other material context changes rotate atomically and invalidate the replaced token. A user may have at most five active web sessions; creation of a sixth locks the user/session set, revokes the deterministic oldest session and writes `auth.session.revoked` / `SESSION_REVOKED`. Disablement, archival, password change and confirmed-compromise hooks revoke all sessions. Runtime checks session, user, organization and membership state on every protected request.

Sign-in throttling is PostgreSQL-backed and transaction-safe across API instances. Defaults are ten failed attempts per normalized-identifier pseudonym and 50 per source pseudonym in 15 minutes, followed by a 15-minute cooldown. Production configuration cannot silently disable a limit. Raw identifiers and source addresses are not stored in throttle rows. Existing and nonexistent identifiers use the same generic response, dummy-hash timing treatment and accounting path; success clears the identifier counter. `Retry-After` reports the database-backed cooldown. Forwarded source headers are used only when the direct peer is in the explicit trusted-proxy address set.

## Principal and active organization

A global user may hold memberships in multiple organizations. Authentication is necessary but never sufficient for tenant access. Every protected tenant operation resolves and revalidates all of the following on the server:

1. active, unexpired and unrevoked session whose `issuedAt` is no later than the explicit server reference time, whose `issuedAt` precedes `expiresAt`, whose expiry is later than that reference time, and whose optional `renewedAt` is between `issuedAt` and the reference time;
2. active global user;
3. selected active organization;
4. active membership connecting that user to that organization; and
5. exact active-role permission through the WP-002 Common evaluator, plus a valid existing relationship/access grant when a client or branch scope candidate applies.

The selected `organizationId` is only a request candidate. It never becomes trusted tenant context by itself. Selection changes only the server-side session context and cannot grant membership or elevate permissions. Session timestamps accept the documented canonical UTC precision of one through nine fractional digits and are compared at nanosecond precision without a wall-clock fallback. Session expiry, active user, organization and membership are revalidated on every protected request against a mandatory explicit server reference time. Disabled or archived users, inactive or archived organizations, invited/suspended/ended/deleted memberships, expired/revoked sessions and missing context fail closed.

WP-002 re-reads PostgreSQL authority for each protected administration request and takes trusted tenant context, one exact permission key, an explicit reference time, an optional client/branch scope candidate and the caller transaction when one exists. It uses additive union of active-role permissions, with deny by default and no wildcards, explicit denies, inheritance or direct-user permissions. Client/branch evaluation reuses existing Common relationships, grants and branch ownership; it does not create scope-assignment tables. Module entitlement and future-domain business authorization remain later work. Every tenant repository accepts trusted server context and includes its organization identifier in the database query; request headers, URL values, query parameters and bodies remain untrusted candidates.

## Error and non-disclosure semantics

| Status | Meaning | Representative deterministic codes |
|---:|---|---|
| `400` | Malformed request syntax or closed-object shape | `INVALID_REQUEST` |
| `401` | Unauthenticated, generic invalid credentials, expired or revoked session | `AUTHENTICATION_REQUIRED`, `INVALID_CREDENTIALS`, `SESSION_EXPIRED`, `SESSION_REVOKED` |
| `403` | Authenticated but user, organization, membership or active context is inactive/unavailable | `USER_INACTIVE`, `ORGANIZATION_INACTIVE`, `MEMBERSHIP_INACTIVE`, `ACTIVE_ORGANIZATION_REQUIRED` |
| `404` | Resource is outside the validated tenant context or otherwise not visible | `RESOURCE_NOT_FOUND` |
| `409` | Current state conflicts with the requested transition | `STATE_CONFLICT` |
| `422` | Semantic validation failed | `VALIDATION_FAILED` |
| `429` | Authentication rate limit applies | `RATE_LIMITED` |
| `500` | Generic internal failure without diagnostic leakage | `INTERNAL_ERROR` |

Cross-tenant lookup returns the same non-disclosing `404` contract as an absent resource. Authentication failure detail is generic and cannot reveal whether an account exists. Runtime applies the same dummy-hash and throttle-accounting path to known and unknown identifiers and never logs credential material.

## Security-audit event contract

Common Core owns the immutable audit envelope and these authentication/organization event names:

- `auth.sign_in.succeeded`
- `auth.sign_in.failed`
- `auth.sign_out.succeeded`
- `auth.session.renewed`
- `auth.session.expired`
- `auth.session.revoked`
- `organization.context.selected`
- `organization.context.selection_denied`
- `organization.membership.access_denied`

Every frozen event distinguishes actor from subject and records outcome, a canonical event-specific reason code, UTC timestamp, correlation ID, request ID, source/channel and an empty closed metadata object. Organization context is recorded when known. Pre-context authentication events remain constrained `organization_id IS NULL` exceptions and cannot carry membership/grant context. WP-002 keeps its administration-event catalogue separate from the frozen `SecurityAuditEvent` union and permits null organization only for explicitly constrained global-user success/denial events. Tenant administration events require trusted organization context. Login identifiers, email/usernames, names, passwords, hashes, salts, credential states, session tokens, cookies, CSRF proofs, raw recovery values and raw sources never enter audit data. State transitions and their audit rows share one transaction, and expiry/revocation events are emitted only for a successful state change.

The event/reason pairs are frozen as follows: sign-in success uses `AUTHENTICATED`; failed sign-in uses `INVALID_CREDENTIALS` or `RATE_LIMITED`; idempotent sign-out uses `SESSION_REVOKED` or `SESSION_ABSENT`; renewal, expiry and revocation use `SESSION_RENEWED`, `SESSION_EXPIRED` and `SESSION_REVOKED`; organization selection uses `CONTEXT_SELECTED`; selection or membership denial uses only the documented inactive, missing-context or non-disclosing resource reason codes.

## WP-002 administration and RBAC extension

Public organization administration is limited to the OpenAPI-declared organization, membership, staff, custom/protected-role assignment, ownership-transfer and active Common permission-catalogue routes under `/api/v1/organizations/{organizationId}`, plus `GET /api/v1/permissions`. There is no public membership creation, global-user or credential lifecycle, organization creation/bootstrap/reactivation/claim, invitation flow or permission-catalogue mutation. Ordinary routes require an active WP-001 organization context and exact WP-002 permission; invisible, absent, unauthorized, cross-tenant and invalid-scope resources share `RESOURCE_NOT_FOUND`.

Trusted platform operations are internal TypeScript service methods only. They create global users, establish credentials, manage the global-user lifecycle, create organizations, reactivate inactive organizations, directly provision active memberships, establish a first owner and explicitly bootstrap existing organizations. Organization creation and bootstrap atomically create/validate the active owner membership and staff profile, protected roles, exact permission mappings, owner assignment and audit evidence. No HTTP header, public claim, caller-supplied role or environment switch activates these operations.

The production catalogue contains only the 21 approved `common.organization`, `common.membership`, `common.staff`, `common.role` and `common.permission` keys. `organization_owner` has all 21; `organization_admin` has exactly 20 and excludes `common.organization.admin`. Protected built-ins cannot be renamed, archived or weakened through ordinary APIs. Only an active owner may assign/remove either protected role or atomically transfer ownership. Advisory transaction locks and live owner validation prevent the last fully active owner from being lost through membership, staff, role or global-user changes. Any membership or staff transition to `ACTIVE` re-reads the complete target chain, protected assignments and actor delegation ceiling after the organization lock; an administrator cannot activate dormant Owner or protected Administrator authority. Authority-changing mutations revoke affected contextual sessions; global disable/archive revokes all user sessions while preserving the frozen `auth.session.revoked` / `SESSION_REVOKED` pair.

`administrativeReference` is optional and nullable. A non-null value must contain 1–128 characters with no leading or trailing whitespace; public and internal service validation reject rather than trim or rewrite it. Duplicate organization-local staff codes and custom-role keys map only the recognized PostgreSQL `staff_profiles_code_key` and `roles_business_key` conflicts to the generic `409` / `STATE_CONFLICT` contract. No constraint name, SQL text, conflicting value or database detail enters the response or safe denial audit, and unrelated database failures remain generic internal failures.

## Remaining deferrals and review gate

WP-002 does not implement invitations, recovery, public credential/global-user lifecycle, MFA, OAuth, Mobile authentication, devices, module entitlements, RLS, UI, client/branch/financial-year CRUD, future-domain permissions, maker-checker state, explicit denies, role inheritance, direct-user permissions or scope-assignment tables. Runtime configuration still requires externally supplied CSRF and throttling HMAC keys; the repository contains only explicit non-production dummy values for isolated local/test use. No API consumer may bypass the Common owner or directly access Common tables. Independent review, commitment and later-package implementation remain separately authorized actions.
