import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Pool } from "pg";
import {
  CommonAdministrationError,
  CommonAuthenticationError,
  CommonAuthenticationService,
  CommonOrganizationRbacService,
  validateBrowserRequestEvidence,
  validateCsrfProof,
  type RequestEvidence
} from "@platform/common";
import {
  CSRF_HEADER_NAME,
  PROBLEM_CODES_BY_STATUS,
  SESSION_COOKIE_CONTRACT,
  containsProhibitedPublicField,
  validateMembershipPatch,
  validateMembershipRoleMutation,
  validateMembershipStatus,
  validateOrganizationPatch,
  validateOrganizationStatus,
  validateOwnershipTransfer,
  validateProblemDetails,
  validateRoleCreate,
  validateRolePatch,
  validateRolePermissionMutation,
  validateRoleStatus,
  validateStaffCreate,
  validateStaffPatch,
  validateStaffStatus,
  type ProblemStatus,
  type ValidationFailure,
  type ValidationResult
} from "../../../packages/contracts/src/index.ts";
import {
  createPostgresCommonDatabase,
  type CommonAuthenticationRouter,
  type CommonAuthenticationRuntimeConfiguration
} from "./common-auth-routes.ts";

const MAXIMUM_JSON_BODY_BYTES = 64 * 1_024;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CORRELATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UUID_PATH = "([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})";
const ORGANIZATION_PATH = new RegExp(`^/api/v1/organizations/${UUID_PATH}$`);
const ORGANIZATION_STATUS_PATH = new RegExp(`^/api/v1/organizations/${UUID_PATH}/status$`);
const MEMBERSHIPS_PATH = new RegExp(`^/api/v1/organizations/${UUID_PATH}/memberships$`);
const MEMBERSHIP_PATH = new RegExp(`^/api/v1/organizations/${UUID_PATH}/memberships/${UUID_PATH}$`);
const MEMBERSHIP_STATUS_PATH = new RegExp(`^/api/v1/organizations/${UUID_PATH}/memberships/${UUID_PATH}/status$`);
const STAFF_PATH = new RegExp(`^/api/v1/organizations/${UUID_PATH}/staff$`);
const STAFF_PROFILE_PATH = new RegExp(`^/api/v1/organizations/${UUID_PATH}/staff/${UUID_PATH}$`);
const STAFF_STATUS_PATH = new RegExp(`^/api/v1/organizations/${UUID_PATH}/staff/${UUID_PATH}/status$`);
const ROLES_PATH = new RegExp(`^/api/v1/organizations/${UUID_PATH}/roles$`);
const ROLE_PATH = new RegExp(`^/api/v1/organizations/${UUID_PATH}/roles/${UUID_PATH}$`);
const ROLE_STATUS_PATH = new RegExp(`^/api/v1/organizations/${UUID_PATH}/roles/${UUID_PATH}/status$`);
const ROLE_PERMISSION_PATH = new RegExp(`^/api/v1/organizations/${UUID_PATH}/roles/${UUID_PATH}/permissions/([^/]+)$`);
const MEMBERSHIP_ROLE_PATH = new RegExp(`^/api/v1/organizations/${UUID_PATH}/memberships/${UUID_PATH}/roles/${UUID_PATH}$`);
const OWNERSHIP_TRANSFER_PATH = new RegExp(`^/api/v1/organizations/${UUID_PATH}/ownership-transfers$`);

const requestHeader = (request: IncomingMessage, name: string): string | undefined => {
  const value = request.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
};

const requestEvidence = (request: IncomingMessage): RequestEvidence => {
  const suppliedCorrelationId = requestHeader(request, "x-correlation-id");
  return {
    requestId: randomUUID(),
    correlationId: suppliedCorrelationId && CORRELATION_ID_PATTERN.test(suppliedCorrelationId)
      ? suppliedCorrelationId
      : randomUUID(),
    referenceTime: new Date(),
    source: "WEB"
  };
};

