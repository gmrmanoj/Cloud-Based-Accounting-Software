import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Pool, type PoolClient } from "pg";
import {
  CommonAuthenticationError,
  CommonAuthenticationService,
  issueCsrfProof,
  parseAllowedOrigins,
  parseTrustedProxyAddresses,
  resolveAuthenticationSource,
  validateBrowserRequestEvidence,
  validateCsrfProof,
  type CommonDatabase,
  type CommonDatabaseTransaction,
  type RequestEvidence
} from "@platform/common";
import {
  CSRF_HEADER_NAME,
  PROBLEM_CODES_BY_STATUS,
  SESSION_COOKIE_CONTRACT,
  validateOrganizationSelection,
  validateProblemDetails,
  validateSignInRequest,
  type AuthenticatedPrincipal,
  type ProblemStatus
} from "../../../packages/contracts/src/index.ts";

const MAXIMUM_JSON_BODY_BYTES = 64 * 1_024;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CORRELATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const LOCAL_ONLY_DUMMY_KEYS = new Set([
  "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
  "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI"
]);

export interface CommonAuthenticationRuntimeConfiguration {
  environment: string;
  databaseUrl: string;
  csrfSigningKey: Buffer;
  throttleHmacKey: Buffer;
  allowedOrigins: ReadonlySet<string>;
  trustedProxyAddresses: ReadonlySet<string>;
  secureCookie: boolean;
  identifierFailureLimit: number;
  sourceFailureLimit: number;
}

export interface CommonAuthenticationRouter {
  handle(request: IncomingMessage, response: ServerResponse): Promise<boolean>;
  close(): Promise<void>;
}

const required = (environment: NodeJS.ProcessEnv, name: string): string => {
  const value = environment[name]?.trim();
  if (!value) throw new Error(`Missing required Common authentication configuration: ${name}.`);
  return value;
};

const signingKey = (environment: NodeJS.ProcessEnv, name: string): Buffer => {
  const raw = required(environment, name);
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error(`Invalid Common authentication configuration: ${name}.`);
  const value = Buffer.from(raw, "base64url");
  if (value.length < 32 || value.toString("base64url") !== raw) {
    throw new Error(`Common authentication configuration ${name} must be canonical base64url with at least 256 bits.`);
  }
  return value;
};

