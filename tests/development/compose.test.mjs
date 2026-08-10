import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { readFile } from "node:fs/promises";

const compose = await readFile("compose.yaml", "utf8");
const dockerfile = await readFile("Dockerfile", "utf8");
const environmentTemplate = await readFile(".env.example", "utf8");
const gitignore = await readFile(".gitignore", "utf8");

test("Compose configuration validates with explicit pinned images", () => {
  const result = spawnSync("docker", ["compose", "config", "--quiet"], { encoding: "utf8", timeout: 20_000 });
  assert.equal(result.error?.code, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  for (const image of ["postgres:17.5-alpine@sha256:", "minio/minio:RELEASE.2025-04-22T22-12-26Z@sha256:", "minio/mc:RELEASE.2025-04-16T18-13-26Z@sha256:"]) assert.match(compose, new RegExp(image.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(dockerfile, /node:24\.19\.0-bookworm-slim@sha256:/);
  assert.doesNotMatch(compose, /latest/i);
});

test("Compose keeps services local, named, and non-privileged", () => {
  for (const service of ["api:", "postgres:", "minio:", "minio-init:"]) assert.match(compose, new RegExp(`^  ${service}`, "m"));
  for (const port of ["3000", "5432", "9000", "9001"]) assert.match(compose, new RegExp(`127\\.0\\.0\\.1.*${port}`));
  assert.match(compose, /postgres_data:/);
  assert.match(compose, /minio_data:/);
  assert.doesNotMatch(compose, /container_name:|privileged:|docker\.sock/i);
});

test("Compose accepts Docker-assigned localhost ports for isolated tests", () => {
  const result = spawnSync("docker", ["compose", "config", "--quiet"], {
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, API_HOST_PORT: "0", POSTGRES_HOST_PORT: "0", MINIO_HOST_PORT: "0", MINIO_CONSOLE_HOST_PORT: "0" }
  });
  assert.equal(result.error?.code, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  for (const variable of ["API_HOST_PORT", "POSTGRES_HOST_PORT", "MINIO_HOST_PORT", "MINIO_CONSOLE_HOST_PORT"]) assert.match(compose, new RegExp(`\\$\\{${variable}:-`));
});

test("local environment template contains only server-side development configuration", () => {
  for (const name of ["APP_ENV", "POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD", "MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD", "MINIO_API_ACCESS_KEY", "MINIO_API_SECRET_KEY", "OBJECT_STORAGE_BUCKET"]) assert.match(environmentTemplate, new RegExp(`^${name}=`, "m"));
  assert.doesNotMatch(environmentTemplate, /NEXT_PUBLIC_/);
  assert.match(gitignore, /^\.env$/m);
  assert.match(gitignore, /^\.env\.\*$/m);
  assert.match(gitignore, /^!\.env\.example$/m);
});
