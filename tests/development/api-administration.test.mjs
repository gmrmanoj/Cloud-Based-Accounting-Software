import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";

const organizationId = "018f47a2-9b31-7cc0-8c13-000000000002";
const membershipId = "018f47a2-9b31-7cc0-8c13-000000000003";
const staffId = "018f47a2-9b31-7cc0-8c13-000000000004";
const roleId = "018f47a2-9b31-7cc0-8c13-000000000005";
const serverEnvironment = {
  ...process.env,
  APP_ENV: "test",
  APP_HOST: "127.0.0.1",
  APP_PORT: "0",
  DATABASE_URL: "postgresql://test:test@127.0.0.1:1/test",
  AUTH_CSRF_SIGNING_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  AUTH_THROTTLE_HMAC_KEY: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
  AUTH_ALLOWED_ORIGINS: "https://app.example.test",
  AUTH_TRUSTED_PROXY_ADDRESSES: "127.0.0.1",
  AUTH_SESSION_COOKIE_SECURE: "true",
  OBJECT_STORAGE_ENDPOINT: "http://127.0.0.1:1",
  OBJECT_STORAGE_BUCKET: "test-bucket",
  OBJECT_STORAGE_REGION: "us-east-1",
  OBJECT_STORAGE_ACCESS_KEY: "test-access",
  OBJECT_STORAGE_SECRET_KEY: "test-secret",
  OBJECT_STORAGE_FORCE_PATH_STYLE: "true"
};
const browserHeaders = { origin: "https://app.example.test", "sec-fetch-site": "same-origin" };

const startServer = async () => {
  const child = spawn(process.execPath, ["--experimental-strip-types", "apps/api/src/server.ts"], {
    env: serverEnvironment,
    stdio: ["ignore", "pipe", "pipe"]
  });
  const errors = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => errors.push(chunk));
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Administration API did not start: ${errors.join("")}`)), 8_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      const match = /listening on port (\d+)/i.exec(chunk);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.once("error", reject);
    child.once("close", (code) => reject(new Error(`Administration API exited before listening (${code}): ${errors.join("")}`)));
  });
  return {
    root: `http://127.0.0.1:${port}`,
    async close() {
      const closed = new Promise((resolve) => child.once("close", resolve));
      child.kill("SIGTERM");
      await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error("Administration API did not stop.")), 5_000))]);
    }
  };
};

test("all WP-002 protected reads require the opaque WP-001 session before database access", async () => {
  const server = await startServer();
  try {
    for (const path of [
      "/api/v1/permissions",
      `/api/v1/organizations/${organizationId}`,
      `/api/v1/organizations/${organizationId}/memberships`,
      `/api/v1/organizations/${organizationId}/memberships/${membershipId}`,
      `/api/v1/organizations/${organizationId}/staff`,
      `/api/v1/organizations/${organizationId}/staff/${staffId}`,
      `/api/v1/organizations/${organizationId}/roles`,
      `/api/v1/organizations/${organizationId}/roles/${roleId}`
    ]) {
      const response = await fetch(`${server.root}${path}`, { headers: browserHeaders });
      assert.equal(response.status, 401, path);
      const problem = await response.json();
      assert.equal(problem.code, "AUTHENTICATION_REQUIRED", path);
      assert.equal(JSON.stringify(problem).match(/email|username|credential|password|token|cookie|secret/i), null, path);
    }
  } finally {
    await server.close();
  }
});

test("every WP-002 state-changing method rejects missing CSRF before session or database access", async () => {
  const server = await startServer();
  try {
    const requests = [
      ["PATCH", `/api/v1/organizations/${organizationId}`],
      ["PUT", `/api/v1/organizations/${organizationId}/status`],
      ["PATCH", `/api/v1/organizations/${organizationId}/memberships/${membershipId}`],
      ["PUT", `/api/v1/organizations/${organizationId}/memberships/${membershipId}/status`],
      ["POST", `/api/v1/organizations/${organizationId}/staff`],
      ["PATCH", `/api/v1/organizations/${organizationId}/staff/${staffId}`],
      ["PUT", `/api/v1/organizations/${organizationId}/staff/${staffId}/status`],
      ["POST", `/api/v1/organizations/${organizationId}/roles`],
      ["PATCH", `/api/v1/organizations/${organizationId}/roles/${roleId}`],
      ["PUT", `/api/v1/organizations/${organizationId}/roles/${roleId}/status`],
      ["PUT", `/api/v1/organizations/${organizationId}/roles/${roleId}/permissions/common.staff.read`],
      ["DELETE", `/api/v1/organizations/${organizationId}/roles/${roleId}/permissions/common.staff.read`],
      ["PUT", `/api/v1/organizations/${organizationId}/memberships/${membershipId}/roles/${roleId}`],
      ["DELETE", `/api/v1/organizations/${organizationId}/memberships/${membershipId}/roles/${roleId}`],
      ["POST", `/api/v1/organizations/${organizationId}/ownership-transfers`]
    ];
    for (const [method, path] of requests) {
      const response = await fetch(`${server.root}${path}`, {
        method,
        headers: { ...browserHeaders, "content-type": "application/json" },
        body: "{}"
      });
      assert.equal(response.status, 400, `${method} ${path}`);
      assert.equal((await response.json()).code, "INVALID_REQUEST", `${method} ${path}`);
    }
  } finally {
    await server.close();
  }
});

test("runtime composition contains no public global-user, credential, membership-create, bootstrap or reactivation route", async () => {
  const source = await readFile("apps/api/src/common-administration-routes.ts", "utf8");
  for (const forbidden of [
    "/api/v1/users/",
    "/api/v1/credentials",
    "/memberships/create",
    "/memberships/provision",
    "/bootstrap",
    "/reactivate",
    "/claims",
    "/invitations"
  ]) assert.equal(source.includes(forbidden), false, forbidden);
  assert.equal(/requestHeader\(request,\s*["'](?:x-role|x-user|x-permission)/i.test(source), false);
  assert.equal(source.includes("process.env"), false);
});

test("administration preflight advertises PATCH and DELETE with CSRF", async () => {
  const server = await startServer();
  try {
    const response = await fetch(`${server.root}/api/v1/organizations/${organizationId}/roles/${roleId}`, {
      method: "OPTIONS",
      headers: {
        origin: "https://app.example.test",
        "access-control-request-method": "PATCH",
        "access-control-request-headers": "Content-Type, X-CSRF-Token"
      }
    });
    assert.equal(response.status, 204);
    assert.match(response.headers.get("access-control-allow-methods"), /PATCH/);
    assert.match(response.headers.get("access-control-allow-methods"), /DELETE/);
    assert.match(response.headers.get("access-control-allow-headers"), /X-CSRF-Token/i);
  } finally {
    await server.close();
  }
});