const sessionCookie = (request: IncomingMessage): string | undefined => {
  const header = requestHeader(request, "cookie");
  if (!header) return undefined;
  const matches = header.split(";").map((item) => item.trim()).flatMap((item) => {
    const separator = item.indexOf("=");
    if (separator === -1 || item.slice(0, separator) !== SESSION_COOKIE_CONTRACT.name) return [];
    return [item.slice(separator + 1)];
  });
  return matches.length === 1 && SESSION_TOKEN_PATTERN.test(matches[0] ?? "") ? matches[0] : undefined;
};

const requireSessionCookie = (request: IncomingMessage): string => {
  const token = sessionCookie(request);
  if (!token) throw new CommonAuthenticationError(401, "AUTHENTICATION_REQUIRED", "Authentication is required.");
  return token;
};

const readJson = async (request: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += value.length;
    if (total > MAXIMUM_JSON_BODY_BYTES) throw new TypeError("Request body is too large.");
    chunks.push(value);
  }
  const body = Buffer.concat(chunks).toString("utf8");
  if (body.length === 0) throw new TypeError("A JSON request body is required.");
  return JSON.parse(body) as unknown;
};

const corsHeaders = (
  request: IncomingMessage,
  allowedOrigins: ReadonlySet<string>
): Record<string, string> => {
  const origin = requestHeader(request, "origin");
  if (!origin || !allowedOrigins.has(origin)) return { vary: "Origin" };
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    vary: "Origin"
  };
};

const problemTitle = (status: ProblemStatus): string => ({
  400: "Invalid request",
  401: "Authentication required",
  403: "Access denied",
  404: "Resource not found",
  409: "State conflict",
  422: "Validation failed",
  429: "Rate limited",
  500: "Internal error"
})[status];

const writeProblem = (
  response: ServerResponse,
  status: ProblemStatus,
  code: (typeof PROBLEM_CODES_BY_STATUS)[ProblemStatus][number],
  evidence: RequestEvidence,
  instance: string,
  errors?: ValidationFailure["issues"],
  headers: Record<string, string> = {}
): void => {
  const payload = {
    type: "about:blank",
    title: problemTitle(status),
    status,
    detail: status === 500 ? "The request could not be completed." : problemTitle(status),
    instance,
    code,
    correlationId: evidence.correlationId,
    requestId: evidence.requestId,
    retryable: status === 500,
    ...(errors ? { errors } : {})
  };
  if (!validateProblemDetails(payload, status)) throw new Error("Administration Problem Details violated the public contract.");
  response.writeHead(status, {
    "content-type": "application/problem+json",
    "cache-control": "no-store",
    ...headers
  });
  response.end(JSON.stringify(payload));
};

const writeJson = (
  response: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string>
): void => {
  if (containsProhibitedPublicField(payload)) throw new Error("Administration response contains a prohibited identity or credential field.");
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers
  });
  response.end(JSON.stringify(payload));
};

const stateChangingBrowserEvidence = (
  request: IncomingMessage,
  configuration: CommonAuthenticationRuntimeConfiguration,
  evidence: RequestEvidence
): boolean => validateBrowserRequestEvidence({
  origin: requestHeader(request, "origin"),
  referer: requestHeader(request, "referer"),
  secFetchSite: requestHeader(request, "sec-fetch-site")
}, configuration.allowedOrigins) && validateCsrfProof(
  requestHeader(request, CSRF_HEADER_NAME),
  configuration.csrfSigningKey,
  evidence.referenceTime
);

const validatedBody = async <Value>(
  request: IncomingMessage,
  validate: (value: unknown) => ValidationResult<Value>,
  response: ServerResponse,
  evidence: RequestEvidence,
  path: string,
  cors: Record<string, string>
): Promise<Value | undefined> => {
  const result = validate(await readJson(request));
  if (result.valid) return result.value;
  writeProblem(response, 422, "VALIDATION_FAILED", evidence, path, result.issues, cors);
  return undefined;
};

const administrationPathCandidate = (path: string): boolean =>
  path === "/api/v1/permissions" || path.startsWith("/api/v1/organizations/");

