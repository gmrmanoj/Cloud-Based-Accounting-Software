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
const withTimeout = (promise, milliseconds, message) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(message)), milliseconds);
  promise.then(
    (value) => { clearTimeout(timer); resolve(value); },
    (error) => { clearTimeout(timer); reject(error); }
  );
});
const supportsPosixProcessGroups = process.platform === "darwin" || process.platform === "linux";

const assertIsolatedProject = () => assert.match(project, projectPattern, "Cleanup requires a generated isolated Day 3 project name.");
const assertProcessGroupSupport = () => assert.equal(
  supportsPosixProcessGroups,
  true,
  "Day 3 Docker integration process-tree control requires POSIX process groups on macOS or Linux."
);

class ProcessExecutionError extends Error {
  constructor(kind, message, details = {}) {
    super(message);
    this.name = "ProcessExecutionError";
    this.kind = kind;
    Object.assign(this, details);
  }
}

const diagnosticTail = (value, environment) => {
  let sanitized = value.slice(-4_096).trim();
  for (const [key, secret] of Object.entries(environment)) {
    if (/(?:password|secret|token|key|url)/i.test(key) && typeof secret === "string" && secret) {
      sanitized = sanitized.replaceAll(secret, "[REDACTED]");
    }
  }
  return sanitized;
};

const processGroupExists = (processGroupId) => {
  if (!Number.isInteger(processGroupId) || processGroupId <= 0) return false;
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    if (error?.code === "EPERM") return true;
    throw error;
  }
};

const signalProcessGroup = (processGroupId, signal) => {
  if (!processGroupExists(processGroupId)) return false;
  try {
    process.kill(-processGroupId, signal);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    throw error;
  }
};

const treeHasSettled = (command) => command.closedObserved && !processGroupExists(command.processGroupId);

const waitForTreeSettlement = async (command, milliseconds, pollInterval) => {
  const deadline = Date.now() + milliseconds;
  while (!treeHasSettled(command) && Date.now() < deadline) {
    await delay(Math.min(pollInterval, Math.max(1, deadline - Date.now())));
  }
  return treeHasSettled(command);
};

const stopCommand = async (command, controls = {}) => {
  if (!command) return { sentTerm: false, sentKill: false };
  const termGraceMs = controls.termGraceMs ?? 5_000;
  const killGraceMs = controls.killGraceMs ?? 5_000;
  const pollIntervalMs = controls.pollIntervalMs ?? 25;
  if (treeHasSettled(command)) return { sentTerm: false, sentKill: false };

  const sentTerm = signalProcessGroup(command.processGroupId, "SIGTERM");
  if (await waitForTreeSettlement(command, termGraceMs, pollIntervalMs)) {
    return { sentTerm, sentKill: false };
  }

  const sentKill = signalProcessGroup(command.processGroupId, "SIGKILL");
  if (await waitForTreeSettlement(command, killGraceMs, pollIntervalMs)) {
    return { sentTerm, sentKill };
  }
  throw new Error(`Process group ${command.processGroupId} did not terminate after bounded SIGTERM and SIGKILL handling.`);
};

const stopActiveCommand = async () => stopCommand(activeCommand);

const executeProcess = (executable, args, environment, timeout, controls = {}) => new Promise((resolve, reject) => {
  assertProcessGroupSupport();
  const child = spawn(executable, args, {
    env: { ...process.env, ...environment },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  let settled = false;
  let timedOut = false;
  let timer;
  let resolveClosed;
  const command = {
    child,
    closed: new Promise((done) => { resolveClosed = done; }),
    closedObserved: false,
    processGroupId: child.pid
  };
  activeCommand = command;
  child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-65_536); });
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-16_384); });

  const markClosed = () => {
    if (command.closedObserved) return;
    command.closedObserved = true;
    resolveClosed();
  };

  const finish = (callback) => {
    if (settled) return false;
    settled = true;
    clearTimeout(timer);
    if (activeCommand === command) activeCommand = undefined;
    controls.onSettle?.();
    callback();
    return true;
  };

  timer = setTimeout(() => {
    timedOut = true;
    void stopCommand(command, controls.termination).then(
      (termination) => finish(() => reject(new ProcessExecutionError(
        "timeout",
        `${controls.context ?? executable} timed out after its process tree was terminated.`,
        {
          processGroupId: command.processGroupId,
          stdout: diagnosticTail(stdout, environment),
          stderr: diagnosticTail(stderr, environment),
          termination
        }
      ))),
      (error) => finish(() => reject(new ProcessExecutionError(
        "termination",
        `${controls.context ?? executable} timed out and its process tree could not be terminated: ${error.message}`,
        {
          processGroupId: command.processGroupId,
          stdout: diagnosticTail(stdout, environment),
          stderr: diagnosticTail(stderr, environment)
        }
      )))
    );
  }, timeout);

  child.once("error", (error) => {
    markClosed();
    if (timedOut) return;
    finish(() => reject(new ProcessExecutionError(
      "spawn",
      `Unable to start ${controls.context ?? executable}.`,
      { spawnError: error.code ?? error.name, processGroupId: command.processGroupId }
    )));
  });
  child.once("close", (status, signal) => {
    markClosed();
    if (timedOut) return;
    clearTimeout(timer);
    void (async () => {
      const lingeringTree = processGroupExists(command.processGroupId);
      if (lingeringTree) {
        try {
          await stopCommand(command, controls.termination);
        } catch (error) {
          finish(() => reject(new ProcessExecutionError(
            "termination",
            `${controls.context ?? executable} exited but its descendant process tree could not be terminated: ${error.message}`,
            { processGroupId: command.processGroupId }
          )));
          return;
        }
        finish(() => reject(new ProcessExecutionError(
          "descendant",
          `${controls.context ?? executable} exited while descendant processes remained in its process group.`,
          { processGroupId: command.processGroupId }
        )));
        return;
      }
      finish(() => resolve({
        status,
        signal,
        stdout: diagnosticTail(stdout, environment),
        stderr: diagnosticTail(stderr, environment)
      }));
    })();
  });
});

