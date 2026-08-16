import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  CSRF_HEADER_NAME,
  CSRF_PROOF_CONTRACT,
  MEMBERSHIP_STATUSES,
  PROBLEM_CODES_BY_STATUS,
  SECURITY_AUDIT_EVENT_NAMES,
  SECURITY_AUDIT_RULES,
  SESSION_COOKIE_CONTRACT,
  containsProhibitedPublicField,
  isIsoUtcTimestamp,
  isMembershipStatus,
  isOrganizationStatus,
  isSessionStatus,
  isUriReference,
  isUserStatus,
  isUuid,
  validateAuthenticatedPrincipal,
  validateOrganizationSelection,
  validateProblemDetails,
  validateSecurityAuditEvent,
  validateSignInRequest
} from "../../packages/contracts/src/index.ts";

const ids = {
  user: "018f47a2-9b31-7cc0-8c13-000000000001",
  organization: "018f47a2-9b31-7cc0-8c13-000000000002",
  membership: "018f47a2-9b31-7cc0-8c13-000000000003",
  session: "018f47a2-9b31-7cc0-8c13-000000000004"
};
const referenceTime = "2026-08-12T04:15:30.000Z";
const principal = {
  user: { id: ids.user, displayName: "Contract User", status: "ACTIVE" },
  session: {
    status: "ACTIVE",
    issuedAt: "2026-08-12T03:15:30.000Z",
    expiresAt: "2026-08-12T05:15:30.000Z",
    renewedAt: referenceTime
  },
  eligibleMemberships: [{
    id: ids.membership,
    organization: { id: ids.organization, code: "contract-org", displayName: "Contract Organization", status: "ACTIVE" },
    status: "ACTIVE",
    joinedOn: "2026-08-12"
  }],
  activeOrganization: { organizationId: ids.organization, membershipId: ids.membership, selectedAt: referenceTime },
  correlation: { requestId: "request-contract-1", correlationId: "correlation-contract-1" }
};

const clonePrincipal = () => structuredClone(principal);
const nestedRecord = (depth) => {
  let value = { value: "ordinary" };
  for (let index = 0; index < depth; index += 1) value = { nested: value };
  return value;
};

const problem = (status, code) => ({
  type: `urn:problem:${code.toLowerCase()}`,
  title: "Request could not be completed",
  status,
  detail: "The request failed under the documented contract.",
  instance: "/api/v1/requests/request-contract-1",
  code,
  correlationId: "correlation-contract-1",
  requestId: "request-contract-1",
  retryable: status === 429
});

const auditEvents = [
  { eventName: "auth.sign_in.succeeded", actor: { userId: ids.user }, subject: { type: "USER", id: ids.user }, outcome: "SUCCEEDED", reasonCode: "AUTHENTICATED" },
  { eventName: "auth.sign_in.failed", actor: null, subject: { type: "USER" }, outcome: "FAILED", reasonCode: "INVALID_CREDENTIALS" },
  { eventName: "auth.sign_out.succeeded", actor: null, subject: { type: "SESSION" }, outcome: "SUCCEEDED", reasonCode: "SESSION_ABSENT" },
  { eventName: "auth.session.renewed", actor: { userId: ids.user }, subject: { type: "SESSION", id: ids.session }, outcome: "SUCCEEDED", reasonCode: "SESSION_RENEWED" },
  { eventName: "auth.session.expired", actor: null, subject: { type: "SESSION", id: ids.session }, outcome: "FAILED", reasonCode: "SESSION_EXPIRED" },
  { eventName: "auth.session.revoked", actor: null, subject: { type: "SESSION", id: ids.session }, outcome: "FAILED", reasonCode: "SESSION_REVOKED" },
  { eventName: "organization.context.selected", actor: { userId: ids.user, membershipId: ids.membership }, subject: { type: "ORGANIZATION", id: ids.organization }, organizationId: ids.organization, outcome: "SUCCEEDED", reasonCode: "CONTEXT_SELECTED" },
  { eventName: "organization.context.selection_denied", actor: { userId: ids.user }, subject: { type: "ORGANIZATION" }, outcome: "DENIED", reasonCode: "RESOURCE_NOT_FOUND" },
  { eventName: "organization.membership.access_denied", actor: { userId: ids.user }, subject: { type: "MEMBERSHIP", id: ids.membership }, organizationId: ids.organization, outcome: "DENIED", reasonCode: "MEMBERSHIP_INACTIVE" }
].map((event) => ({
  ...event,
  occurredAt: referenceTime,
  correlationId: "correlation-contract-1",
  requestId: "request-contract-1",
  source: "WEB",
  safeMetadata: {}
}));

const eventFor = (eventName) => structuredClone(auditEvents.find((event) => event.eventName === eventName));

test("Day 6 public principal, organization, membership and context examples validate", () => {
  assert.equal(validateAuthenticatedPrincipal(principal, referenceTime), true);
  assert.deepEqual(validateOrganizationSelection({ organizationId: ids.organization }), { valid: true, value: { organizationId: ids.organization } });
  assert.equal(containsProhibitedPublicField(principal), false);
});

