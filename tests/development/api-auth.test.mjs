import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { readCommonAuthenticationConfiguration } from "../../apps/api/src/common-auth-routes.ts";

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

const startServer = async () => {
  const child = spawn(process.execPath, ["--experimental-strip-types", "apps/api/src/server.ts"], {
    env: serverEnvironment,
    stdio: ["ignore", "pipe", "pipe"]
  });
  const stderr = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Authentication API did not start: ${stderr.join("")}`)), 8_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      const match = /listening on port (\d+)/i.exec(chunk);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
    child.once("error", reject);
    child.once("close", (code) => reject(new Error(`Authentication API exited before listening (${code}): ${stderr.join("")}`)));
  });
  return {
    child,
    root: `http://127.0.0.1:${port}`,
    async close() {
      const closed = new Promise((resolve) => child.once("close", resolve));
      child.kill("SIGTERM");
      await Promise.race([
        closed,
        new Promise((_, reject) => setTimeout(() => reject(new Error("Authentication API did not stop.")), 5_000))
      ]);
    }
  };
};

const browserHeaders = {
  origin: "https://app.example.test",
  "sec-fetch-site": "same-origin"
};

test("production authentication configuration rejects missing, dummy, insecure and disabled controls", () => {
  const base = {
    APP_ENV: "production",
    AUTH_CSRF_SIGNING_KEY: "AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM",
    AUTH_THROTTLE_HMAC_KEY: "BAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ",
    AUTH_ALLOWED_ORIGINS: "https://app.example.test",
    AUTH_SESSION_COOKIE_SECURE: "true",
    AUTH_IDENTIFIER_FAILURE_LIMIT: "10",
    AUTH_SOURCE_FAILURE_LIMIT: "50"
  };
  assert.doesNotThrow(() => readCommonAuthenticationConfiguration("postgresql://example.invalid/db", base));
  assert.throws(() => readCommonAuthenticationConfiguration("postgresql://example.invalid/db", {
    ...base,
    AUTH_CSRF_SIGNING_KEY: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE"
  }), /dummy signing keys/);
  assert.throws(() => readCommonAuthenticationConfiguration("postgresql://example.invalid/db", {
    ...base,
    AUTH_ALLOWED_ORIGINS: "http://app.example.test"
  }), /exact HTTPS origins/);
  assert.throws(() => readCommonAuthenticationConfiguration("postgresql://example.invalid/db", {
    ...base,
    AUTH_SOURCE_FAILURE_LIMIT: "0"
  }), /cannot disable throttling/);
  assert.throws(() => readCommonAuthenticationConfiguration("postgresql://example.invalid/db", {
    ...base,
    AUTH_SESSION_COOKIE_SECURE: "sometimes"
  }), /either true or false/);
  assert.throws(() => readCommonAuthenticationConfiguration("postgresql://example.invalid/db", {
    ...base,
    AUTH_CSRF_SIGNING_KEY: undefined
  }), /Missing required/);
});

test("CSRF bootstrap is header-only, same-origin, random and no-store", async () => {
  const server = await startServer();
  try {
    const first = await fetch(`${server.root}/api/v1/auth/csrf`, { headers: browserHeaders });
    const second = await fetch(`${server.root}/api/v1/auth/csrf`, { headers: browserHeaders });
    assert.equal(first.status, 204);
    assert.equal(first.headers.get("cache-control"), "no-store");
    assert.equal(first.headers.get("access-control-allow-origin"), "https://app.example.test");
    assert.equal(first.headers.get("access-control-allow-credentials"), "true");
    const firstProof = first.headers.get("x-csrf-token");
    const secondProof = second.headers.get("x-csrf-token");
    assert.match(firstProof, /^v1\.\d+\.\d+\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/);
    assert.notEqual(firstProof, secondProof);
    assert.equal(await first.text(), "");

    const crossSite = await fetch(`${server.root}/api/v1/auth/csrf`, {
      headers: { origin: "https://app.example.test", "sec-fetch-site": "cross-site" }
    });
    assert.equal(crossSite.status, 400);
    assert.equal(crossSite.headers.get("content-type"), "application/problem+json");
  } finally {
    await server.close();
  }
});

test("sign-out rejects missing CSRF before database access", async () => {
  const server = await startServer();
  try {
    const missingProof = await fetch(`${server.root}/api/v1/auth/sign-out`, {
      method: "POST",
      headers: browserHeaders
    });
    assert.equal(missingProof.status, 400);
  } finally {
    await server.close();
  }
});

test("protected routes require the opaque cookie while malformed input fails before database access", async () => {
  const server = await startServer();
  try {
    const principal = await fetch(`${server.root}/api/v1/auth/session`, { headers: browserHeaders });
    assert.equal(principal.status, 401);
    assert.equal((await principal.json()).code, "AUTHENTICATION_REQUIRED");

    const bootstrap = await fetch(`${server.root}/api/v1/auth/csrf`, { headers: browserHeaders });
    const malformed = await fetch(`${server.root}/api/v1/auth/sign-in`, {
      method: "POST",
      headers: {
        ...browserHeaders,
        "x-csrf-token": bootstrap.headers.get("x-csrf-token"),
        "content-type": "application/json"
      },
      body: JSON.stringify({ loginIdentifier: "", password: "", organizationId: "not-allowed" })
    });
    assert.equal(malformed.status, 422);
    assert.equal((await malformed.json()).code, "VALIDATION_FAILED");

    const preflight = await fetch(`${server.root}/api/v1/auth/sign-in`, {
      method: "OPTIONS",
      headers: {
        origin: "https://app.example.test",
        "access-control-request-method": "POST",
        "access-control-request-headers": "Content-Type, X-CSRF-Token"
      }
    });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get("access-control-allow-headers"), /X-CSRF-Token/i);
  } finally {
    await server.close();
  }
});