const positiveInteger = (environment: NodeJS.ProcessEnv, name: string, fallback: number): number => {
  const raw = environment[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Common authentication configuration ${name} cannot disable throttling.`);
  }
  return value;
};

export const readCommonAuthenticationConfiguration = (
  databaseUrl: string,
  environment: NodeJS.ProcessEnv = process.env
): CommonAuthenticationRuntimeConfiguration => {
  const appEnvironment = required(environment, "APP_ENV");
  const secureCookieSetting = environment.AUTH_SESSION_COOKIE_SECURE?.trim() ?? "false";
  if (!["true", "false"].includes(secureCookieSetting)) {
    throw new Error("AUTH_SESSION_COOKIE_SECURE must be either true or false.");
  }
  const csrfKeyText = required(environment, "AUTH_CSRF_SIGNING_KEY");
  const throttleKeyText = required(environment, "AUTH_THROTTLE_HMAC_KEY");
  const allowedOrigins = parseAllowedOrigins(required(environment, "AUTH_ALLOWED_ORIGINS"));
  const secureCookie = secureCookieSetting === "true" || appEnvironment === "production";
  if (appEnvironment === "production" && !secureCookie) {
    throw new Error("Production Common authentication requires Secure session cookies.");
  }
  if (appEnvironment === "production") {
    if (LOCAL_ONLY_DUMMY_KEYS.has(csrfKeyText) || LOCAL_ONLY_DUMMY_KEYS.has(throttleKeyText)) {
      throw new Error("Production Common authentication rejects repository-local dummy signing keys.");
    }
    if ([...allowedOrigins].some((origin) => !origin.startsWith("https://"))) {
      throw new Error("Production Common authentication requires exact HTTPS origins.");
    }
  }
  return {
    environment: appEnvironment,
    databaseUrl,
    csrfSigningKey: signingKey(environment, "AUTH_CSRF_SIGNING_KEY"),
    throttleHmacKey: signingKey(environment, "AUTH_THROTTLE_HMAC_KEY"),
    allowedOrigins,
    trustedProxyAddresses: parseTrustedProxyAddresses(environment.AUTH_TRUSTED_PROXY_ADDRESSES?.trim() ?? ""),
    secureCookie,
    identifierFailureLimit: positiveInteger(environment, "AUTH_IDENTIFIER_FAILURE_LIMIT", 10),
    sourceFailureLimit: positiveInteger(environment, "AUTH_SOURCE_FAILURE_LIMIT", 50)
  };
};

const databaseQuery = async <Row extends Record<string, unknown>>(
  client: Pool | PoolClient,
  statement: string,
  parameters: readonly unknown[] = []
) => {
  const result = await client.query<Row>(statement, [...parameters]);
  return { rows: result.rows, rowCount: result.rowCount ?? 0 };
};

export const createPostgresCommonDatabase = (pool: Pool): CommonDatabase => ({
  query: (statement, parameters) => databaseQuery(pool, statement, parameters),
  async transaction<Result>(operation: (transaction: CommonDatabaseTransaction) => Promise<Result>): Promise<Result> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await operation({
        query: (statement, parameters) => databaseQuery(client, statement, parameters)
      });
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
});

const requestHeader = (request: IncomingMessage, name: string): string | undefined => {
  const value = request.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
};

const requestEvidence = (request: IncomingMessage): RequestEvidence => {
  const suppliedCorrelationId = requestHeader(request, "x-correlation-id");
  const correlationId = suppliedCorrelationId && CORRELATION_ID_PATTERN.test(suppliedCorrelationId)
    ? suppliedCorrelationId
    : randomUUID();
  return {
    requestId: randomUUID(),
    correlationId,
    referenceTime: new Date(),
    source: "WEB"
  };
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

const sessionCookie = (request: IncomingMessage): string | undefined => {
  const header = requestHeader(request, "cookie");
  if (!header) return undefined;
  const values = header.split(";").map((item) => item.trim()).filter(Boolean);
  const matches = values.flatMap((item) => {
    const separator = item.indexOf("=");
    if (separator === -1 || item.slice(0, separator) !== SESSION_COOKIE_CONTRACT.name) return [];
    return [item.slice(separator + 1)];
  });
  return matches.length === 1 && SESSION_TOKEN_PATTERN.test(matches[0] ?? "") ? matches[0] : undefined;
};

const setCookieValue = (token: string, secure: boolean): string => [
  `${SESSION_COOKIE_CONTRACT.name}=${token}`,
  "Path=/",
  "HttpOnly",
  "SameSite=Lax",
  "Max-Age=1800",
  secure ? "Secure" : undefined
].filter(Boolean).join("; ");

const clearCookieValue = (secure: boolean): string => [
  `${SESSION_COOKIE_CONTRACT.name}=`,
  "Path=/",
  "HttpOnly",
  "SameSite=Lax",
  "Max-Age=0",
  "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
  secure ? "Secure" : undefined
].filter(Boolean).join("; ");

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

const writeNoContent = (
  response: ServerResponse,
  headers: Record<string, string> = {}
): void => {
  response.writeHead(204, { "cache-control": "no-store", ...headers });
  response.end();
};

const writeJson = (
  response: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {}
): void => {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers
  });
  response.end(JSON.stringify(payload));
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
  retryAfterSeconds?: number,
  errors?: { code: string; field: string; message: string }[],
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
    retryable: status === 429 || status === 500,
    ...(errors ? { errors } : {})
  };
  if (!validateProblemDetails(payload, status)) throw new Error("Runtime Problem Details violated the frozen contract.");
  response.writeHead(status, {
    "content-type": "application/problem+json",
    "cache-control": "no-store",
    ...(retryAfterSeconds ? { "retry-after": String(retryAfterSeconds) } : {}),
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

const bootstrapBrowserEvidence = (
  request: IncomingMessage,
  configuration: CommonAuthenticationRuntimeConfiguration
): boolean => validateBrowserRequestEvidence({
  origin: requestHeader(request, "origin"),
  referer: requestHeader(request, "referer"),
  secFetchSite: requestHeader(request, "sec-fetch-site")
}, configuration.allowedOrigins);

const requireSessionCookie = (request: IncomingMessage): string => {
  const token = sessionCookie(request);
  if (!token) throw new CommonAuthenticationError(401, "AUTHENTICATION_REQUIRED", "Authentication is required.");
  return token;
};

const uniqueOrganizations = (principal: AuthenticatedPrincipal) => [
  ...new Map(principal.eligibleMemberships.map((membership) => [
    membership.organization.id,
    membership.organization
  ])).values()
];

export const createCommonAuthenticationRouter = async (
  configuration: CommonAuthenticationRuntimeConfiguration
): Promise<CommonAuthenticationRouter> => {
  const pool = new Pool({ connectionString: configuration.databaseUrl, connectionTimeoutMillis: 5_000 });
  pool.on("error", () => undefined);
  const service = await CommonAuthenticationService.create({
    database: createPostgresCommonDatabase(pool),
    throttleHmacKey: configuration.throttleHmacKey,
    identifierFailureLimit: configuration.identifierFailureLimit,
    sourceFailureLimit: configuration.sourceFailureLimit
  });

  return {
    async handle(request, response): Promise<boolean> {
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      if (!path.startsWith("/api/v1/auth/") && !["/api/v1/organizations", "/api/v1/memberships"].includes(path)) {
        return false;
      }
      const evidence = requestEvidence(request);
      const cors = corsHeaders(request, configuration.allowedOrigins);
      if (request.method === "OPTIONS") {
        const origin = requestHeader(request, "origin");
        if (!origin || !configuration.allowedOrigins.has(origin)) {
          writeProblem(response, 400, "INVALID_REQUEST", evidence, path, undefined, undefined, cors);
          return true;
        }
        writeNoContent(response, {
          ...cors,
          "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
          "access-control-allow-headers": "Content-Type, X-CSRF-Token, X-Correlation-ID",
          "access-control-max-age": "600"
        });
        return true;
      }

      try {
        if (request.method === "GET" && path === "/api/v1/auth/csrf") {
          if (!bootstrapBrowserEvidence(request, configuration)) {
            writeProblem(response, 400, "INVALID_REQUEST", evidence, path, undefined, undefined, cors);
            return true;
          }
          writeNoContent(response, {
            ...cors,
            [CSRF_HEADER_NAME]: issueCsrfProof({
              signingKey: configuration.csrfSigningKey,
              referenceTime: evidence.referenceTime
            })
          });
          return true;
        }

        const stateChanging = request.method === "POST" || request.method === "PUT";
        if (stateChanging && !stateChangingBrowserEvidence(request, configuration, evidence)) {
          writeProblem(response, 400, "INVALID_REQUEST", evidence, path, undefined, undefined, cors);
          return true;
        }

        if (request.method === "POST" && path === "/api/v1/auth/sign-in") {
          const validation = validateSignInRequest(await readJson(request));
          if (!validation.valid) {
            writeProblem(response, 422, "VALIDATION_FAILED", evidence, path, undefined, validation.issues, cors);
            return true;
          }
          const sourceAddress = resolveAuthenticationSource(
            request.socket.remoteAddress,
            requestHeader(request, "x-forwarded-for"),
            configuration.trustedProxyAddresses
          );
          const authenticated = await service.signIn({
            credentials: validation.value,
            sourceAddress,
            evidence
          });
          writeJson(response, 200, authenticated.principal, {
            ...cors,
            "set-cookie": setCookieValue(authenticated.sessionToken, configuration.secureCookie)
          });
          return true;
        }

        if (request.method === "POST" && path === "/api/v1/auth/sign-out") {
          await service.signOut(sessionCookie(request), evidence);
          writeNoContent(response, {
            ...cors,
            "set-cookie": clearCookieValue(configuration.secureCookie)
          });
          return true;
        }

        if (request.method === "GET" && path === "/api/v1/auth/session") {
          writeJson(response, 200, await service.currentPrincipal(requireSessionCookie(request), evidence), cors);
          return true;
        }

        if (request.method === "POST" && path === "/api/v1/auth/session/renew") {
          const renewed = await service.renewSession(requireSessionCookie(request), evidence);
          writeJson(response, 200, renewed.principal, {
            ...cors,
            "set-cookie": setCookieValue(String(renewed.sessionToken), configuration.secureCookie)
          });
          return true;
        }

        if (request.method === "PUT" && path === "/api/v1/auth/active-organization") {
          const validation = validateOrganizationSelection(await readJson(request));
          if (!validation.valid) {
            writeProblem(response, 422, "VALIDATION_FAILED", evidence, path, undefined, validation.issues, cors);
            return true;
          }
          const selected = await service.selectActiveOrganization(
            requireSessionCookie(request),
            validation.value.organizationId,
            evidence
          );
          writeJson(response, 200, selected.principal, {
            ...cors,
            "set-cookie": setCookieValue(String(selected.sessionToken), configuration.secureCookie)
          });
          return true;
        }

        if (request.method === "GET" && path === "/api/v1/organizations") {
          const principal = await service.currentPrincipal(requireSessionCookie(request), evidence);
          writeJson(response, 200, uniqueOrganizations(principal), cors);
          return true;
        }

        if (request.method === "GET" && path === "/api/v1/memberships") {
          const principal = await service.currentPrincipal(requireSessionCookie(request), evidence);
          writeJson(response, 200, principal.eligibleMemberships, cors);
          return true;
        }

        writeProblem(response, 404, "RESOURCE_NOT_FOUND", evidence, path, undefined, undefined, cors);
        return true;
      } catch (error) {
        if (error instanceof CommonAuthenticationError) {
          writeProblem(
            response,
            error.status,
            error.code,
            evidence,
            path,
            error.retryAfterSeconds,
            undefined,
            cors
          );
          return true;
        }
        if (error instanceof SyntaxError || error instanceof TypeError) {
          writeProblem(response, 400, "INVALID_REQUEST", evidence, path, undefined, undefined, cors);
          return true;
        }
        writeProblem(response, 500, "INTERNAL_ERROR", evidence, path, undefined, undefined, cors);
        return true;
      }
    },
    async close(): Promise<void> {
      await pool.end();
    }
  };
};
