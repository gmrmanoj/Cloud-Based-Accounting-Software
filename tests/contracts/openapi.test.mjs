import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const api = JSON.parse(await readFile("openapi/v1/platform.openapi.json", "utf8"));
test("OpenAPI skeleton is versioned and includes idempotent mobile operations", () => {
  assert.equal(api.servers[0].url, "/api/v1");
  for (const path of ["/capture-batches", "/sync"]) assert.equal(api.paths[path].post.parameters[0].$ref, "#/components/parameters/IdempotencyKey");
});

const resolvePointer = (pointer) => pointer.slice(2).split("/").reduce((value, part) => value?.[part.replaceAll("~1", "/").replaceAll("~0", "~")], api);
const visit = (value, references = []) => {
  if (Array.isArray(value)) for (const item of value) visit(item, references);
  else if (value && typeof value === "object") for (const [key, nested] of Object.entries(value)) {
    if (key === "$ref") references.push(nested);
    else visit(nested, references);
  }
  return references;
};

test("all local OpenAPI references resolve", () => {
  for (const reference of visit(api)) {
    assert.match(reference, /^#\//, reference);
    assert.ok(resolvePointer(reference), reference);
  }
});

test("Common authentication and organization endpoints freeze the required v1 lifecycle", () => {
  const operations = {
    "/auth/sign-in": "post",
    "/auth/sign-out": "post",
    "/auth/session": "get",
    "/auth/session/renew": "post",
    "/organizations": "get",
    "/memberships": "get",
    "/auth/active-organization": "put"
  };
  for (const [path, method] of Object.entries(operations)) assert.ok(api.paths[path]?.[method], `${method.toUpperCase()} ${path}`);
  assert.equal(api.paths["/auth/sign-in"].post.responses["200"].headers["Set-Cookie"].$ref, "#/components/headers/SessionCookie");
  assert.equal(api.paths["/auth/sign-out"].post.responses["204"].headers["Set-Cookie"].$ref, "#/components/headers/ClearedSessionCookie");
  assert.equal(api.paths["/auth/session/renew"].post.responses["200"].headers["Set-Cookie"].$ref, "#/components/headers/SessionCookie");
  for (const path of ["/organizations", "/memberships"]) {
    assert.deepEqual(api.paths[path].get.security, [{ cookieSession: [] }]);
    assert.ok(api.paths[path].get.responses["401"]);
    assert.ok(api.paths[path].get.responses["403"]);
  }
  assert.equal(api.components.schemas.UserSummary.properties.status.const, "ACTIVE");
  assert.equal(api.components.schemas.OrganizationSummary.properties.status.const, "ACTIVE");
  assert.equal(api.components.schemas.MembershipSummary.properties.status.const, "ACTIVE");
  assert.equal(api.components.schemas.SessionSummary.properties.status.const, "ACTIVE");
  assert.ok(api.components.schemas.SessionSummary.required.includes("issuedAt"));
});

test("state-changing browser operations require CSRF while sign-out permits an absent session", () => {
  const cookieSession = api.components.securitySchemes.cookieSession;
  assert.equal(cookieSession.type, "apiKey");
  assert.equal(cookieSession.in, "cookie");
  assert.equal(cookieSession.name, "__Host-platform_session");
  assert.match(cookieSession.description, /opaque server-managed session identifier/i);
  for (const [path, method] of [["/auth/sign-in", "post"], ["/auth/sign-out", "post"], ["/auth/session/renew", "post"], ["/auth/active-organization", "put"]]) {
    assert.ok(api.paths[path][method].parameters.some((parameter) => parameter.$ref === "#/components/parameters/CsrfToken"), path);
  }
  assert.deepEqual(api.paths["/auth/sign-out"].post.security, [{ cookieSession: [] }, {}]);
  assert.match(api.paths["/auth/sign-out"].post.description, /present, invalid, expired, revoked and absent/i);
  assert.equal(api.components.parameters.CsrfToken.required, true);
  assert.match(api.components.parameters.CsrfToken.description, /independently of the authentication session/i);
  assert.match(api.components.parameters.CsrfToken.description, /same-origin application bootstrap/i);
  for (const clearingRule of ["__Host-platform_session", "Max-Age=0", "Expires", "Path=/", "host-only", "SameSite=Lax"]) {
    assert.match(api.components.headers.ClearedSessionCookie.description, new RegExp(clearingRule, "i"));
  }
  for (const [path, method] of [["/auth/session", "get"], ["/auth/session/renew", "post"], ["/auth/active-organization", "put"], ["/organizations", "get"], ["/memberships", "get"]]) {
    assert.deepEqual(api.paths[path][method].security, [{ cookieSession: [] }], path);
  }
  assert.equal(JSON.stringify(api.components.securitySchemes).includes('"type":"http"'), false);
});

test("problem responses distinguish required statuses and use RFC-compatible media type", () => {
  const expected = {
    400: "BadRequestProblem",
    401: "UnauthorizedProblem",
    403: "ForbiddenProblem",
    404: "NotFoundProblem",
    409: "ConflictProblem",
    422: "ValidationProblem",
    429: "RateLimitProblem"
  };
  for (const [status, responseName] of Object.entries(expected)) {
    const responseSchema = api.components.responses[responseName].content["application/problem+json"].schema;
    const specialized = resolvePointer(responseSchema.$ref);
    const constraint = specialized.allOf[1].properties;
    assert.equal(constraint.status.const, Number(status), responseName);
    const allowed = constraint.code.enum ?? [constraint.code.const];
    assert.deepEqual(allowed, {
      400: ["INVALID_REQUEST"],
      401: ["AUTHENTICATION_REQUIRED", "INVALID_CREDENTIALS", "SESSION_EXPIRED", "SESSION_REVOKED"],
      403: ["ACTIVE_ORGANIZATION_REQUIRED", "USER_INACTIVE", "ORGANIZATION_INACTIVE", "MEMBERSHIP_INACTIVE"],
      404: ["RESOURCE_NOT_FOUND"],
      409: ["STATE_CONFLICT"],
      422: ["VALIDATION_FAILED"],
      429: ["RATE_LIMITED"]
    }[status]);
  }
  const selectionResponses = api.paths["/auth/active-organization"].put.responses;
  for (const status of Object.keys(expected)) assert.ok(selectionResponses[status], status);
  assert.match(api.components.responses.NotFoundProblem.description, /cross-tenant existence is not disclosed/i);
  assert.equal(api.components.schemas.ProblemDetails.additionalProperties, false);
  assert.equal(api.components.schemas.ProblemDetails.properties.type.format, "uri-reference");
  assert.equal(api.components.schemas.ProblemDetails.properties.instance.format, "uri-reference");
});

test("sign-in raw identifier constraints match the runtime normalization boundary", () => {
  const identifier = api.components.schemas.SignInRequest.properties.loginIdentifier;
  const identifierPattern = new RegExp(identifier.pattern, "u");
  assert.equal(identifier.minLength, 1);
  assert.equal(identifier.maxLength, 320);
  assert.equal(identifierPattern.test("   "), false);
  assert.equal(identifierPattern.test(" user@example.invalid "), true);
  for (const prohibited of ["\u0000", "\u0001", "\t", "\r", "\n", "\u007f", "\u0085", "\u2028", "\u2029", "\u200b", "\u202e", "\u2066", "\u00ad", "\ud800"]) {
    assert.equal(identifierPattern.test(`user${prohibited}name`), false);
  }
  assert.equal(identifierPattern.test("δοκιμή"), true);
  assert.match(identifier.description, /raw value is limited to 320 Unicode code points/i);
  assert.match(identifier.description, /trim, NFKC and deterministic en-US locale lowercasing/i);
  assert.match(identifier.description, /not full Unicode case folding/i);
  assert.match(identifier.description, /normalized value that expands beyond 320 code points is rejected/i);
});

test("public response components and audit payloads contain no secret-bearing fields", () => {
  const prohibited = /^(?:password|passwordHash|accessToken|refreshToken|sessionToken|cookie|secret|credential|recoveryToken|storageKey)$/i;
  for (const schemaName of ["AuthenticatedPrincipal", "UserSummary", "OrganizationSummary", "MembershipSummary", "ActiveOrganizationContext", "SessionSummary", "ProblemDetails", "SecurityAuditEvent", "SecurityAuditActor", "SecurityAuditSubject"]) {
    const propertyNames = [];
    const collect = (value) => {
      if (!value || typeof value !== "object") return;
      if (value.properties) propertyNames.push(...Object.keys(value.properties));
      for (const nested of Object.values(value)) collect(nested);
    };
    collect(api.components.schemas[schemaName]);
    for (const property of propertyNames) assert.doesNotMatch(property, prohibited, `${schemaName}.${property}`);
  }
  assert.equal(api.components.schemas.SignInRequest.properties.password.writeOnly, true);
  assert.doesNotMatch(JSON.stringify(api.components.schemas.SecurityAuditEvent.properties.safeMetadata), /example/i);
});

test("security audit schema carries the canonical Day 6 event catalogue", () => {
  assert.deepEqual(api.components.schemas.SecurityAuditEvent.properties.eventName.enum, [
    "auth.sign_in.succeeded",
    "auth.sign_in.failed",
    "auth.sign_out.succeeded",
    "auth.session.renewed",
    "auth.session.expired",
    "auth.session.revoked",
    "organization.context.selected",
    "organization.context.selection_denied",
    "organization.membership.access_denied"
  ]);
  for (const field of ["actor", "subject", "outcome", "reasonCode", "occurredAt", "correlationId", "requestId", "source", "safeMetadata"]) assert.ok(api.components.schemas.SecurityAuditEvent.required.includes(field), field);
  assert.equal(api.components.schemas.SecurityAuditEvent.additionalProperties, false);
  assert.equal(api.components.schemas.SecurityAuditEvent.properties.safeMetadata.additionalProperties, false);
  assert.equal(api.components.schemas.SecurityAuditEvent.properties.safeMetadata.maxProperties, 0);
  assert.equal(api.components.schemas.SecurityAuditEvent.allOf[0].oneOf.length, 9);
  const expected = [
    ["auth.sign_in.succeeded", "SUCCEEDED", ["AUTHENTICATED"], false, "USER", true],
    ["auth.sign_in.failed", "FAILED", ["INVALID_CREDENTIALS", "RATE_LIMITED"], true, "USER", false],
    ["auth.sign_out.succeeded", "SUCCEEDED", ["SESSION_REVOKED", "SESSION_ABSENT"], true, "SESSION", false],
    ["auth.session.renewed", "SUCCEEDED", ["SESSION_RENEWED"], false, "SESSION", true],
    ["auth.session.expired", "FAILED", ["SESSION_EXPIRED"], true, "SESSION", true],
    ["auth.session.revoked", "FAILED", ["SESSION_REVOKED"], true, "SESSION", true],
    ["organization.context.selected", "SUCCEEDED", ["CONTEXT_SELECTED"], false, "ORGANIZATION", true],
    ["organization.context.selection_denied", "DENIED", ["USER_INACTIVE", "ORGANIZATION_INACTIVE", "MEMBERSHIP_INACTIVE", "RESOURCE_NOT_FOUND"], false, "ORGANIZATION", false],
    ["organization.membership.access_denied", "DENIED", ["MEMBERSHIP_INACTIVE", "ACTIVE_ORGANIZATION_REQUIRED", "RESOURCE_NOT_FOUND"], false, "MEMBERSHIP", false]
  ];
  for (const [branch, [eventName, outcome, reasonCodes, actorNullable, subjectType, subjectIdRequired]] of
    api.components.schemas.SecurityAuditEvent.allOf[0].oneOf.map((value, index) => [value, expected[index]])) {
    assert.equal(branch.properties.eventName.const, eventName);
    assert.equal(branch.properties.outcome.const, outcome);
    assert.deepEqual(branch.properties.reasonCode.enum ?? [branch.properties.reasonCode.const], reasonCodes);
    assert.equal(Boolean(branch.properties.actor.oneOf), actorNullable);
    assert.equal(branch.properties.subject.properties.type.const, subjectType);
    assert.equal(branch.properties.subject.required.includes("id"), subjectIdRequired);
    assert.equal(Boolean(branch.required?.includes("organizationId")), eventName === "organization.context.selected");
  }
});

test("Day 6 public object schemas are closed and expose the complete component set", () => {
  for (const schemaName of [
    "AuthenticatedPrincipal", "UserSummary", "OrganizationSummary", "MembershipSummary",
    "ActiveOrganizationContext", "SessionSummary", "RequestCorrelation", "SignInRequest",
    "SelectActiveOrganizationRequest", "ProblemDetails", "ValidationIssue", "SecurityAuditEvent",
    "SecurityAuditActor", "SecurityAuditSubject"
  ]) assert.equal(api.components.schemas[schemaName].additionalProperties, false, schemaName);
  assert.match(api.components.schemas.OpaqueId.pattern, /^\^/);
  assert.equal(api.components.schemas.RequestId.maxLength, 128);
  assert.equal(api.components.schemas.CorrelationId.maxLength, 128);
  assert.equal(api.components.schemas.OrganizationSummary.properties.code.pattern, "^[a-z0-9][a-z0-9-]{1,62}$");
});
test("client portal has no accounting mutation endpoint", () => {
  for (const path of Object.keys(api.paths).filter((path) => path.startsWith("/portal/"))) assert.ok(!/(voucher|opening|fair-value|post|approve)/i.test(path), path);
});
test("operational health endpoints are additive and expose readiness failure", () => {
  assert.ok(api.paths["/health/live"]?.get.responses["200"]);
  assert.ok(api.paths["/health/ready"]?.get.responses["200"]);
  assert.ok(api.paths["/health/ready"]?.get.responses["503"]);
});
