# Common API, Authentication and Organization Contracts

- Status: Day 6 contract freeze; runtime implementation deferred
- Owner: Common Core
- Public version: `/api/v1`
- Canonical artifacts: `openapi/v1/platform.openapi.json` and `packages/contracts/src/`

## Boundary and existing evidence

Day 4 established one global `common.users` identity, organization roots and multi-organization memberships. It explicitly excluded authentication credentials, MFA, sessions and devices. Day 5 assigned authentication/session and organization/membership contracts to Common Core and scheduled them for Days 6–13. Day 6 freezes transport schemas, validation rules and security invariants only. It adds no handler, credential store, password hashing, session persistence, authorization middleware, organization CRUD, UI, migration or permission matrix.

The existing Common schema can identify an active user and active membership, but it has no durable session or credential model. Any runtime persistence needed later requires a separately reviewed forward migration. This gap is not filled or hidden by the contract layer.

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
| Sign in | `POST /api/v1/auth/sign-in` | Raw login identifier limited to 320 Unicode code points and not whitespace-only; leading/trailing whitespace is allowed within that raw limit, then trimmed, NFKC-normalized and lowercased with the deterministic `en-US` locale, with post-normalization expansion beyond 320 rejected; raw and normalized values reject Unicode control, format, line-separator, paragraph-separator and unpaired-surrogate characters; password input; generic invalid-credentials problem; successful principal response plus opaque HttpOnly cookie header at runtime |
| Sign out | `POST /api/v1/auth/sign-out` | Idempotent session revocation/clearing; the opaque cookie is optional for this operation, while CSRF proof remains mandatory and session presence/absence returns the same success result |
| Renew | `POST /api/v1/auth/session/renew` | Rotation or bounded renewal of the opaque server session; no token JSON |
| Current principal | `GET /api/v1/auth/session` | User summary, session metadata, eligible memberships and current active-organization context |
| Eligible organizations | `GET /api/v1/organizations` | Active organizations reached only through the current active user’s eligible memberships; no organization CRUD |
| Eligible memberships | `GET /api/v1/memberships` | Active memberships only when the user and organization are also active |
| Select organization | `PUT /api/v1/auth/active-organization` | Revalidated organization and membership; session context only; updated principal response |

The browser posture is one opaque server-managed `__Host-platform_session` cookie. It is HttpOnly, Secure in production, explicitly `SameSite=Lax`, host-only with no `Domain` attribute, scoped to `/`, bounded in lifetime, rotated on renewal and revoked on sign-out. State-changing browser operations require the `X-CSRF-Token` contract.

The CSRF proof is separate from the authentication session. A later runtime supplies a signed, bounded, non-authenticating proof during the same-origin application bootstrap; the browser retains it independently of the session cookie and sends it in `X-CSRF-Token`. Runtime validation will verify the proof, its expiry and same-origin request evidence even when the session cookie is absent. The same-origin policy prevents a cross-site caller from reading the bootstrap proof, and a later runtime must additionally reject cross-site request evidence. This lets a repeated sign-out remain possible after session clearing without weakening CSRF protection.

Sign-out processes and revokes a valid presented session when one exists. Present, invalid, expired, revoked and absent session cookies return the same generic `204` result when the independent CSRF proof is valid. Clearing uses the same `__Host-platform_session` name, `Path=/`, host-only `Domain` behavior, HttpOnly, Secure-in-production and `SameSite=Lax` attributes, plus an empty value, `Max-Age=0` and an `Expires` date in the past. Cookie and CSRF values never enter public JSON responses, examples, logs or audit payloads. Issuance, origin validation and cookie emission remain deferred runtime work.

Internal principal types are transport-neutral. A later Mobile adapter may establish the same principal and tenant semantics through a separately approved transport, but Day 6 defines no Mobile authentication, bearer-token or device-session implementation.

The Day 6 login canonicalization rule is exactly `trim` → NFKC → `toLocaleLowerCase("en-US")`; it is deterministic locale lowercasing, not full Unicode case folding. Confusable detection, internationalized identity policy and any stronger canonicalization remain deferred to the credential and identity implementation review.

