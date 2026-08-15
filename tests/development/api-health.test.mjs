import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";

const command = process.execPath;

test("API liveness is independent of unavailable dependencies and readiness is safe", async () => {
  const child = spawn(command, ["--experimental-strip-types", "apps/api/src/server.ts"], {
    env: {
      ...process.env,
      APP_ENV: "test",
      APP_HOST: "127.0.0.1",
      APP_PORT: "0",
      DATABASE_URL: "postgresql://test:test@127.0.0.1:1/test",
      AUTH_CSRF_SIGNING_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      AUTH_THROTTLE_HMAC_KEY: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
      AUTH_ALLOWED_ORIGINS: "https://app.example.test",
      AUTH_TRUSTED_PROXY_ADDRESSES: "127.0.0.1",
      AUTH_SESSION_COOKIE_SECURE: "false",
      OBJECT_STORAGE_ENDPOINT: "http://127.0.0.1:1",
      OBJECT_STORAGE_BUCKET: "test-bucket",
      OBJECT_STORAGE_REGION: "us-east-1",
      OBJECT_STORAGE_ACCESS_KEY: "test-access",
      OBJECT_STORAGE_SECRET_KEY: "test-secret",
      OBJECT_STORAGE_FORCE_PATH_STYLE: "true"
    },
    stdio: ["ignore", "pipe", "ignore"]
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("API test server did not report an ephemeral port.")), 5_000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        const match = /listening on port (\d+)/i.exec(chunk);
        if (match) { clearTimeout(timer); resolve(Number(match[1])); }
      });
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("close", (code) => { clearTimeout(timer); reject(new Error(`API test server exited before listening (${code}).`)); });
    });
    const root = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(root.status, 200);
    assert.deepEqual(await root.json(), { service: "cloud-accounting-api", environment: "test" });
    const live = await fetch(`http://127.0.0.1:${port}/api/v1/health/live`);
    assert.equal(live.status, 200);
    assert.deepEqual(await live.json(), { status: "ok" });
    const ready = await fetch(`http://127.0.0.1:${port}/api/v1/health/ready`);
    assert.equal(ready.status, 503);
    assert.deepEqual(await ready.json(), { status: "not_ready" });
  } finally {
    child.kill("SIGTERM");
    await Promise.race([
      closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("API test server did not stop after SIGTERM.")), 5_000))
    ]);
  }
});
