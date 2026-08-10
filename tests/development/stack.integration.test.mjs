import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import test from "node:test";

const composeFile = "compose.yaml";
const project = `day3-it-${process.pid}-${randomUUID().slice(0, 8)}`;
const projectPattern = /^day3-it-\d+-[0-9a-f]{8}$/;
const childFile = fileURLToPath(import.meta.url);
let activeCommand;
let cleanupPromise;

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const assertIsolatedProject = () => assert.match(project, projectPattern, "Cleanup requires a generated isolated Day 3 project name.");

const stopCommand = async (command) => {
  if (!command || command.child.exitCode !== null || command.child.signalCode) return;
  command.child.kill("SIGTERM");
  await Promise.race([command.closed, delay(5_000)]);
  if (command.child.exitCode === null && command.child.signalCode === null) {
    command.child.kill("SIGKILL");
    await Promise.race([command.closed, delay(5_000)]);
  }
};

const stopActiveCommand = async () => stopCommand(activeCommand);

const execute = (args, environment, timeout = 180_000) => new Promise((resolve, reject) => {
  const child = spawn("docker", ["compose", "--project-name", project, "--file", composeFile, ...args], {
    env: { ...process.env, ...environment },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let settled = false;
  let resolveClosed;
  const command = { child, closed: new Promise((done) => { resolveClosed = done; }) };
  activeCommand = command;
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.resume();

  const finish = (callback) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (activeCommand === command) activeCommand = undefined;
    callback();
  };
  const timer = setTimeout(() => {
    void stopCommand(command).then(() => finish(() => reject(new Error(`docker compose ${args.join(" ")} timed out.`))));
  }, timeout);

  child.once("error", () => {
    resolveClosed();
    finish(() => reject(new Error(`Unable to start docker compose ${args.join(" ")}.`)));
  });
  child.once("close", (status) => {
    resolveClosed();
    finish(() => resolve({ status, stdout: stdout.trim() }));
  });
});

const run = async (args, environment, timeout) => {
  const result = await execute(args, environment, timeout);
  assert.equal(result.status, 0, `docker compose ${args.join(" ")} failed with exit code ${result.status}.`);
  return result.stdout;
};

const cleanup = (environment) => {
  assertIsolatedProject();
  if (!cleanupPromise) {
    cleanupPromise = (async () => {
      await stopActiveCommand();
      await run(["down", "--volumes", "--remove-orphans"], environment, 120_000);
    })();
  }
  return cleanupPromise;
};

const installSignalCleanup = (environment) => {
  let interrupted = false;
  const remove = () => {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
  };
  const handle = (signal) => {
    if (interrupted) return;
    interrupted = true;
    void cleanup(environment).catch(() => {
      process.stderr.write(`Isolated Day 3 cleanup failed after ${signal}.\n`);
    }).finally(() => {
      remove();
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
  };
  const onSigint = () => handle("SIGINT");
  const onSigterm = () => handle("SIGTERM");
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  return remove;
};

const inspectEnvironment = (container) => {
  const result = spawnSync("docker", ["inspect", container, "--format", "{{json .Config.Env}}"], { encoding: "utf8", timeout: 20_000 });
  assert.equal(result.error?.code, undefined, result.error?.message);
  assert.equal(result.status, 0, "Unable to inspect the isolated API container.");
  return JSON.parse(result.stdout);
};

const discoverPort = async (service, targetPort, environment) => {
  const binding = await run(["port", service, String(targetPort)], environment, 60_000);
  const match = /^127\.0\.0\.1:(\d+)$/.exec(binding);
  assert.ok(match, `${service} must publish ${targetPort} only on 127.0.0.1.`);
  const port = Number(match[1]);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65_535, `${service} returned an invalid published port.`);
  return port;
};

const discoverPorts = async (environment) => ({
  api: await discoverPort("api", 3000, environment),
  postgres: await discoverPort("postgres", 5432, environment),
  minio: await discoverPort("minio", 9000, environment),
  minioConsole: await discoverPort("minio", 9001, environment)
});

const waitForStatus = async (port, expected) => {
  let observed = 0;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/health/ready`);
      observed = response.status;
      if (observed === expected) return;
    } catch { observed = 0; }
    await delay(500);
  }
  throw new Error(`Readiness did not reach HTTP ${expected}; last observed HTTP ${observed}.`);
};

const createEnvironment = () => {
  const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
  const base = {
    API_HOST_PORT: "0",
    POSTGRES_HOST_PORT: "0",
    MINIO_HOST_PORT: "0",
    MINIO_CONSOLE_HOST_PORT: "0",
    MINIO_API_ACCESS_KEY: `local-api-${suffix}`
  };
  return {
    first: { ...base, MINIO_API_SECRET_KEY: `local-secret-${suffix}-first`, OBJECT_STORAGE_BUCKET: `platform-documents-test-${suffix}` },
    second: { ...base, MINIO_API_SECRET_KEY: `local-secret-${suffix}-second`, OBJECT_STORAGE_BUCKET: `platform-documents-test-${suffix}-next` }
  };
};

const assertProjectResourcesAbsent = (name) => {
  assert.match(name, projectPattern, "Only generated isolated projects may be inspected for cleanup.");
  for (const args of [["compose", "--project-name", name, "--file", composeFile, "ps", "--all", "--quiet"], ["network", "inspect", `${name}_default`], ["volume", "inspect", `${name}_postgres_data`], ["volume", "inspect", `${name}_minio_data`]]) {
    const result = spawnSync("docker", args, { encoding: "utf8", timeout: 20_000 });
    assert.equal(result.error?.code, undefined, result.error?.message);
    if (args.at(-1) === "--quiet") assert.equal(result.stdout.trim(), "", "Interrupted test containers remain.");
    else assert.notEqual(result.status, 0, `Interrupted test resource remains: ${args.at(-1)}.`);
  }
};

const waitForReadyMarker = (child) => new Promise((resolve, reject) => {
  let output = "";
  const timer = setTimeout(() => reject(new Error("Interrupted-stack child did not become ready.")), 180_000);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output += chunk;
    const match = /DAY3_INTERRUPT_READY (day3-it-\d+-[0-9a-f]{8})/.exec(output);
    if (match) { clearTimeout(timer); resolve(match[1]); }
  });
  child.once("error", () => { clearTimeout(timer); reject(new Error("Unable to start interrupted-stack child.")); });
  child.once("close", () => { clearTimeout(timer); reject(new Error("Interrupted-stack child exited before becoming ready.")); });
});

const waitForExit = (child) => new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));

const runInterruptionWorker = async () => {
  const { first } = createEnvironment();
  installSignalCleanup(first);
  await run(["up", "--build", "--detach"], first);
  const ports = await discoverPorts(first);
  await waitForStatus(ports.api, 200);
  process.stdout.write(`DAY3_INTERRUPT_READY ${project}\n`);
  await new Promise(() => { setInterval(() => undefined, 1_000); });
};

const verifyInterruptionCleanup = async (signal) => {
  const child = spawn(process.execPath, [childFile], {
    env: { ...process.env, DAY3_INTERRUPT_TEST_SIGNAL: signal },
    stdio: ["ignore", "pipe", "ignore"]
  });
  let name;
  try {
    name = await waitForReadyMarker(child);
    const exited = waitForExit(child);
    assert.equal(child.kill(signal), true, `Unable to send ${signal} to the interrupted-stack child.`);
    const outcome = await Promise.race([exited, delay(150_000).then(() => { throw new Error(`${signal} cleanup timed out.`); })]);
    assert.equal(outcome.code, signal === "SIGINT" ? 130 : 143, `${signal} child did not exit with its interrupted-process status.`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }
  assertProjectResourcesAbsent(name);
};

if (process.env.DAY3_INTERRUPT_TEST_SIGNAL) {
  await runInterruptionWorker();
} else {
  test("isolated Compose stack converges after MinIO credential and bucket changes", async () => {
    const { first, second } = createEnvironment();
    const removeSignalCleanup = installSignalCleanup(second);
    try {
      await run(["up", "--build", "--detach"], first);
      const firstPorts = await discoverPorts(first);
      const initContainer = await run(["ps", "--all", "--quiet", "minio-init"], first);
      assert.ok(initContainer, "The isolated MinIO bootstrap container was not created.");
      const initState = spawnSync("docker", ["inspect", initContainer, "--format", "{{.State.ExitCode}}"], { encoding: "utf8", timeout: 20_000 });
      assert.equal(initState.status, 0, "Unable to inspect the isolated MinIO bootstrap container.");
      assert.equal(initState.stdout.trim(), "0", "MinIO bootstrap did not complete successfully.");
      await waitForStatus(firstPorts.api, 200);
      assert.equal((await fetch(`http://127.0.0.1:${firstPorts.api}/api/v1/health/live`)).status, 200);
      const apiContainer = await run(["ps", "--quiet", "api"], first);
      assert.ok(!inspectEnvironment(apiContainer).some((entry) => entry.startsWith("MINIO_ROOT_")), "API container must not receive MinIO root credentials.");

      await run(["stop", "minio"], first, 60_000);
      assert.equal((await fetch(`http://127.0.0.1:${firstPorts.api}/api/v1/health/live`)).status, 200);
      await waitForStatus(firstPorts.api, 503);
      await run(["start", "minio"], first, 60_000);
      await waitForStatus(firstPorts.api, 200);

      await run(["down"], first, 60_000);
      await run(["up", "--detach"], second);
      const secondPorts = await discoverPorts(second);
      await waitForStatus(secondPorts.api, 200);
      const restartedApi = await run(["ps", "--quiet", "api"], second);
      const apiEnvironment = inspectEnvironment(restartedApi);
      assert.ok(!apiEnvironment.some((entry) => entry.startsWith("MINIO_ROOT_")), "Restarted API container must not receive MinIO root credentials.");
      assert.ok(apiEnvironment.includes(`OBJECT_STORAGE_BUCKET=${second.OBJECT_STORAGE_BUCKET}`), "Restarted API container did not receive the current bucket configuration.");
    } finally {
      await cleanup(second);
      removeSignalCleanup();
    }
  });

  test("isolated Compose cleanup handles SIGINT and SIGTERM", async () => {
    await Promise.all([verifyInterruptionCleanup("SIGINT"), verifyInterruptionCleanup("SIGTERM")]);
  });
}
