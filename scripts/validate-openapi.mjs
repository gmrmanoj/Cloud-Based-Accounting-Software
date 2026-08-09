import { readFile } from "node:fs/promises";
const api = JSON.parse(await readFile("openapi/v1/platform.openapi.json", "utf8"));
if (api.openapi !== "3.1.0" || api.servers?.[0]?.url !== "/api/v1") throw new Error("OpenAPI version/base path is invalid.");
for (const path of ["/auth/session", "/clients", "/documents", "/portal/uploads", "/tasks", "/voucher-drafts", "/opening-balance-batches", "/fair-value-measurements", "/capture-batches", "/sync"]) if (!api.paths[path]) throw new Error(`Missing required API path: ${path}`);
for (const schema of ["OpaqueId", "UtcTimestamp", "BusinessDate", "DecimalAmount", "ApiError", "Page", "RequestContext", "SyncEnvelope", "DomainEvent", "AuditEvent", "PermissionKey"]) if (!api.components.schemas[schema]) throw new Error(`Missing required API schema: ${schema}`);

