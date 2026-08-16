import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  ADMINISTRATION_AUDIT_EVENT_NAMES,
  COMMON_PERMISSION_CATALOGUE,
  PROTECTED_ROLE_PERMISSION_MAPPINGS,
  SECURITY_AUDIT_EVENT_NAMES,
  validateMembershipPatch,
  validateMembershipRoleMutation,
  validateOrganizationStatus,
  validateRoleCreate,
  validateRolePermissionMutation
} from "../../packages/contracts/src/index.ts";

const approvedPermissions = [
  "common.organization.read",
  "common.organization.edit",
  "common.organization.admin",
  "common.membership.read",
  "common.membership.create",
  "common.membership.edit",
  "common.membership.assign",
  "common.membership.admin",
  "common.staff.read",
  "common.staff.create",
  "common.staff.edit",
  "common.staff.assign",
  "common.staff.admin",
  "common.role.read",
  "common.role.create",
  "common.role.edit",
  "common.role.assign",
  "common.role.admin",
  "common.permission.read",
  "common.permission.review",
  "common.permission.assign"
];

const approvedAdministrationRoutes = [
  "GET /organizations/{organizationId}",
  "PATCH /organizations/{organizationId}",
  "PUT /organizations/{organizationId}/status",
  "GET /organizations/{organizationId}/memberships",
  "GET /organizations/{organizationId}/memberships/{membershipId}",
  "PATCH /organizations/{organizationId}/memberships/{membershipId}",
  "PUT /organizations/{organizationId}/memberships/{membershipId}/status",
  "GET /organizations/{organizationId}/staff",
  "POST /organizations/{organizationId}/staff",
  "GET /organizations/{organizationId}/staff/{staffProfileId}",
  "PATCH /organizations/{organizationId}/staff/{staffProfileId}",
  "PUT /organizations/{organizationId}/staff/{staffProfileId}/status",
  "GET /organizations/{organizationId}/roles",
  "POST /organizations/{organizationId}/roles",
  "GET /organizations/{organizationId}/roles/{roleId}",
  "PATCH /organizations/{organizationId}/roles/{roleId}",
  "PUT /organizations/{organizationId}/roles/{roleId}/status",
  "PUT /organizations/{organizationId}/roles/{roleId}/permissions/{permissionKey}",
  "DELETE /organizations/{organizationId}/roles/{roleId}/permissions/{permissionKey}",
  "PUT /organizations/{organizationId}/memberships/{membershipId}/roles/{roleId}",
  "DELETE /organizations/{organizationId}/memberships/{membershipId}/roles/{roleId}",
  "POST /organizations/{organizationId}/ownership-transfers",
  "GET /permissions"
];

test("WP-002 production permission catalogue is exactly the approved 21 entries", () => {
  assert.deepEqual([...COMMON_PERMISSION_CATALOGUE], approvedPermissions);
  assert.equal(new Set(COMMON_PERMISSION_CATALOGUE).size, 21);
  assert.equal(COMMON_PERMISSION_CATALOGUE.some((key) => key.startsWith("common.audit.")), false);
  assert.equal(COMMON_PERMISSION_CATALOGUE.includes("common.permission.admin"), false);
  assert.equal(COMMON_PERMISSION_CATALOGUE.some((key) => /\.(?:approve|post|cancel|export)$/.test(key)), false);
});

test("protected owner and administrator mappings are exact and admin is not a wildcard", () => {
  assert.deepEqual([...PROTECTED_ROLE_PERMISSION_MAPPINGS.organization_owner], approvedPermissions);
  assert.deepEqual(
    [...PROTECTED_ROLE_PERMISSION_MAPPINGS.organization_admin],
    approvedPermissions.filter((key) => key !== "common.organization.admin")
  );
  assert.equal(PROTECTED_ROLE_PERMISSION_MAPPINGS.organization_admin.includes("common.organization.admin"), false);
});

test("WP-002 request validators are closed, versioned and reject protected role creation or public reactivation", () => {
  assert.equal(validateRoleCreate({ roleKey: "organization_owner", displayName: "Owner" }).valid, false);
  assert.equal(validateRoleCreate({ roleKey: "organization_admin", displayName: "Admin" }).valid, false);
  assert.equal(validateRoleCreate({ roleKey: "engagement_reviewer", displayName: "Engagement Reviewer" }).valid, true);
  assert.equal(validateOrganizationStatus({ expectedVersion: 1, status: "ACTIVE" }).valid, false);
  assert.equal(validateOrganizationStatus({ expectedVersion: 1, status: "INACTIVE" }).valid, true);
  assert.equal(validateRolePermissionMutation({ expectedVersion: 1, permissionKey: "common.role.admin" }).valid, false);
  assert.equal(validateMembershipRoleMutation({ expectedMembershipVersion: 1, expectedRoleVersion: 1, roleKey: "caller-supplied" }).valid, false);
});

