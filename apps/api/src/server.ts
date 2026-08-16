import { createServer } from "node:http";
import { apiBasePath } from "./index.ts";
import { createReadinessProbe, readServerConfiguration } from "./health.ts";
import {
  createCommonAuthenticationRouter,
  readCommonAuthenticationConfiguration
} from "./common-auth-routes.ts";
import { createCommonAdministrationRouter } from "./common-administration-routes.ts";

const configuration = readServerConfiguration();
const readiness = createReadinessProbe(configuration);
const commonConfiguration = readCommonAuthenticationConfiguration(configuration.databaseUrl);
const authentication = await createCommonAuthenticationRouter(commonConfiguration);
const administration = await createCommonAdministrationRouter(commonConfiguration);

const sendJson = (response: import("node:http").ServerResponse, statusCode: number, payload: Record<string, string>) => {
  response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(payload));
};

const server = createServer(async (request, response) => {
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  if (await authentication.handle(request, response)) return;
  if (await administration.handle(request, response)) return;
  if (request.method !== "GET") return sendJson(response, 405, { error: "method_not_allowed" });
  if (path === "/") return sendJson(response, 200, { service: "cloud-accounting-api", environment: configuration.environment });
  if (path === `${apiBasePath}/health/live`) return sendJson(response, 200, { status: "ok" });
  if (path === `${apiBasePath}/health/ready`) {
    try {
      await readiness.check();
      return sendJson(response, 200, { status: "ready" });
    } catch {
      return sendJson(response, 503, { status: "not_ready" });
    }
  }
  return sendJson(response, 404, { error: "not_found" });
});

const shutdown = async () => {
  server.close();
  await authentication.close();
  await administration.close();
  await readiness.close();
};

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
server.listen(configuration.port, configuration.host, () => {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : configuration.port;
  console.log(`Cloud Accounting API listening on port ${port}.`);
});