test("session validation uses an explicit reference time and rejects expired or incoherent active sessions", () => {
  const equal = clonePrincipal();
  equal.session.expiresAt = referenceTime;
  assert.equal(validateAuthenticatedPrincipal(equal, referenceTime), false);

  const expired = clonePrincipal();
  expired.session.expiresAt = "2026-08-12T04:15:29.999Z";
  assert.equal(validateAuthenticatedPrincipal(expired, referenceTime), false);

  const future = clonePrincipal();
  future.session.expiresAt = "2026-08-12T04:15:30.001Z";
  delete future.session.renewedAt;
  assert.equal(validateAuthenticatedPrincipal(future, referenceTime), true);

  const issuedAtReference = clonePrincipal();
  issuedAtReference.session.issuedAt = referenceTime;
  issuedAtReference.session.expiresAt = "2026-08-12T04:15:30.001Z";
  delete issuedAtReference.session.renewedAt;
  assert.equal(validateAuthenticatedPrincipal(issuedAtReference, referenceTime), true);

  const issuedAfterExpiry = clonePrincipal();
  issuedAfterExpiry.session.issuedAt = "2026-08-12T06:15:30.000Z";
  assert.equal(validateAuthenticatedPrincipal(issuedAfterExpiry, referenceTime), false);
  assert.equal(validateAuthenticatedPrincipal(principal, "2026-02-30T00:00:00Z"), false);
  assert.equal(validateAuthenticatedPrincipal(principal), false);
  assert.equal(validateAuthenticatedPrincipal({ ...principal, session: { ...principal.session, status: "EXPIRED" } }, referenceTime), false);
  assert.equal(validateAuthenticatedPrincipal({ ...principal, session: { ...principal.session, status: "REVOKED" } }, referenceTime), false);
});

test("session ordering preserves all accepted fractional-second precision", () => {
  const nanosecondReference = "2026-08-12T04:15:30.000000000Z";
  const value = clonePrincipal();
  value.session.issuedAt = "2026-08-12T04:15:29.999999999Z";
  value.session.expiresAt = "2026-08-12T04:15:30.000000001Z";
  value.session.renewedAt = nanosecondReference;
  value.activeOrganization.selectedAt = nanosecondReference;
  assert.equal(validateAuthenticatedPrincipal(value, nanosecondReference), true);

  const futureIssued = structuredClone(value);
  futureIssued.session.issuedAt = "2026-08-12T04:15:30.000000001Z";
  assert.equal(validateAuthenticatedPrincipal(futureIssued, nanosecondReference), false);

  const futureRenewed = structuredClone(value);
  futureRenewed.session.renewedAt = "2026-08-12T04:15:30.000000001Z";
  assert.equal(validateAuthenticatedPrincipal(futureRenewed, nanosecondReference), false);

  const beforeIssued = structuredClone(value);
  beforeIssued.session.renewedAt = "2026-08-12T04:15:29.999999998Z";
  assert.equal(validateAuthenticatedPrincipal(beforeIssued, nanosecondReference), false);
});

test("identifiers, timestamps and persisted Common statuses fail closed", () => {
  assert.equal(isUuid(ids.user), true);
  assert.equal(isUuid(ids.user.toUpperCase()), false);
  assert.equal(isUuid("organization-1"), false);
  assert.equal(isIsoUtcTimestamp(referenceTime), true);
  assert.equal(isIsoUtcTimestamp("2026-08-12T04:15:30.123456789Z"), true);
  assert.equal(isIsoUtcTimestamp("2026-08-12T04:15:30.1234567890Z"), false);
  assert.equal(isIsoUtcTimestamp("2026-08-12T10:00:30+05:45"), false);
  assert.equal(isIsoUtcTimestamp("2026-02-30T04:15:30.000Z"), false);
  for (const status of MEMBERSHIP_STATUSES) assert.equal(isMembershipStatus(status), true);
  assert.equal(isMembershipStatus("DELETED"), false);
  assert.equal(isUserStatus("DISABLED"), true);
  assert.equal(isUserStatus("LOCKED"), false);
  assert.equal(isOrganizationStatus("ARCHIVED"), true);
  assert.equal(isOrganizationStatus("DELETED"), false);
  assert.equal(isSessionStatus("REVOKED"), true);
  assert.equal(isSessionStatus("DISABLED"), false);
});

test("organization selection accepts one canonical organization identifier only", () => {
  assert.equal(validateOrganizationSelection({ organizationId: "not-a-uuid" }).valid, false);
  assert.equal(validateOrganizationSelection({ organizationId: ids.organization.toUpperCase() }).valid, false);
  assert.equal(validateOrganizationSelection({ organizationId: ids.organization, membershipId: ids.membership }).valid, false);
  assert.equal(validateOrganizationSelection({}).valid, false);
});