const execute = (args, environment, timeout = 180_000, controls = {}) => {
  assertIsolatedProject();
  return executeProcess(
    "docker",
    ["compose", "--project-name", project, "--file", composeFile, ...args],
    environment,
    timeout,
    { ...controls, context: `docker compose ${args.join(" ")}` }
  );
};

const exactProjectLabel = () => {
  assertIsolatedProject();
  return `label=com.docker.compose.project=${project}`;
};

const exactProjectResourceIds = async (resource, environment) => {
  const argumentsByResource = {
    container: ["ps", "--all", "--quiet", "--filter", exactProjectLabel()],
    network: ["network", "ls", "--quiet", "--filter", exactProjectLabel()],
    volume: ["volume", "ls", "--quiet", "--filter", exactProjectLabel()]
  };
  const result = await executeProcess("docker", argumentsByResource[resource], environment, 30_000, {
    context: `exact-project ${resource} inventory`
  });
  assert.equal(result.status, 0, `Unable to enumerate exact-project ${resource} resources.`);
  return result.stdout ? result.stdout.split(/\s+/) : [];
};

const removeExactProjectResources = async (environment) => {
  const containers = await exactProjectResourceIds("container", environment);
  if (containers.length) {
    const result = await executeProcess("docker", ["rm", "--force", ...containers], environment, 60_000, { context: "exact-project container cleanup" });
    assert.equal(result.status, 0, "Exact-project container fallback cleanup failed.");
  }
  const networks = await exactProjectResourceIds("network", environment);
  if (networks.length) {
    const result = await executeProcess("docker", ["network", "rm", ...networks], environment, 60_000, { context: "exact-project network cleanup" });
    assert.equal(result.status, 0, "Exact-project network fallback cleanup failed.");
  }
  const volumes = await exactProjectResourceIds("volume", environment);
  if (volumes.length) {
    const result = await executeProcess("docker", ["volume", "rm", ...volumes], environment, 60_000, { context: "exact-project volume cleanup" });
    assert.equal(result.status, 0, "Exact-project volume fallback cleanup failed.");
  }
};

const verifyExactProjectAbsent = async (environment) => {
  for (const resource of ["container", "network", "volume"]) {
    assert.deepEqual(await exactProjectResourceIds(resource, environment), [], `Exact-project ${resource} resources remain after cleanup.`);
  }
};

const performExactProjectCleanup = async (environment) => {
  const diagnostics = [];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const result = await execute(["down", "--volumes", "--remove-orphans"], environment, 120_000);
      if (result.status === 0) {
        await verifyExactProjectAbsent(environment);
        return;
      }
      diagnostics.push(`attempt ${attempt} exited ${result.status}`);
    } catch (error) {
      diagnostics.push(`attempt ${attempt} ${error instanceof ProcessExecutionError ? error.kind : "failed"}`);
    }
    await delay(250);
  }
  try {
    await removeExactProjectResources(environment);
    await verifyExactProjectAbsent(environment);
  } catch (error) {
    throw new Error(`Exact-project Day 3 cleanup failed after bounded retries (${diagnostics.join(", ")}): ${error.message}`);
  }
};

const cleanup = (environment) => {
  assertIsolatedProject();
  if (!cleanupPromise) {
    cleanupPromise = (async () => {
      await stopActiveCommand();
      await performExactProjectCleanup(environment);
    })();
  }
  return cleanupPromise;
};

const rethrowAfterCleanup = async (error, environment, cleanupOperation = cleanup) => {
  try {
    await cleanupOperation(environment);
  } catch (cleanupError) {
    throw new AggregateError([error, cleanupError], "Day 3 command failure and exact-project cleanup both failed.");
  }
  throw error;
};