## Principal and active organization

A global user may hold memberships in multiple organizations. Authentication is necessary but never sufficient for tenant access. Every protected tenant operation resolves and revalidates all of the following on the server:

1. active, unexpired and unrevoked session whose `issuedAt` is no later than the explicit server reference time, whose `issuedAt` precedes `expiresAt`, whose expiry is later than that reference time, and whose optional `renewedAt` is between `issuedAt` and the reference time;
2. active global user;
3. selected active organization;
4. active membership connecting that user to that organization; and
5. later domain authorization, when the later permission matrix exists.

The selected `organizationId` is only a request candidate. It never becomes trusted tenant context by itself. Selection changes only the server-side session context and cannot grant membership or elevate permissions. Session timestamps accept the documented canonical UTC precision of one through nine fractional digits and are compared at nanosecond precision without a wall-clock fallback. Session expiry, active user, organization and membership are revalidated on every protected request against a mandatory explicit server reference time. Disabled or archived users, inactive or archived organizations, invited/suspended/ended/deleted memberships, expired/revoked sessions and missing context fail closed.

Day 6 recognizes user, session and membership state only. Module entitlement and the module/action/client/branch permission matrix remain later work. An authenticated principal without a valid active organization cannot perform a tenant operation.

## Error and non-disclosure semantics

| Status | Meaning | Representative deterministic codes |
|---:|---|---|
| `400` | Malformed request syntax or closed-object shape | `INVALID_REQUEST` |
| `401` | Unauthenticated, generic invalid credentials, expired or revoked session | `AUTHENTICATION_REQUIRED`, `INVALID_CREDENTIALS`, `SESSION_EXPIRED`, `SESSION_REVOKED` |
| `403` | Authenticated but user, organization, membership or active context is inactive/unavailable | `USER_INACTIVE`, `ORGANIZATION_INACTIVE`, `MEMBERSHIP_INACTIVE`, `ACTIVE_ORGANIZATION_REQUIRED` |
| `404` | Resource is outside the validated tenant context or otherwise not visible | `RESOURCE_NOT_FOUND` |
| `409` | Current state conflicts with the requested transition | `STATE_CONFLICT` |
| `422` | Semantic validation failed | `VALIDATION_FAILED` |
| `429` | Authentication or selection rate limit applies | `RATE_LIMITED` |

Cross-tenant lookup returns the same non-disclosing `404` contract as an absent resource. Authentication failure detail is generic and cannot reveal whether an account exists. A later runtime must apply the same rule to response timing, logging and rate limiting.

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

Every event distinguishes actor from subject and records outcome, a canonical event-specific reason code, UTC timestamp, correlation ID, request ID, source/channel and a closed metadata object. Organization context is recorded when known. Day 6 approves no public metadata keys; adding one requires a reviewed contract revision. Failed sign-in permits a null actor because identity may be unknown; its subject remains non-identifying unless safely resolved. A submitted login identifier, email, username, password, cookie value, credential, raw recovery value or other secret is never audit metadata. Organization switching records success or denial but never changes grants.

The event/reason pairs are frozen as follows: sign-in success uses `AUTHENTICATED`; failed sign-in uses `INVALID_CREDENTIALS` or `RATE_LIMITED`; idempotent sign-out uses `SESSION_REVOKED` or `SESSION_ABSENT`; renewal, expiry and revocation use `SESSION_RENEWED`, `SESSION_EXPIRED` and `SESSION_REVOKED`; organization selection uses `CONTEXT_SELECTED`; selection or membership denial uses only the documented inactive, missing-context or non-disclosing resource reason codes.

## Runtime deferrals and review gate

This contract is repository governance and client compatibility, not proof of runtime authorization. Password policy/hashing, credential storage, session persistence, cookie emission, CSRF enforcement, authentication handlers, tenant middleware, rate limiting, account recovery, MFA, OAuth, Mobile authentication, organization CRUD and the full permission matrix require later bounded implementation and independent review. No API consumer may bypass the Common owner or directly access Common tables.