test("sign-in input is normalized without applying response-field rejection to its password", () => {
  const result = validateSignInRequest({ loginIdentifier: "  USER@EXAMPLE.INVALID  ", password: randomBytes(24).toString("base64url") });
  assert.equal(result.valid, true);
  if (result.valid) assert.equal(result.value.loginIdentifier, "user@example.invalid");
  assert.equal(validateSignInRequest({ loginIdentifier: "a".repeat(320), password: "valid-input" }).valid, true);
  const boundedSpaced = validateSignInRequest({ loginIdentifier: ` ${"A".repeat(318)} `, password: "valid-input" });
  assert.equal(boundedSpaced.valid, true);
  if (boundedSpaced.valid) assert.equal(boundedSpaced.value.loginIdentifier, "a".repeat(318));
  assert.equal(validateSignInRequest({ loginIdentifier: ` ${"a".repeat(320)} `, password: "valid-input" }).valid, false);
  assert.equal(validateSignInRequest({ loginIdentifier: "   ", password: "valid-input" }).valid, false);
  assert.equal(validateSignInRequest({ loginIdentifier: "", password: "valid-input" }).valid, false);
  assert.equal(validateSignInRequest({ loginIdentifier: "user\nname", password: "valid-input" }).valid, false);
  assert.equal(validateSignInRequest({ loginIdentifier: "contract_user", password: "valid-input" }).valid, true);
  assert.equal(validateSignInRequest({ loginIdentifier: "user@example.invalid", password: "", organizationId: ids.organization }).valid, false);
});

test("sign-in rejects Unicode control and format characters before and after normalization", () => {
  const prohibited = [
    ["NUL", "\u0000"],
    ["C0 control", "\u0001"],
    ["horizontal tab", "\t"],
    ["carriage return", "\r"],
    ["line feed", "\n"],
    ["DEL", "\u007f"],
    ["C1 control", "\u0085"],
    ["line separator", "\u2028"],
    ["paragraph separator", "\u2029"],
    ["zero-width space", "\u200b"],
    ["right-to-left override", "\u202e"],
    ["left-to-right isolate", "\u2066"],
    ["soft hyphen retained by NFKC", "\u00ad"],
    ["lone high surrogate", "\ud800"],
    ["lone low surrogate", "\udc00"]
  ];
  for (const [label, character] of prohibited) {
    assert.equal(
      validateSignInRequest({ loginIdentifier: `user${character}name`, password: "valid-input" }).valid,
      false,
      label
    );
  }
  for (const loginIdentifier of ["δοκιμή", "用户", "élève", "नाम", "ユーザー"]) {
    assert.equal(validateSignInRequest({ loginIdentifier, password: "valid-input" }).valid, true, loginIdentifier);
  }
});

test("sign-in freezes trim, NFKC and en-US locale lowercasing without claiming full case folding", () => {
  const normalized = (loginIdentifier) => {
    const result = validateSignInRequest({ loginIdentifier, password: "valid-input" });
    assert.equal(result.valid, true, loginIdentifier);
    return result.valid ? result.value.loginIdentifier : "";
  };
  assert.equal(normalized("  ＵＳＥＲ  "), "user");
  assert.equal(normalized("ΟΣ"), "ος");
  assert.equal(normalized("οσ"), "οσ");
  assert.equal(normalized("ος"), "ος");
  assert.equal(normalized("İ"), "i\u0307");
  assert.equal(normalized("I"), "i");
  assert.equal(normalized("ı"), "ı");
});

test("principal validation rejects inactive context and undeclared properties at every object level", () => {
  assert.equal(validateAuthenticatedPrincipal({ ...principal, permissions: ["future.admin"] }, referenceTime), false);
  const mutations = [
    (value) => { value.user.internalRole = "future"; },
    (value) => { value.session.internalState = "future"; },
    (value) => { value.eligibleMemberships[0].internalGrant = "future"; },
    (value) => { value.eligibleMemberships[0].organization.internalKey = "future"; },
    (value) => { value.activeOrganization.internalScope = "future"; },
    (value) => { value.correlation.internalTrace = "future"; }
  ];
  for (const mutate of mutations) {
    const value = clonePrincipal();
    mutate(value);
    assert.equal(validateAuthenticatedPrincipal(value, referenceTime), false);
  }
  assert.equal(validateAuthenticatedPrincipal({ ...principal, eligibleMemberships: [{ ...principal.eligibleMemberships[0], status: "SUSPENDED" }] }, referenceTime), false);
  assert.equal(validateAuthenticatedPrincipal({ ...principal, user: { ...principal.user, status: "DISABLED" } }, referenceTime), false);
  assert.equal(validateAuthenticatedPrincipal({ ...principal, eligibleMemberships: [{ ...principal.eligibleMemberships[0], organization: { ...principal.eligibleMemberships[0].organization, status: "INACTIVE" } }] }, referenceTime), false);
  assert.equal(validateAuthenticatedPrincipal({ ...principal, activeOrganization: { ...principal.activeOrganization, membershipId: ids.user } }, referenceTime), false);
  assert.equal(validateAuthenticatedPrincipal({ ...principal, accessToken: null }, referenceTime), false);
});