export const createCommonAdministrationRouter = async (
  configuration: CommonAuthenticationRuntimeConfiguration
): Promise<CommonAuthenticationRouter> => {
  const pool = new Pool({ connectionString: configuration.databaseUrl, connectionTimeoutMillis: 5_000 });
  pool.on("error", () => undefined);
  const database = createPostgresCommonDatabase(pool);
  const authentication = await CommonAuthenticationService.create({
    database,
    throttleHmacKey: configuration.throttleHmacKey,
    identifierFailureLimit: configuration.identifierFailureLimit,
    sourceFailureLimit: configuration.sourceFailureLimit
  });
  const administration = new CommonOrganizationRbacService({ database });

  return {
    async handle(request, response): Promise<boolean> {
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      if (!administrationPathCandidate(path)) return false;
      const evidence = requestEvidence(request);
      const cors = corsHeaders(request, configuration.allowedOrigins);
      if (request.method === "OPTIONS") {
        const origin = requestHeader(request, "origin");
        if (!origin || !configuration.allowedOrigins.has(origin)) {
          writeProblem(response, 400, "INVALID_REQUEST", evidence, path, undefined, cors);
          return true;
        }
        response.writeHead(204, {
          "cache-control": "no-store",
          ...cors,
          "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
          "access-control-allow-headers": "Content-Type, X-CSRF-Token, X-Correlation-ID",
          "access-control-max-age": "600"
        });
        response.end();
        return true;
      }

      try {
        if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method ?? "") && !stateChangingBrowserEvidence(request, configuration, evidence)) {
          writeProblem(response, 400, "INVALID_REQUEST", evidence, path, undefined, cors);
          return true;
        }
        const context = await authentication.tenantContext(requireSessionCookie(request), evidence);

        if (request.method === "GET" && path === "/api/v1/permissions") {
          writeJson(response, 200, await administration.listPermissions(context), cors);
          return true;
        }

        let match = path.match(ORGANIZATION_PATH);
        if (match && request.method === "GET") {
          writeJson(response, 200, await administration.getOrganization(context, match[1] as string), cors);
          return true;
        }
        if (match && request.method === "PATCH") {
          const body = await validatedBody(request, validateOrganizationPatch, response, evidence, path, cors);
          if (body) writeJson(response, 200, await administration.patchOrganization(context, match[1] as string, body), cors);
          return true;
        }

        match = path.match(ORGANIZATION_STATUS_PATH);
        if (match && request.method === "PUT") {
          const body = await validatedBody(request, validateOrganizationStatus, response, evidence, path, cors);
          if (body) writeJson(response, 200, await administration.changeOrganizationStatus(context, match[1] as string, body), cors);
          return true;
        }

        match = path.match(MEMBERSHIPS_PATH);
        if (match && request.method === "GET") {
          writeJson(response, 200, await administration.listMemberships(context, match[1] as string), cors);
          return true;
        }

        match = path.match(MEMBERSHIP_PATH);
        if (match && request.method === "GET") {
          writeJson(response, 200, await administration.getMembership(context, match[1] as string, match[2] as string), cors);
          return true;
        }
        if (match && request.method === "PATCH") {
          const body = await validatedBody(request, validateMembershipPatch, response, evidence, path, cors);
          if (body) writeJson(response, 200, await administration.patchMembership(context, match[1] as string, match[2] as string, body), cors);
          return true;
        }

        match = path.match(MEMBERSHIP_STATUS_PATH);
        if (match && request.method === "PUT") {
          const body = await validatedBody(request, validateMembershipStatus, response, evidence, path, cors);
          if (body) writeJson(response, 200, await administration.changeMembershipStatus(context, match[1] as string, match[2] as string, body), cors);
          return true;
        }

        match = path.match(STAFF_PATH);
        if (match && request.method === "GET") {
          writeJson(response, 200, await administration.listStaff(context, match[1] as string), cors);
          return true;
        }
        if (match && request.method === "POST") {
          const body = await validatedBody(request, validateStaffCreate, response, evidence, path, cors);
          if (body) writeJson(response, 201, await administration.createStaff(context, match[1] as string, body), cors);
          return true;
        }

        match = path.match(STAFF_PROFILE_PATH);
        if (match && request.method === "GET") {
          writeJson(response, 200, await administration.getStaff(context, match[1] as string, match[2] as string), cors);
          return true;
        }
        if (match && request.method === "PATCH") {
          const body = await validatedBody(request, validateStaffPatch, response, evidence, path, cors);
          if (body) writeJson(response, 200, await administration.patchStaff(context, match[1] as string, match[2] as string, body), cors);
          return true;
        }

        match = path.match(STAFF_STATUS_PATH);
        if (match && request.method === "PUT") {
          const body = await validatedBody(request, validateStaffStatus, response, evidence, path, cors);
          if (body) writeJson(response, 200, await administration.changeStaffStatus(context, match[1] as string, match[2] as string, body), cors);
          return true;
        }

        match = path.match(ROLES_PATH);
        if (match && request.method === "GET") {
          writeJson(response, 200, await administration.listRoles(context, match[1] as string), cors);
          return true;
        }
        if (match && request.method === "POST") {
          const body = await validatedBody(request, validateRoleCreate, response, evidence, path, cors);
          if (body) writeJson(response, 201, await administration.createRole(context, match[1] as string, body), cors);
          return true;
        }

        match = path.match(ROLE_PATH);
        if (match && request.method === "GET") {
          writeJson(response, 200, await administration.getRole(context, match[1] as string, match[2] as string), cors);
          return true;
        }
        if (match && request.method === "PATCH") {
          const body = await validatedBody(request, validateRolePatch, response, evidence, path, cors);
          if (body) writeJson(response, 200, await administration.patchRole(context, match[1] as string, match[2] as string, body), cors);
          return true;
        }

        match = path.match(ROLE_STATUS_PATH);
        if (match && request.method === "PUT") {
          const body = await validatedBody(request, validateRoleStatus, response, evidence, path, cors);
          if (body) writeJson(response, 200, await administration.changeRoleStatus(context, match[1] as string, match[2] as string, body), cors);
          return true;
        }

        match = path.match(ROLE_PERMISSION_PATH);
        if (match && (request.method === "PUT" || request.method === "DELETE")) {
          const body = await validatedBody(request, validateRolePermissionMutation, response, evidence, path, cors);
          if (body) writeJson(response, 200, await administration.mutateRolePermission(context, match[1] as string, match[2] as string, decodeURIComponent(match[3] as string), body, request.method === "PUT" ? "ASSIGN" : "REMOVE"), cors);
          return true;
        }

        match = path.match(MEMBERSHIP_ROLE_PATH);
        if (match && (request.method === "PUT" || request.method === "DELETE")) {
          const body = await validatedBody(request, validateMembershipRoleMutation, response, evidence, path, cors);
          if (body) writeJson(response, 200, await administration.mutateMembershipRole(context, match[1] as string, match[2] as string, match[3] as string, body, request.method === "PUT" ? "ASSIGN" : "REMOVE"), cors);
          return true;
        }

        match = path.match(OWNERSHIP_TRANSFER_PATH);
        if (match && request.method === "POST") {
          const body = await validatedBody(request, validateOwnershipTransfer, response, evidence, path, cors);
          if (body) writeJson(response, 200, await administration.transferOwnership(context, match[1] as string, body), cors);
          return true;
        }

        writeProblem(response, 404, "RESOURCE_NOT_FOUND", evidence, path, undefined, cors);
        return true;
      } catch (error) {
        if (error instanceof CommonAuthenticationError || error instanceof CommonAdministrationError) {
          writeProblem(response, error.status, error.code, evidence, path, undefined, cors);
          return true;
        }
        if (error instanceof SyntaxError || error instanceof TypeError || error instanceof URIError) {
          writeProblem(response, 400, "INVALID_REQUEST", evidence, path, undefined, cors);
          return true;
        }
        writeProblem(response, 500, "INTERNAL_ERROR", evidence, path, undefined, cors);
        return true;
      }
    },
    async close(): Promise<void> {
      await pool.end();
    }
  };
};