const run = async (args, environment, timeout) => {
  let result;
  try {
    result = await execute(args, environment, timeout);
  } catch (error) {
    return rethrowAfterCleanup(error, environment);
  }
  if (result.status !== 0) {
    const error = new ProcessExecutionError(
      "exit",
      `docker compose ${args.join(" ")} failed with exit code ${result.status}.`,
      { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr }
    );
    return rethrowAfterCleanup(error, environment);
  }
  return result.stdout;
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

const runProcessTreeFixture = async () => {
  const marker = process.env.DAY3_PROCESS_TREE_MARKER;
  assert.match(marker ?? "", /^day3-tree-\d+-[0-9a-f]{8}$/, "Process-tree fixture requires a unique marker.");
  const descendantSource = `
    process.on("SIGTERM", () => process.stdout.write("DESCENDANT_IGNORED_TERM ${marker}\\n"));
    process.on("SIGINT", () => process.stdout.write("DESCENDANT_IGNORED_INT ${marker}\\n"));
    process.stdout.write("DESCENDANT_READY ${marker} " + process.pid + "\\n");
    setInterval(() => undefined, 1000);
  `;
  process.on("SIGTERM", () => {
    process.stdout.write(`PARENT_TERM ${marker}\n`);
    process.exit(0);
  });
  process.on("SIGINT", () => {
    process.stdout.write(`PARENT_INT ${marker}\n`);
    process.exit(0);
  });
  const descendant = spawn(process.execPath, ["--eval", descendantSource], {
    stdio: ["ignore", process.stdout, process.stderr]
  });
  descendant.once("error", (error) => {
    process.stderr.write(`Unable to start controlled descendant: ${error.code ?? error.name}.\n`);
    process.exit(1);
  });
  process.stdout.write(`PARENT_READY ${marker} ${process.pid}\n`);
  await new Promise(() => { setInterval(() => undefined, 1_000); });
};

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
    const outcome = await withTimeout(exited, 150_000, `${signal} cleanup timed out.`);
    assert.equal(outcome.code, signal === "SIGINT" ? 130 : 143, `${signal} child did not exit with its interrupted-process status.`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }
  assertProjectResourcesAbsent(name);
};

if (process.env.DAY3_PROCESS_TREE_FIXTURE) {
  await runProcessTreeFixture();
} else if (process.env.DAY3_INTERRUPT_TEST_SIGNAL) {
  await runInterruptionWorker();
} else {
  test("timed-out commands terminate their complete POSIX process group before one cleanup and settlement", { timeout: 10_000 }, async () => {
    const marker = `day3-tree-${process.pid}-${randomUUID().slice(0, 8)}`;
    let cleanupStarts = 0;
    let settlements = 0;
    let observedError;
    await assert.rejects(
      executeProcess(
        process.execPath,
        [childFile],
        { DAY3_PROCESS_TREE_FIXTURE: "resistant-descendant", DAY3_PROCESS_TREE_MARKER: marker },
        750,
        {
          context: "controlled descendant process-tree fixture",
          termination: { termGraceMs: 100, killGraceMs: 2_000, pollIntervalMs: 10 },
          onSettle: () => { settlements += 1; }
        }
      ).catch((error) => rethrowAfterCleanup(error, {}, async () => { cleanupStarts += 1; })),
      (error) => {
        observedError = error;
        return error instanceof ProcessExecutionError && error.kind === "timeout";
      }
    );

    assert.match(observedError.stdout, new RegExp(`PARENT_READY ${marker} \\d+`), "Direct child did not report its readiness handshake.");
    const descendant = new RegExp(`DESCENDANT_READY ${marker} (\\d+)`).exec(observedError.stdout);
    assert.ok(descendant, "Descendant did not report its readiness handshake before timeout.");
    assert.match(observedError.stdout, new RegExp(`PARENT_TERM ${marker}`), "Direct child did not observe bounded SIGTERM.");
    assert.match(observedError.stdout, new RegExp(`DESCENDANT_IGNORED_TERM ${marker}`), "Resistant descendant did not remain alive after SIGTERM.");
    assert.equal(observedError.termination.sentTerm, true, "Process-tree timeout did not send SIGTERM to the exact group.");
    assert.equal(observedError.termination.sentKill, true, "Resistant descendant did not require bounded SIGKILL.");
    assert.equal(processGroupExists(observedError.processGroupId), false, "Timed-out process group remained after command settlement.");
    assert.throws(() => process.kill(Number(descendant[1]), 0), (error) => error?.code === "ESRCH", "Descendant PID remained after command settlement.");
    const processInventory = spawnSync("ps", ["-axo", "command="], { encoding: "utf8", timeout: 20_000 });
    assert.equal(processInventory.status, 0, "Unable to inspect process inventory after controlled timeout.");
    assert.doesNotMatch(processInventory.stdout, new RegExp(marker), "Unique descendant marker remained in the process inventory.");
    assert.equal(cleanupStarts, 1, "Timed-out command did not start cleanup exactly once.");
    assert.equal(settlements, 1, "Timed-out command promise settled more than once.");
    assert.equal(activeCommand, undefined, "Timed-out command remained registered after settlement.");
  });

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