test("public validators reject prototype, descriptor and symbol smuggling without executing getters", () => {
  const nullPrototypePrincipal = Object.assign(Object.create(null), clonePrincipal());
  assert.equal(validateAuthenticatedPrincipal(nullPrototypePrincipal, referenceTime), true);
  const nullPrototypeNested = clonePrincipal();
  nullPrototypeNested.user = Object.assign(Object.create(null), nullPrototypeNested.user);
  assert.equal(validateAuthenticatedPrincipal(nullPrototypeNested, referenceTime), true);

  const inheritedPermission = Object.assign(Object.create({ permissions: ["future.admin"] }), clonePrincipal());
  assert.equal(validateAuthenticatedPrincipal(inheritedPermission, referenceTime), false);

  const inheritedSecret = clonePrincipal();
  inheritedSecret.user = Object.assign(Object.create({ passwordHash: "forbidden" }), inheritedSecret.user);
  assert.equal(validateAuthenticatedPrincipal(inheritedSecret, referenceTime), false);

  const inheritedNested = clonePrincipal();
  inheritedNested.correlation = Object.assign(Object.create({ internalTrace: "hidden" }), inheritedNested.correlation);
  assert.equal(validateAuthenticatedPrincipal(inheritedNested, referenceTime), false);

  const nonEnumerable = clonePrincipal();
  Object.defineProperty(nonEnumerable, "internal", { value: true, enumerable: false });
  assert.equal(validateAuthenticatedPrincipal(nonEnumerable, referenceTime), false);

  const nonEnumerableSecret = clonePrincipal();
  Object.defineProperty(nonEnumerableSecret.user, "passwordHash", { value: "forbidden", enumerable: false });
  assert.equal(validateAuthenticatedPrincipal(nonEnumerableSecret, referenceTime), false);

  const symbolProperty = clonePrincipal();
  Object.defineProperty(symbolProperty, Symbol("hidden"), { value: true, enumerable: true });
  assert.equal(validateAuthenticatedPrincipal(symbolProperty, referenceTime), false);

  let getterExecutions = 0;
  const accessor = clonePrincipal();
  Object.defineProperty(accessor, "internal", {
    enumerable: true,
    get() {
      getterExecutions += 1;
      return true;
    }
  });
  assert.equal(validateAuthenticatedPrincipal(accessor, referenceTime), false);
  assert.equal(getterExecutions, 0);

  class PrincipalRecord {}
  assert.equal(validateAuthenticatedPrincipal(Object.assign(new PrincipalRecord(), clonePrincipal()), referenceTime), false);
  assert.equal(validateAuthenticatedPrincipal([], referenceTime), false);
  assert.equal(validateAuthenticatedPrincipal(new Date(), referenceTime), false);
  assert.equal(validateAuthenticatedPrincipal(null, referenceTime), false);
});

test("public-field inspection rejects cycles, aliasing and bounded-work excess without throwing", () => {
  const selfCycle = {};
  selfCycle.self = selfCycle;
  const first = {};
  const second = { first };
  first.second = second;
  const arrayCycle = { values: [] };
  arrayCycle.values.push(arrayCycle);
  const shared = { value: "ordinary" };
  const repeatedReference = { left: shared, right: shared };
  const exactlyAtDepthLimit = nestedRecord(16);
  const beyondDepthLimit = nestedRecord(17);
  let extremeDepth = { value: "ordinary" };
  for (let index = 0; index < 20_000; index += 1) extremeDepth = { nested: extremeDepth };
  const nodeBudgetExcess = {
    values: Array.from({ length: 257 }, (_, index) => ({ value: index }))
  };
  const propertyBudgetExcess = Object.fromEntries(
    Array.from({ length: 1_025 }, (_, index) => [`field${index}`, index])
  );

  for (const [label, value] of [
    ["direct cycle", selfCycle],
    ["indirect cycle", first],
    ["array cycle", arrayCycle],
    ["acyclic repeated reference", repeatedReference],
    ["one beyond depth limit", beyondDepthLimit],
    ["20,000-level input", extremeDepth],
    ["node budget", nodeBudgetExcess],
    ["property budget", propertyBudgetExcess]
  ]) {
    assert.doesNotThrow(() => containsProhibitedPublicField(value), label);
    assert.equal(containsProhibitedPublicField(value), true, label);
  }
  assert.equal(containsProhibitedPublicField(exactlyAtDepthLimit), false);
  assert.equal(containsProhibitedPublicField({ nested: { values: [{ label: "ordinary" }] } }), false);

  let getterExecutions = 0;
  const accessor = {};
  Object.defineProperty(accessor, "nested", {
    enumerable: true,
    get() {
      getterExecutions += 1;
      return selfCycle;
    }
  });
  assert.doesNotThrow(() => containsProhibitedPublicField(accessor));
  assert.equal(containsProhibitedPublicField(accessor), true);
  assert.equal(getterExecutions, 0);
});

test("OpenAPI and runtime validators agree on UUID, organization-code and request-correlation boundaries", async () => {
  const api = JSON.parse(await readFile("openapi/v1/platform.openapi.json", "utf8"));
  assert.equal(new RegExp(api.components.schemas.OpaqueId.pattern).test(ids.user), isUuid(ids.user));
  assert.equal(new RegExp(api.components.schemas.OpaqueId.pattern).test(ids.user.toUpperCase()), isUuid(ids.user.toUpperCase()));

  const invalidCode = clonePrincipal();
  invalidCode.eligibleMemberships[0].organization.code = "Invalid_Code";
  assert.equal(new RegExp(api.components.schemas.OrganizationSummary.properties.code.pattern).test("Invalid_Code"), false);
  assert.equal(validateAuthenticatedPrincipal(invalidCode, referenceTime), false);
  const shortCode = clonePrincipal();
  shortCode.eligibleMemberships[0].organization.code = "a";
  assert.equal(new RegExp(api.components.schemas.OrganizationSummary.properties.code.pattern).test("a"), false);
  assert.equal(validateAuthenticatedPrincipal(shortCode, referenceTime), false);

  const longCorrelation = clonePrincipal();
  longCorrelation.correlation.correlationId = "c".repeat(129);
  assert.equal(api.components.schemas.CorrelationId.maxLength, 128);
  assert.equal(validateAuthenticatedPrincipal(longCorrelation, referenceTime), false);
  const blankRequestId = clonePrincipal();
  blankRequestId.correlation.requestId = " ";
  assert.equal(new RegExp(api.components.schemas.RequestId.pattern).test(" "), false);
  assert.equal(validateAuthenticatedPrincipal(blankRequestId, referenceTime), false);
});

