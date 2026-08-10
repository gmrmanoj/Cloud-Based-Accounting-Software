import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const api = JSON.parse(await readFile("openapi/v1/platform.openapi.json", "utf8"));
test("OpenAPI skeleton is versioned and includes idempotent mobile operations", () => {
  assert.equal(api.servers[0].url, "/api/v1");
  for (const path of ["/capture-batches", "/sync"]) assert.equal(api.paths[path].post.parameters[0].$ref, "#/components/parameters/IdempotencyKey");
});
test("client portal has no accounting mutation endpoint", () => {
  for (const path of Object.keys(api.paths).filter((path) => path.startsWith("/portal/"))) assert.ok(!/(voucher|opening|fair-value|post|approve)/i.test(path), path);
});
test("operational health endpoints are additive and expose readiness failure", () => {
  assert.ok(api.paths["/health/live"]?.get.responses["200"]);
  assert.ok(api.paths["/health/ready"]?.get.responses["200"]);
  assert.ok(api.paths["/health/ready"]?.get.responses["503"]);
});