test("administrativeReference validation exactly matches the persisted canonical form", () => {
  const maximumReference = "R".repeat(128);
  assert.deepEqual(
    validateMembershipPatch({ expectedVersion: 1, administrativeReference: "ADMIN-001" }),
    { valid: true, value: { expectedVersion: 1, administrativeReference: "ADMIN-001" } }
  );
  assert.deepEqual(
    validateMembershipPatch({ expectedVersion: 1, administrativeReference: maximumReference }),
    { valid: true, value: { expectedVersion: 1, administrativeReference: maximumReference } }
  );
  assert.equal(validateMembershipPatch({ expectedVersion: 1, administrativeReference: null }).valid, true);
  assert.equal(validateMembershipPatch({ expectedVersion: 1 }).valid, false);
  for (const administrativeReference of [" ADMIN-001", "ADMIN-001 ", "   ", "R".repeat(129)]) {
    const result = validateMembershipPatch({ expectedVersion: 1, administrativeReference });
    assert.equal(result.valid, false, JSON.stringify(administrativeReference));
    if (!result.valid) {
      assert.deepEqual(result.issues, [{
        code: "INVALID_ADMINISTRATION_REQUEST",
        field: "administrativeReference",
        message: "administrativeReference must be null or an unpadded non-empty string of at most 128 characters."
      }]);
    }
  }
});

test("OpenAPI exposes exactly the approved WP-002 administration route-method pairs", async () => {
  const api = JSON.parse(await readFile("openapi/v1/platform.openapi.json", "utf8"));
  const actual = [];
  for (const [path, pathItem] of Object.entries(api.paths)) {
    if (path !== "/permissions" && !path.startsWith("/organizations/{organizationId}")) continue;
    for (const method of ["get", "post", "put", "patch", "delete"]) {
      if (pathItem[method]) actual.push(`${method.toUpperCase()} ${path}`);
    }
  }
  assert.deepEqual(actual.sort(), approvedAdministrationRoutes.sort());
  assert.equal(api.paths["/permissions"].post, undefined);
  assert.equal(api.paths["/permissions"].put, undefined);
  assert.equal(api.paths["/permissions"].patch, undefined);
  assert.equal(api.paths["/permissions"].delete, undefined);
  assert.equal(api.paths["/organizations/{organizationId}/status"].put.requestBody.content["application/json"].schema.$ref, "#/components/schemas/OrganizationStatusRequest");
  assert.equal(Object.keys(api.paths).some((path) => path.includes("reactivat")), false);
  const administrativeReference = api.components.schemas.MembershipPatchRequest.properties.administrativeReference;
  assert.equal(administrativeReference.oneOf[0].pattern, "^(?:\\S|\\S[\\s\\S]*\\S)$");
  assert.match(administrativeReference.description, /rejects rather than trims surrounding whitespace/i);
});

test("internal trusted operations have no HTTP, header, claim or environment-switch exposure", async () => {
  const router = await readFile("apps/api/src/common-administration-routes.ts", "utf8");
  const service = await readFile("packages/common/src/organization-rbac.ts", "utf8");
  for (const forbiddenRoute of [
    "/api/v1/users",
    "/api/v1/credentials",
    "/api/v1/bootstrap",
    "/api/v1/reactivate",
    "/api/v1/organization-claims",
    "/api/v1/invitations"
  ]) assert.equal(router.includes(forbiddenRoute), false, forbiddenRoute);
  for (const untrustedAuthority of ["x-role", "x-user", "x-permission", "x-organization-role", "jwt.claim", "callerRoles"]) {
    assert.equal(router.toLowerCase().includes(untrustedAuthority), false, untrustedAuthority);
    assert.equal(service.toLowerCase().includes(untrustedAuthority), false, untrustedAuthority);
  }
  assert.equal(service.includes("process.env"), false);
  assert.match(service, /async createGlobalUser\(/);
  assert.match(service, /async establishCredential\(/);
  assert.match(service, /async createOrganization\(/);
  assert.match(service, /async provisionActiveMembership\(/);
  assert.match(service, /async bootstrapOrganization\(/);
  assert.match(service, /async reactivateOrganization\(/);
});

test("administration audit catalogue is separate from the frozen security event union", () => {
  assert.equal(ADMINISTRATION_AUDIT_EVENT_NAMES.length, 25);
  assert.equal(ADMINISTRATION_AUDIT_EVENT_NAMES.some((event) => SECURITY_AUDIT_EVENT_NAMES.includes(event)), false);
  assert.deepEqual(SECURITY_AUDIT_EVENT_NAMES, [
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
});

test("authorized offline frozen dependency preparation left lockfile and tracked dependency state unchanged", () => {
  assert.equal(process.version, "v24.19.0");
  assert.equal(execFileSync("/usr/local/bin/pnpm", ["--version"], { encoding: "utf8" }).trim(), "11.16.0");
  assert.equal(execFileSync("git", ["diff", "--name-only", "main", "--", "pnpm-lock.yaml"], { encoding: "utf8" }).trim(), "");
  assert.equal(execFileSync("git", ["check-ignore", "node_modules"], { encoding: "utf8" }).trim(), "node_modules");
});