test("problem details are closed, URI-safe and status/code deterministic", () => {
  const expectedProblemCodes = {
    400: ["INVALID_REQUEST"],
    401: ["AUTHENTICATION_REQUIRED", "INVALID_CREDENTIALS", "SESSION_EXPIRED", "SESSION_REVOKED"],
    403: ["ACTIVE_ORGANIZATION_REQUIRED", "USER_INACTIVE", "ORGANIZATION_INACTIVE", "MEMBERSHIP_INACTIVE"],
    404: ["RESOURCE_NOT_FOUND"],
    409: ["STATE_CONFLICT"],
    422: ["VALIDATION_FAILED"],
    429: ["RATE_LIMITED"],
    500: ["INTERNAL_ERROR"]
  };
  assert.deepEqual(PROBLEM_CODES_BY_STATUS, expectedProblemCodes);
  for (const [statusText, codes] of Object.entries(expectedProblemCodes)) {
    const status = Number(statusText);
    for (const code of codes) assert.equal(validateProblemDetails(problem(status, code), status), true, `${status} ${code}`);
  }
  const validUriReferences = [
    "about:blank",
    "https://example.com/problems/invalid-input",
    "http://example.com:8080/path",
    "urn:example:test",
    "//example.com/path",
    "https://[2001:db8::1]/problem",
    "https://[v1.fe80]/problem",
    "/problems/invalid-input",
    "problems/invalid-input",
    "../problems/example",
    "?page=2",
    "?query=value",
    "#details",
    "#fragment",
    "/problems/x?source=a/b",
    "/problems/x?next=/a/b",
    "/problems/x#section-1",
    "/problems/%5Binternal%5D",
    "relative:segment",
    "/problems/%E2%9C%93"
  ];
  const invalidUriReferences = [
    "/problems/[internal]",
    "/problems/x#first#second",
    "1:relative",
    "%ZZ",
    "%",
    "%2",
    "/problems/\\internal",
    "/problems/a b",
    "/problems/<internal>",
    "https://example.com:abc/path",
    "https://[not-an-ip]/path",
    "https://[2001:db8::1/path",
    "//example.com/path#one#two",
    "1abc:value",
    "+scheme:value",
    "_relative:value",
    "/problems/%ZZ",
    "/problems/x?value=%ZZ",
    "/problems/x#value=%2",
    "//user@@example.com/path",
    "//example.com::80/path",
    "//example.com]oops/path",
    "//[2001:db8::1]oops/path",
    "https://example.com:-1/path",
    "/problems/\u0000",
    "/problems/\u001f",
    "/problems/\u007f",
    "\ud800",
    "",
    "https://example.com/café"
  ];
  const baseProblem = problem(404, "RESOURCE_NOT_FOUND");
  for (const uriReference of validUriReferences) {
    assert.equal(isUriReference(uriReference), true, `valid helper: ${uriReference}`);
    assert.equal(
      validateProblemDetails({ ...baseProblem, type: uriReference, instance: uriReference }, 404),
      true,
      `valid Problem Details: ${uriReference}`
    );
  }
  for (const uriReference of invalidUriReferences) {
    assert.doesNotThrow(() => isUriReference(uriReference), `invalid helper no-throw: ${JSON.stringify(uriReference)}`);
    assert.equal(isUriReference(uriReference), false, `invalid helper: ${JSON.stringify(uriReference)}`);
    assert.doesNotThrow(
      () => validateProblemDetails({ ...baseProblem, type: uriReference }, 404),
      `invalid Problem Details no-throw: ${JSON.stringify(uriReference)}`
    );
    assert.equal(
      validateProblemDetails({ ...baseProblem, type: uriReference }, 404),
      false,
      `invalid Problem Details: ${JSON.stringify(uriReference)}`
    );
    assert.equal(
      validateProblemDetails({ ...baseProblem, instance: uriReference }, 404),
      false,
      `invalid Problem Details instance: ${JSON.stringify(uriReference)}`
    );
  }
  assert.equal(validateProblemDetails({ ...problem(404, "RESOURCE_NOT_FOUND"), type: "not a URI with spaces" }, 404), false);
  assert.equal(validateProblemDetails({ ...problem(404, "RESOURCE_NOT_FOUND"), instance: 42 }, 404), false);
  assert.equal(validateProblemDetails({ ...problem(404, "RESOURCE_NOT_FOUND"), debugContext: "internal" }, 404), false);
  assert.equal(validateProblemDetails(problem(404, "RESOURCE_NOT_FOUND"), 403), false);
  assert.equal(validateProblemDetails(problem(404, "RESOURCE_NOT_FOUND")), false);
  assert.equal(validateProblemDetails({ ...problem(404, "RESOURCE_NOT_FOUND"), code: "MEMBERSHIP_INACTIVE" }, 404), false);
  assert.equal(validateProblemDetails({ ...problem(404, "RESOURCE_NOT_FOUND"), status: 404.5 }, 404), false);
  assert.equal(validateProblemDetails({ ...problem(404, "RESOURCE_NOT_FOUND"), title: "t".repeat(257) }, 404), false);
  assert.equal(validateProblemDetails({ ...problem(404, "RESOURCE_NOT_FOUND"), detail: "d".repeat(2_049) }, 404), false);
  assert.equal(validateProblemDetails({ ...problem(422, "VALIDATION_FAILED"), errors: Array.from({ length: 101 }, () => ({ code: "INVALID_FIELD", field: "name", message: "Invalid" })) }, 422), false);
  assert.equal(validateProblemDetails({ ...problem(422, "VALIDATION_FAILED"), errors: [{ code: "INVALID_FIELD", field: "name", message: "Invalid", internal: true }] }, 422), false);

  const hiddenProblem = problem(404, "RESOURCE_NOT_FOUND");
  Object.defineProperty(hiddenProblem, "debugContext", { value: "internal", enumerable: false });
  assert.equal(validateProblemDetails(hiddenProblem, 404), false);

  const symbolProblem = problem(404, "RESOURCE_NOT_FOUND");
  Object.defineProperty(symbolProblem, Symbol("debug"), { value: "internal", enumerable: true });
  assert.equal(validateProblemDetails(symbolProblem, 404), false);

  let getterExecutions = 0;
  const accessorProblem = problem(404, "RESOURCE_NOT_FOUND");
  Object.defineProperty(accessorProblem, "debugContext", {
    enumerable: true,
    get() {
      getterExecutions += 1;
      return "internal";
    }
  });
  assert.equal(validateProblemDetails(accessorProblem, 404), false);
  assert.equal(getterExecutions, 0);
});

test("IPv4 text is accepted only as the terminal IPv6 ls32 component", () => {
  const validIpv6References = [
    "https://[::]/",
    "https://[::1]/",
    "https://[1::]/",
    "https://[1::8]/",
    "https://[1:2:3:4:5:6:7:8]/",
    "https://[2001:db8::1]/",
    "https://[::192.0.2.1]/",
    "https://[::ffff:192.0.2.128]/",
    "https://[1::192.0.2.1]/",
    "https://[1:2:3:4:5::192.0.2.1]/",
    "https://[1:2:3:4:5:6:192.0.2.1]/",
    "https://[v1.fe80]/",
    "https://[Vf.example:future]/"
  ];
  const invalidIpv6References = [
    "https://[192.0.2.1::]/",
    "https://[1:192.0.2.1::]/",
    "https://[192.0.2.1::192.0.2.2]/",
    "https://[192.0.2.1:1::]/",
    "https://[::192.0.2.1:1]/",
    "https://[1::192.0.2.1:2]/",
    "https://[192.0.2.1:192.0.2.2]/",
    "https://[::ffff:192.0.2.999]/",
    "https://[::ffff:192.0.02.1]/",
    "https://[1:2:3:4:5:6:7:192.0.2.1]/",
    "https://[1:2:3:4:5:6::192.0.2.1]/",
    "https://[1:2:3:4:5:192.0.2.1]/",
    "https://[1:2:3:4:5:6:7]/",
    "https://[1::2::3]/",
    "https://[1:::2]/",
    "https://[::ffff:192.0.2]/",
    "https://[::ffff:256.0.2.1]/",
    "https://[v.fe80]/",
    "https://[v1.]/",
    "https://[v1.fe80%25zone]/"
  ];
  const baseProblem = problem(404, "RESOURCE_NOT_FOUND");

  for (const uriReference of validIpv6References) {
    assert.equal(isUriReference(uriReference), true, `valid IPv6 helper: ${uriReference}`);
    assert.equal(
      validateProblemDetails({ ...baseProblem, type: uriReference, instance: uriReference }, 404),
      true,
      `valid IPv6 Problem Details: ${uriReference}`
    );
  }

  for (const uriReference of invalidIpv6References) {
    assert.doesNotThrow(() => isUriReference(uriReference), `invalid IPv6 helper no-throw: ${uriReference}`);
    assert.equal(isUriReference(uriReference), false, `invalid IPv6 helper: ${uriReference}`);
    assert.doesNotThrow(
      () => validateProblemDetails({ ...baseProblem, type: uriReference }, 404),
      `invalid IPv6 Problem Details no-throw: ${uriReference}`
    );
    assert.equal(
      validateProblemDetails({ ...baseProblem, type: uriReference }, 404),
      false,
      `invalid IPv6 Problem Details: ${uriReference}`
    );
  }
});

test("security audit events enforce the canonical catalogue, outcomes, reasons and closed metadata", () => {
  const expectedAuditRules = {
    "auth.sign_in.succeeded": { outcomes: ["SUCCEEDED"], reasonCodes: ["AUTHENTICATED"] },
    "auth.sign_in.failed": { outcomes: ["FAILED"], reasonCodes: ["INVALID_CREDENTIALS", "RATE_LIMITED"] },
    "auth.sign_out.succeeded": { outcomes: ["SUCCEEDED"], reasonCodes: ["SESSION_REVOKED", "SESSION_ABSENT"] },
    "auth.session.renewed": { outcomes: ["SUCCEEDED"], reasonCodes: ["SESSION_RENEWED"] },
    "auth.session.expired": { outcomes: ["FAILED"], reasonCodes: ["SESSION_EXPIRED"] },
    "auth.session.revoked": { outcomes: ["FAILED"], reasonCodes: ["SESSION_REVOKED"] },
    "organization.context.selected": { outcomes: ["SUCCEEDED"], reasonCodes: ["CONTEXT_SELECTED"] },
    "organization.context.selection_denied": {
      outcomes: ["DENIED"],
      reasonCodes: ["USER_INACTIVE", "ORGANIZATION_INACTIVE", "MEMBERSHIP_INACTIVE", "RESOURCE_NOT_FOUND"]
    },
    "organization.membership.access_denied": {
      outcomes: ["DENIED"],
      reasonCodes: ["MEMBERSHIP_INACTIVE", "ACTIVE_ORGANIZATION_REQUIRED", "RESOURCE_NOT_FOUND"]
    }
  };
  assert.deepEqual(SECURITY_AUDIT_RULES, expectedAuditRules);
  assert.deepEqual(auditEvents.map((event) => event.eventName), SECURITY_AUDIT_EVENT_NAMES);
  for (const event of auditEvents) assert.equal(validateSecurityAuditEvent(event), true, event.eventName);
  const failedSignIn = eventFor("auth.sign_in.failed");
  assert.equal(failedSignIn.actor, null);
  for (const safeMetadata of [
    { arbitrary: "value" },
    { loginIdentifier: "submitted-user" },
    { email: "submitted-user" },
    { username: "submitted-user" },
    { nested: { password: null } }
  ]) assert.equal(validateSecurityAuditEvent({ ...failedSignIn, safeMetadata }), false);
  assert.equal(validateSecurityAuditEvent({ ...failedSignIn, reasonCode: "not_canonical" }), false);
  assert.equal(validateSecurityAuditEvent({ ...failedSignIn, reasonCode: "SESSION_EXPIRED" }), false);
  assert.equal(validateSecurityAuditEvent({ ...failedSignIn, debugContext: "internal" }), false);
  assert.equal(validateSecurityAuditEvent({ ...failedSignIn, subject: { ...failedSignIn.subject, internal: true } }), false);
  assert.equal(validateSecurityAuditEvent({ ...eventFor("auth.sign_in.succeeded"), actor: { userId: ids.user, internal: true } }), false);
  for (const eventName of [
    "auth.sign_in.succeeded",
    "auth.session.renewed",
    "organization.context.selected",
    "organization.context.selection_denied",
    "organization.membership.access_denied"
  ]) assert.equal(validateSecurityAuditEvent({ ...eventFor(eventName), actor: null }), false, eventName);
  for (const eventName of [
    "auth.sign_in.succeeded",
    "auth.session.renewed",
    "auth.session.expired",
    "auth.session.revoked",
    "organization.context.selected"
  ]) {
    const event = eventFor(eventName);
    delete event.subject.id;
    assert.equal(validateSecurityAuditEvent(event), false, eventName);
  }
  assert.equal(validateSecurityAuditEvent({ ...eventFor("auth.session.renewed"), outcome: "FAILED" }), false);
  const selectedWithoutOrganization = eventFor("organization.context.selected");
  delete selectedWithoutOrganization.organizationId;
  assert.equal(validateSecurityAuditEvent(selectedWithoutOrganization), false);
  assert.equal(validateSecurityAuditEvent({ ...eventFor("organization.context.selected"), organizationId: ids.user }), false);

  const symbolEvent = eventFor("auth.sign_in.failed");
  Object.defineProperty(symbolEvent, Symbol("debug"), { value: true, enumerable: true });
  assert.equal(validateSecurityAuditEvent(symbolEvent), false);

  const inheritedMetadata = Object.assign(Object.create({ loginIdentifier: "submitted-user" }), {});
  assert.equal(validateSecurityAuditEvent({ ...failedSignIn, safeMetadata: inheritedMetadata }), false);

  const hiddenMetadata = {};
  Object.defineProperty(hiddenMetadata, "loginIdentifier", { value: "submitted-user", enumerable: false });
  assert.equal(validateSecurityAuditEvent({ ...failedSignIn, safeMetadata: hiddenMetadata }), false);

  let getterExecutions = 0;
  const accessorMetadata = {};
  Object.defineProperty(accessorMetadata, "loginIdentifier", {
    enumerable: true,
    get() {
      getterExecutions += 1;
      return "submitted-user";
    }
  });
  assert.equal(validateSecurityAuditEvent({ ...failedSignIn, safeMetadata: accessorMetadata }), false);
  assert.equal(getterExecutions, 0);
});

test("opaque-cookie and CSRF contracts are explicit without exposing transport values", () => {
  assert.deepEqual(SESSION_COOKIE_CONTRACT, {
    name: "__Host-platform_session",
    httpOnly: true,
    secureInProduction: true,
    sameSite: "Lax",
    path: "/",
    hostOnly: true,
    boundedLifetime: true,
    rotatedOnRenewal: true,
    revokedOnSignOut: true,
    clearing: {
      emptyValue: true,
      maxAgeSeconds: 0,
      expiresInPast: true,
      preserveAttributes: true
    }
  });
  assert.equal(CSRF_HEADER_NAME, "X-CSRF-Token");
  assert.deepEqual(CSRF_PROOF_CONTRACT, {
    signed: true,
    boundedLifetime: true,
    sessionIndependent: true,
    obtainedFromSameOriginBootstrap: true,
    validatedWhenSessionAbsent: true,
    defaultLifetimeSeconds: 900,
    maximumLifetimeSeconds: 1800,
    randomBits: 256,
    responseHeader: "X-CSRF-Token",
    responseBodyExcluded: true,
    runtimeIssuanceDeferred: false
  });
  assert.equal(containsProhibitedPublicField({ nested: { passwordHash: null } }), true);
});

test("all independent fail-open review probes now fail closed", () => {
  const expired = clonePrincipal();
  expired.session.expiresAt = referenceTime;
  const permissionPrincipal = { ...clonePrincipal(), permissions: ["future.admin"] };
  const weakProblem = { ...problem(404, "RESOURCE_NOT_FOUND"), instance: 42 };
  const submittedIdentifierEvent = {
    ...eventFor("auth.sign_in.failed"),
    safeMetadata: { loginIdentifier: "submitted-user" }
  };

  const inheritedPermissionPrincipal = Object.assign(
    Object.create({ permissions: ["future.admin"] }),
    clonePrincipal()
  );
  const inheritedSecretPrincipal = clonePrincipal();
  inheritedSecretPrincipal.user = Object.assign(
    Object.create({ passwordHash: "forbidden" }),
    inheritedSecretPrincipal.user
  );
  const inheritedAuditMetadata = Object.assign(
    Object.create({ loginIdentifier: "submitted-user" }),
    {}
  );
  const nanosecondReference = "2026-08-12T04:15:30.000000000Z";
  const futureIssued = clonePrincipal();
  futureIssued.session.issuedAt = "2026-08-12T04:15:30.000000001Z";
  futureIssued.session.expiresAt = "2026-08-12T04:15:31.000000000Z";
  delete futureIssued.session.renewedAt;
  const futureRenewed = clonePrincipal();
  futureRenewed.session.issuedAt = "2026-08-12T04:15:29.000000000Z";
  futureRenewed.session.expiresAt = "2026-08-12T04:15:31.000000000Z";
  futureRenewed.session.renewedAt = "2026-08-12T04:15:30.000000001Z";

  assert.deepEqual({
    expiredActiveSessionAccepted: validateAuthenticatedPrincipal(expired, referenceTime),
    unknownPrincipalPermissionAccepted: validateAuthenticatedPrincipal(permissionPrincipal, referenceTime),
    weakProblemAccepted: validateProblemDetails(weakProblem, 404),
    submittedIdentifierAuditMetadataAccepted: validateSecurityAuditEvent(submittedIdentifierEvent)
  }, {
    expiredActiveSessionAccepted: false,
    unknownPrincipalPermissionAccepted: false,
    weakProblemAccepted: false,
    submittedIdentifierAuditMetadataAccepted: false
  });

  assert.deepEqual({
    malformedPercentUriReferenceAccepted: isUriReference("/problems/%ZZ"),
    rawBackslashUriReferenceAccepted: isUriReference("\\problems\\internal"),
    inheritedPermissionPrincipalAccepted: validateAuthenticatedPrincipal(inheritedPermissionPrincipal, referenceTime),
    inheritedSecretPrincipalAccepted: validateAuthenticatedPrincipal(inheritedSecretPrincipal, referenceTime),
    inheritedAuditMetadataAccepted: validateSecurityAuditEvent({
      ...eventFor("auth.sign_in.failed"),
      safeMetadata: inheritedAuditMetadata
    }),
    subMillisecondFutureIssuedAtAccepted: validateAuthenticatedPrincipal(futureIssued, nanosecondReference),
    subMillisecondFutureRenewedAtAccepted: validateAuthenticatedPrincipal(futureRenewed, nanosecondReference),
    runtimeAcceptsOverlengthRawIdentifierAfterTrim: validateSignInRequest({
      loginIdentifier: ` ${"a".repeat(320)} `,
      password: "valid-input"
    }).valid
  }, {
    malformedPercentUriReferenceAccepted: false,
    rawBackslashUriReferenceAccepted: false,
    inheritedPermissionPrincipalAccepted: false,
    inheritedSecretPrincipalAccepted: false,
    inheritedAuditMetadataAccepted: false,
    subMillisecondFutureIssuedAtAccepted: false,
    subMillisecondFutureRenewedAtAccepted: false,
    runtimeAcceptsOverlengthRawIdentifierAfterTrim: false
  });
});

test("contract documentation records frozen WP-001 safety and bounded WP-002 deferrals", async () => {
  const document = await readFile("docs/architecture/common-api-authentication-organization-contracts.md", "utf8");
  for (const phrase of [
    "Authentication is necessary but never sufficient",
    "revalidated on every protected request",
    "explicit server reference time",
    "Cross-tenant lookup returns the same non-disclosing `404`",
    "cannot grant membership or elevate permissions",
    "30-minute idle expiry",
    "eight-hour absolute expiry",
    "keeps its administration-event catalogue separate",
    "does not implement invitations, recovery"
  ]) assert.match(document, new RegExp(phrase, "i"));
});
