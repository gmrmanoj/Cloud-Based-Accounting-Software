import assert from "node:assert/strict";
import { appendFile, chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Pool } from "../../apps/api/node_modules/pg/esm/index.mjs";
import { loadMigrations } from "../../apps/api/scripts/migrate.mjs";
import {
  createCommonAuthenticationRouter,
  createPostgresCommonDatabase
} from "../../apps/api/src/common-auth-routes.ts";
import { createCommonAdministrationRouter } from "../../apps/api/src/common-administration-routes.ts";
import {
  CommonAuthenticationService,
  CommonOrganizationRbacService,
  digestSessionToken,
  hashPassword,
  issueCsrfProof,
  pseudonymizeThrottleKey
} from "../../packages/common/src/index.ts";
import {
  COMMON_PERMISSION_CATALOGUE,
  PROTECTED_ROLE_PERMISSION_MAPPINGS
} from "../../packages/contracts/src/index.ts";

const composeFile = "compose.yaml";
const project = `day4-db-it-${process.pid}-${randomUUID().slice(0, 8)}`;
const projectPattern = /^day4-db-it-\d+-[0-9a-f]{8}$/;
const childFile = fileURLToPath(import.meta.url);
const activeCommands = new Set();
let cleanupPromise;

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const withTimeout = (promise, milliseconds, message) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(message)), milliseconds);
  promise.then(
    (value) => { clearTimeout(timer); resolve(value); },
    (error) => { clearTimeout(timer); reject(error); }
  );
});
const assertIsolatedProject = (name = project) => assert.match(name, projectPattern, "Cleanup requires a generated isolated Day 4 project name.");

class CommandExecutionError extends Error {
  constructor(kind, message, details = {}) {
    super(message);
    this.name = "CommandExecutionError";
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

const commandResultDiagnostics = (context, result) => {
  const details = [
    `${context} failed`,
    `exit status: ${result.status ?? "none"}`,
    `timeout: ${result.timedOut === true ? "yes" : "no"}`,
    `signal: ${result.signal ?? "none"}`
  ];
  if (result.spawnError) details.push(`spawn error: ${result.spawnError}`);
  if (result.stderr) details.push(`stderr: ${result.stderr}`);
  if (result.stdout) details.push(`stdout: ${result.stdout.slice(-4_096)}`);
  return details.join("; ");
};

const assertCommandSucceeded = (result, context) => {
  assert.equal(result.status, 0, commandResultDiagnostics(context, result));
};

const stopCommand = async (command) => {
  if (!command || command.child.exitCode !== null || command.child.signalCode) return;
  command.child.kill("SIGTERM");
  await Promise.race([command.closed, delay(5_000)]);
  if (command.child.exitCode === null && command.child.signalCode === null) {
    command.child.kill("SIGKILL");
    await Promise.race([command.closed, delay(5_000)]);
  }
};

const execute = (executable, args, environment, timeout, captureOutput = false, hooks = {}) => new Promise((resolve, reject) => {
  const child = spawn(executable, args, {
    env: { ...process.env, ...environment },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  let settled = false;
  let timedOut = false;
  const context = hooks.context?.trim() || executable;
  let resolveClosed;
  const command = { child, closed: new Promise((done) => { resolveClosed = done; }) };
  activeCommands.add(command);
  child.stdout.on("data", (chunk) => { if (captureOutput) stdout = (stdout + chunk).slice(-65_536); });
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-16_384); });

  const settle = (callback) => {
    if (settled) return false;
    settled = true;
    clearTimeout(timer);
    hooks.onSettle?.();
    callback();
    return true;
  };
  const timer = setTimeout(() => {
    timedOut = true;
    void stopCommand(command).then(() => {
      settle(() => reject(new CommandExecutionError(
        "timeout",
        `${context} timed out.${diagnosticTail(stderr, environment) ? ` ${diagnosticTail(stderr, environment)}` : ""}`,
        { timedOut: true, signal: command.child.signalCode }
      )));
    }, () => {
      settle(() => reject(new CommandExecutionError("timeout", `${context} timed out and termination failed.`, { timedOut: true })));
    });
  }, timeout);
  child.once("error", (error) => {
    resolveClosed();
    activeCommands.delete(command);
    settle(() => reject(new CommandExecutionError(
      "spawn",
      `Unable to start ${context}.`,
      { spawnError: error.code ?? error.name, timedOut: false }
    )));
  });
  child.once("close", (status, signal) => {
    resolveClosed();
    activeCommands.delete(command);
    if (timedOut) {
      settle(() => reject(new CommandExecutionError(
        "timeout",
        `${context} timed out.${diagnosticTail(stderr, environment) ? ` ${diagnosticTail(stderr, environment)}` : ""}`,
        { timedOut: true, signal }
      )));
    } else if (signal || status === null) {
      settle(() => reject(new CommandExecutionError(
        "signal",
        `${context} was terminated by ${signal ?? "an unknown signal"}.`,
        { signal: signal ?? "unknown", timedOut: false }
      )));
    } else {
      settle(() => resolve({
        status,
        signal: null,
        timedOut: false,
        spawnError: null,
        stdout: captureOutput ? diagnosticTail(stdout, environment) : "",
        stderr: diagnosticTail(stderr, environment)
      }));
    }
  });
});

const compose = (args, environment, timeout = 180_000, captureOutput = false) => {
  assertIsolatedProject();
  return execute("docker", ["compose", "--project-name", project, "--file", composeFile, ...args], environment, timeout, captureOutput);
};

const composeSuccess = async (args, environment, timeout, captureOutput) => {
  const result = await compose(args, environment, timeout, captureOutput);
  assert.equal(result.status, 0, `Exact-project Docker Compose command failed with exit code ${result.status}.`);
  return result.stdout;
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
  const result = await execute("docker", argumentsByResource[resource], environment, 30_000, true);
  assert.equal(result.status, 0, `Unable to enumerate exact-project ${resource} resources.`);
  return result.stdout ? result.stdout.split(/\s+/) : [];
};

const removeExactProjectResources = async (environment) => {
  assertIsolatedProject();
  const containers = await exactProjectResourceIds("container", environment);
  if (containers.length) {
    const result = await execute("docker", ["rm", "--force", ...containers], environment, 60_000);
    assert.equal(result.status, 0, "Exact-project container fallback cleanup failed.");
  }
  const networks = await exactProjectResourceIds("network", environment);
  if (networks.length) {
    const result = await execute("docker", ["network", "rm", ...networks], environment, 60_000);
    assert.equal(result.status, 0, "Exact-project network fallback cleanup failed.");
  }
  const volumes = await exactProjectResourceIds("volume", environment);
  if (volumes.length) {
    const result = await execute("docker", ["volume", "rm", ...volumes], environment, 60_000);
    assert.equal(result.status, 0, "Exact-project volume fallback cleanup failed.");
  }
};

const verifyExactProjectAbsent = async (environment) => {
  for (const resource of ["container", "network", "volume"]) {
    assert.deepEqual(await exactProjectResourceIds(resource, environment), [], `Exact-project ${resource} resources remain after cleanup.`);
  }
};

const performExactProjectCleanup = async ({ runDown, runFallback, verifyAbsent, wait = delay }) => {
  const diagnostics = [];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const result = await runDown(attempt);
      if (result.status === 0) {
        await verifyAbsent();
        return;
      }
      diagnostics.push(`attempt ${attempt} exited ${result.status}`);
    } catch (error) {
      diagnostics.push(`attempt ${attempt} ${error instanceof CommandExecutionError ? error.kind : "failed"}`);
    }
    await wait(250);
  }
  try {
    await runFallback();
    await verifyAbsent();
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown fallback failure";
    throw new Error(`Exact-project Day 4 cleanup failed after bounded retries (${diagnostics.join(", ")}); fallback failed: ${detail}`);
  }
};

const cleanup = (environment) => {
  assertIsolatedProject();
  if (!cleanupPromise) {
    cleanupPromise = (async () => {
      await Promise.all([...activeCommands].map((command) => stopCommand(command)));
      await performExactProjectCleanup({
        runDown: () => compose(["down", "--volumes", "--remove-orphans"], environment, 120_000),
        runFallback: () => removeExactProjectResources(environment),
        verifyAbsent: () => verifyExactProjectAbsent(environment)
      });
    })();
  }
  return cleanupPromise;
};

const installSignalCleanup = (environment, controls = {}) => {
  let completion;
  const cleanupOperation = controls.cleanupOperation ?? (() => cleanup(environment));
  const exit = controls.exit ?? ((status) => process.exit(status));
  const writeError = controls.writeError ?? ((message) => process.stderr.write(message));
  const remove = () => {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
  };
  const handle = (signal) => {
    if (completion) return completion;
    completion = (async () => {
      try {
        await cleanupOperation();
      } catch (error) {
        const detail = diagnosticTail(error instanceof Error ? error.message : "unknown cleanup failure", environment);
        writeError(`Isolated Day 4 cleanup failed after ${signal}${detail ? `: ${detail}` : ""}.\n`);
      } finally {
        remove();
        exit(signal === "SIGINT" ? 130 : 143);
      }
    })();
    return completion;
  };
  const onSigint = () => { void handle("SIGINT"); };
  const onSigterm = () => { void handle("SIGTERM"); };
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  return { handle, remove };
};

const createEnvironment = () => {
  const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
  return {
    POSTGRES_HOST_PORT: "0",
    POSTGRES_DB: `day4_test_${suffix}`,
    POSTGRES_USER: `day4_user_${suffix}`,
    POSTGRES_PASSWORD: `day4-local-${suffix}`
  };
};

const discoverPostgresPort = async (environment) => {
  const binding = await composeSuccess(["port", "postgres", "5432"], environment, 60_000, true);
  const match = /^127\.0\.0\.1:(\d+)$/.exec(binding);
  assert.ok(match, "Isolated PostgreSQL must publish only on 127.0.0.1.");
  const port = Number(match[1]);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65_535, "Docker returned an invalid PostgreSQL port.");
  return port;
};

const migrationEnvironment = (environment, port, migrationsRoot) => ({
  DATABASE_URL: `postgresql://${environment.POSTGRES_USER}:${environment.POSTGRES_PASSWORD}@127.0.0.1:${port}/${environment.POSTGRES_DB}`,
  ...(migrationsRoot ? { MIGRATIONS_ROOT: migrationsRoot } : {})
});

const waitForSessionWaitEvent = async (environment, applicationName, expectedWaitEvent) => {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const waitEvent = await query(
      environment,
      `SELECT wait_event_type FROM pg_stat_activity WHERE application_name = '${applicationName}';`
    );
    if (waitEvent === expectedWaitEvent) return;
    await delay(50);
  }
  throw new Error(`Concurrent fixture ${applicationName} did not report ${expectedWaitEvent}.`);
};

const psqlCommandArguments = (environment, sql) => [
  "compose", "--project-name", project, "--file", composeFile,
  "exec", "-T", "postgres", "psql", "--no-psqlrc", "--set", "ON_ERROR_STOP=1",
  "--username", environment.POSTGRES_USER, "--dbname", environment.POSTGRES_DB,
  "--tuples-only", "--no-align", "--command", sql
];

const startMarkedPsqlCommand = (environment, sql, marker, timeout = 30_000) => {
  const child = spawn("docker", psqlCommandArguments(environment, sql), {
    env: { ...process.env, ...environment },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  let markerSeen = false;
  let resolveReady;
  let rejectReady;
  let resolveClosed;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const closed = new Promise((resolve) => { resolveClosed = resolve; });
  const command = { child, closed };
  activeCommands.add(command);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output += chunk;
    if (!markerSeen && output.includes(marker)) {
      markerSeen = true;
      resolveReady();
    }
  });
  child.stderr.resume();
  const timer = setTimeout(() => { void stopCommand(command); }, timeout);
  const completed = new Promise((resolve) => {
    child.once("error", () => {
      clearTimeout(timer);
      activeCommands.delete(command);
      resolveClosed();
      if (!markerSeen) rejectReady(new Error("Unable to start a marked PostgreSQL command."));
      resolve({ status: null });
    });
    child.once("close", (status) => {
      clearTimeout(timer);
      activeCommands.delete(command);
      resolveClosed();
      if (!markerSeen) rejectReady(new Error("Marked PostgreSQL command exited before its synchronization point."));
      resolve({ status });
    });
  });
  return { ready, completed };
};

const verifySerializedRejection = async (environment, port, label, primarySql, secondarySql) => {
  const suffix = randomUUID().slice(0, 8);
  const primaryName = `day4-primary-${suffix}`;
  const secondaryName = `day4-secondary-${suffix}`;
  const marker = `DAY4_PRIMARY_READY_${suffix}`;
  const primary = startMarkedPsqlCommand(environment, `
    SET application_name = '${primaryName}';
    BEGIN;
    ${primarySql}
    SELECT '${marker}';
    SELECT pg_sleep(15);
    COMMIT;
  `, marker, 35_000);
  void primary.ready.catch(() => undefined);
  await waitForSessionWaitEvent(environment, primaryName, "Timeout");
  const secondaryOutcome = psql(environment, `
    SET application_name = '${secondaryName}';
    BEGIN;
    SET LOCAL statement_timeout = '15s';
    ${secondarySql}
    COMMIT;
  `);
  await waitForSessionWaitEvent(environment, secondaryName, "Lock");
  const primaryResult = await withTimeout(primary.completed, 20_000, `${label} primary transaction did not finish.`);
  assert.equal(primaryResult.status, 0, `${label} primary transaction failed.`);
  const secondaryResult = await withTimeout(secondaryOutcome, 20_000, `${label} did not finish after lock release.`);
  assert.notEqual(secondaryResult.status, 0, `${label} allowed both conflicting transactions to succeed.`);
};

const migrate = (environment, port, migrationsRoot) => execute(
  "pnpm",
  ["--filter", "@platform/api", "db:migrate"],
  migrationEnvironment(environment, port, migrationsRoot),
  120_000,
  true,
  { context: "migration runner subprocess" }
);

const copyMigrationFixtureDirectory = async (sourceRoot, targetRoot, domain, required = false) => {
  const source = join(sourceRoot, domain);
  let entries;
  try {
    entries = await readdir(source);
  } catch (error) {
    if (error?.code === "ENOENT") {
      if (!required) return false;
      throw new Error(`Required Common migration directory is missing: ${source}.`, { cause: error });
    }
    throw error;
  }
  if (entries.length === 0) {
    if (!required) return false;
    throw new Error("Required Common migration set is empty.");
  }
  await cp(source, join(targetRoot, domain), { recursive: true });
  return true;
};

const copyMigrationFixture = async (sourceRoot, targetRoot) => {
  await copyMigrationFixtureDirectory(sourceRoot, targetRoot, "common", true);
  await copyMigrationFixtureDirectory(sourceRoot, targetRoot, "practice");
  await copyMigrationFixtureDirectory(sourceRoot, targetRoot, "accounting");
  return loadMigrations(targetRoot);
};

const psql = (environment, sql) => execute("docker", psqlCommandArguments(environment, sql), environment, 60_000, true);

const query = async (environment, sql) => {
  const result = await psql(environment, sql);
  assertCommandSucceeded(result, "Isolated PostgreSQL query");
  return result.stdout;
};

const expectSqlFailure = async (environment, sql, label) => {
  const result = await psql(environment, sql);
  assert.notEqual(result.status, 0, `${label} unexpectedly succeeded.`);
};

const assertProjectResourcesAbsent = (name) => {
  assertIsolatedProject(name);
  const checks = [
    ["compose", "--project-name", name, "--file", composeFile, "ps", "--all", "--quiet"],
    ["network", "inspect", `${name}_default`],
    ["volume", "inspect", `${name}_postgres_data`]
  ];
  for (const args of checks) {
    const result = spawnSync("docker", args, { encoding: "utf8", timeout: 20_000 });
    assert.equal(result.error?.code, undefined, result.error?.message);
    if (args.at(-1) === "--quiet") assert.equal(result.stdout.trim(), "", "Interrupted Day 4 containers remain.");
    else assert.notEqual(result.status, 0, `Interrupted Day 4 resource remains: ${args.at(-1)}.`);
  }
};

const waitForReadyMarker = (child) => new Promise((resolve, reject) => {
  let output = "";
  const timer = setTimeout(() => reject(new Error("Interrupted Day 4 child did not become ready.")), 180_000);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output += chunk;
    const match = /DAY4_INTERRUPT_READY (day4-db-it-\d+-[0-9a-f]{8})/.exec(output);
    if (match) {
      clearTimeout(timer);
      resolve(match[1]);
    }
  });
  child.once("error", () => {
    clearTimeout(timer);
    reject(new Error("Unable to start interrupted Day 4 child."));
  });
  child.once("close", () => {
    clearTimeout(timer);
    reject(new Error("Interrupted Day 4 child exited before becoming ready."));
  });
});

const waitForExit = (child) => new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));

const createOutputMonitor = (child) => {
  let output = "";
  const pending = new Set();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output += chunk;
    for (const waiter of pending) {
      if (waiter.pattern.test(output)) {
        clearTimeout(waiter.timer);
        pending.delete(waiter);
        waiter.resolve(output);
      }
    }
  });
  child.once("close", () => {
    for (const waiter of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`Repeated-signal child exited before ${waiter.description}. Output: ${output}`));
    }
    pending.clear();
  });
  return {
    output: () => output,
    waitFor: (pattern, description, milliseconds = 10_000) => {
      if (pattern.test(output)) return Promise.resolve(output);
      return new Promise((resolve, reject) => {
        const waiter = { pattern, description, resolve, reject };
        waiter.timer = setTimeout(() => {
          pending.delete(waiter);
          reject(new Error(`Timed out waiting for ${description}. Output: ${output}`));
        }, milliseconds);
        pending.add(waiter);
      });
    }
  };
};

const runRepeatedSignalWorker = async () => {
  const scenario = process.env.DAY4_REPEATED_SIGNAL_SCENARIO;
  assert.ok(["retry", "fallback"].includes(scenario), "Repeated-signal worker requires a controlled scenario.");
  let attempts = 0;
  let cleanupStarts = 0;
  let release;
  const waitForRelease = () => new Promise((resolve) => { release = resolve; });
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", () => release?.());
  installSignalCleanup({}, {
    cleanupOperation: async () => {
      cleanupStarts += 1;
      process.stdout.write(`DAY4_REPEATED_CLEANUP_STARTED ${cleanupStarts}\n`);
      await performExactProjectCleanup({
        runDown: async () => {
          attempts += 1;
          process.stdout.write(`DAY4_REPEATED_DOWN_ATTEMPT ${attempts}\n`);
          if (scenario === "retry" && attempts === 1) {
            const held = waitForRelease();
            process.stdout.write("DAY4_REPEATED_HOLD retry\n");
            await held;
            throw new CommandExecutionError("timeout", "controlled first-attempt timeout", { timedOut: true });
          }
          return { status: scenario === "fallback" ? 1 : 0 };
        },
        runFallback: async () => {
          const held = waitForRelease();
          process.stdout.write("DAY4_REPEATED_HOLD fallback\n");
          await held;
          process.stdout.write("DAY4_REPEATED_FALLBACK_COMPLETE\n");
        },
        verifyAbsent: async () => { process.stdout.write("DAY4_REPEATED_ABSENCE_VERIFIED\n"); },
        wait: async () => undefined
      });
    }
  });
  process.stdout.write("DAY4_REPEATED_READY\n");
  await new Promise(() => { setInterval(() => undefined, 1_000); });
};

const verifyRepeatedRealSignals = async ({ primary, repeated, scenario }) => {
  const child = spawn(process.execPath, [childFile], {
    env: { ...process.env, DAY4_REPEATED_SIGNAL_SCENARIO: scenario },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const monitor = createOutputMonitor(child);
  const exited = waitForExit(child);
  let outcome;
  try {
    await monitor.waitFor(/DAY4_REPEATED_READY/, "repeated-signal worker readiness");
    assert.equal(child.kill(primary), true, `Unable to send primary ${primary} signal.`);
    await monitor.waitFor(new RegExp(`DAY4_REPEATED_HOLD ${scenario}`), `${scenario} cleanup hold point`);
    assert.equal(child.kill(repeated), true, `Unable to send repeated ${repeated} signal.`);
    const exitedBeforeRelease = await Promise.race([exited.then(() => true), delay(100).then(() => false)]);
    assert.equal(exitedBeforeRelease, false, "Repeated real signal preempted the active cleanup sequence.");
    child.stdin.write("release\n");
    outcome = await withTimeout(exited, 10_000, "Repeated-signal child did not exit after cleanup release.");
  } finally {
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  const output = monitor.output();
  assert.equal(outcome.code, primary === "SIGINT" ? 130 : 143, "Repeated-signal child lost its primary signal classification.");
  assert.equal(outcome.signal, null, "Repeated-signal child was terminated by a later signal instead of controlled exit.");
  assert.equal((output.match(/DAY4_REPEATED_CLEANUP_STARTED/g) ?? []).length, 1, "Repeated signal started cleanup more than once.");
  assert.equal((output.match(/DAY4_REPEATED_ABSENCE_VERIFIED/g) ?? []).length, 1, "Repeated-signal cleanup did not verify absence exactly once.");
  assert.equal((output.match(/DAY4_REPEATED_DOWN_ATTEMPT/g) ?? []).length, 2, "Repeated-signal cleanup did not complete both bounded Compose attempts.");
  assert.equal((output.match(/DAY4_REPEATED_FALLBACK_COMPLETE/g) ?? []).length, scenario === "fallback" ? 1 : 0);
};

const runInterruptionWorker = async () => {
  const environment = createEnvironment();
  installSignalCleanup(environment);
  await composeSuccess(["up", "--detach", "--wait", "postgres"], environment);
  await discoverPostgresPort(environment);
  process.stdout.write(`DAY4_INTERRUPT_READY ${project}\n`);
  await new Promise(() => { setInterval(() => undefined, 1_000); });
};

const verifyInterruptionCleanup = async (signal) => {
  const child = spawn(process.execPath, [childFile], {
    env: { ...process.env, DAY4_INTERRUPT_TEST_SIGNAL: signal },
    stdio: ["ignore", "pipe", "ignore"]
  });
  let name;
  try {
    name = await waitForReadyMarker(child);
    const exited = waitForExit(child);
    assert.equal(child.kill(signal), true, `Unable to send ${signal} to the interrupted Day 4 child.`);
    const outcome = await withTimeout(exited, 150_000, `${signal} cleanup timed out.`);
    assert.equal(outcome.code, signal === "SIGINT" ? 130 : 143, `${signal} child returned the wrong interrupted status.`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }
  assertProjectResourcesAbsent(name);
};

const seedSql = `
INSERT INTO common.organizations (id, code, legal_name, display_name) VALUES
  ('00000000-0000-7000-8000-0000000000a1', 'dummy-practice', 'Dummy Practice Organization', 'Dummy Practice'),
  ('00000000-0000-7000-8000-0000000000a2', 'dummy-client', 'Dummy Client Organization', 'Dummy Client');
INSERT INTO common.organization_relationships (
  id, organization_id, related_organization_id, relationship_type, effective_from
) VALUES (
  '00000000-0000-7000-8000-0000000000b1',
  '00000000-0000-7000-8000-0000000000a1',
  '00000000-0000-7000-8000-0000000000a2',
  'PROVIDES_SERVICE_TO', DATE '2026-01-01'
);
INSERT INTO common.users (id, identity_provider, identity_subject, display_name) VALUES
  ('00000000-0000-7000-8000-0000000000c1', 'dummy', 'user-one', 'Dummy User One'),
  ('00000000-0000-7000-8000-0000000000c2', 'dummy', 'user-two', 'Dummy User Two');
INSERT INTO common.memberships (id, organization_id, user_id, joined_on) VALUES
  ('00000000-0000-7000-8000-0000000000d1', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000c1', DATE '2026-01-01'),
  ('00000000-0000-7000-8000-0000000000d2', '00000000-0000-7000-8000-0000000000a2', '00000000-0000-7000-8000-0000000000c2', DATE '2026-01-01');
INSERT INTO common.staff_profiles (id, organization_id, membership_id, staff_code) VALUES
  ('00000000-0000-7000-8000-0000000000e1', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000d1', 'STAFF-A'),
  ('00000000-0000-7000-8000-0000000000e2', '00000000-0000-7000-8000-0000000000a2', '00000000-0000-7000-8000-0000000000d2', 'STAFF-B');
INSERT INTO common.client_profiles (organization_id) VALUES ('00000000-0000-7000-8000-0000000000a2');
INSERT INTO common.permission_catalog (permission_key, domain_name, resource_name, action_name, description)
VALUES ('common.document.read', 'common', 'document', 'read', 'Read an authorized document.');
INSERT INTO common.roles (id, organization_id, role_key, display_name) VALUES
  ('00000000-0000-7000-8000-0000000000f1', '00000000-0000-7000-8000-0000000000a1', 'dummy_staff', 'Dummy Staff'),
  ('00000000-0000-7000-8000-0000000000f2', '00000000-0000-7000-8000-0000000000a2', 'dummy_client', 'Dummy Client');
INSERT INTO common.role_permissions (organization_id, role_id, permission_key)
VALUES ('00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000f1', 'common.document.read');
INSERT INTO common.membership_roles (organization_id, membership_id, role_id) VALUES
  ('00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000d1', '00000000-0000-7000-8000-0000000000f1'),
  ('00000000-0000-7000-8000-0000000000a2', '00000000-0000-7000-8000-0000000000d2', '00000000-0000-7000-8000-0000000000f2');
INSERT INTO common.branches (id, organization_id, code, name) VALUES
  ('00000000-0000-7000-8000-000000000101', '00000000-0000-7000-8000-0000000000a1', 'A-HO', 'Dummy A Head Office'),
  ('00000000-0000-7000-8000-000000000102', '00000000-0000-7000-8000-0000000000a2', 'B-HO', 'Dummy B Head Office');
INSERT INTO common.fiscal_years (id, organization_id, code, name, starts_on, ends_on) VALUES
  ('00000000-0000-7000-8000-000000000111', '00000000-0000-7000-8000-0000000000a1', 'FY-A', 'Dummy FY A', DATE '2026-01-01', DATE '2026-12-31'),
  ('00000000-0000-7000-8000-000000000112', '00000000-0000-7000-8000-0000000000a2', 'FY-B', 'Dummy FY B', DATE '2026-01-01', DATE '2026-12-31');
INSERT INTO common.access_grants (
  id, organization_id, membership_id, client_organization_id, organization_relationship_id,
  branch_id, fiscal_year_id, scope_type, domain_scope, effective_from
) VALUES (
  '00000000-0000-7000-8000-000000000121',
  '00000000-0000-7000-8000-0000000000a1',
  '00000000-0000-7000-8000-0000000000d1',
  '00000000-0000-7000-8000-0000000000a2',
  '00000000-0000-7000-8000-0000000000b1',
  '00000000-0000-7000-8000-000000000102',
  '00000000-0000-7000-8000-000000000112',
  'BRANCH_FISCAL_YEAR', 'ACCOUNTING', DATE '2026-01-01'
);
INSERT INTO common.documents (id, organization_id, created_by_user_id) VALUES
  ('00000000-0000-7000-8000-000000000131', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000c1'),
  ('00000000-0000-7000-8000-000000000132', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000c1'),
  ('00000000-0000-7000-8000-000000000133', '00000000-0000-7000-8000-0000000000a2', '00000000-0000-7000-8000-0000000000c2');
INSERT INTO common.document_versions (
  id, organization_id, document_id, version_number, storage_key, original_filename,
  content_type, byte_length, checksum, malware_scan_status, malware_scanned_at, created_by_user_id
) VALUES
  ('00000000-0000-7000-8000-000000000141', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000131', 1, 'dummy/a/one', 'dummy-a.txt', 'text/plain', 10, repeat('a', 64), 'CLEAN', CURRENT_TIMESTAMP, '00000000-0000-7000-8000-0000000000c1'),
  ('00000000-0000-7000-8000-000000000142', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000132', 1, 'dummy/a/two', 'dummy-a2.txt', 'text/plain', 11, repeat('b', 64), 'CLEAN', CURRENT_TIMESTAMP, '00000000-0000-7000-8000-0000000000c1'),
  ('00000000-0000-7000-8000-000000000143', '00000000-0000-7000-8000-0000000000a2', '00000000-0000-7000-8000-000000000133', 1, 'dummy/b/one', 'dummy-b.txt', 'text/plain', 12, repeat('c', 64), 'CLEAN', CURRENT_TIMESTAMP, '00000000-0000-7000-8000-0000000000c2');
UPDATE common.documents SET current_version_id = '00000000-0000-7000-8000-000000000141', version = version + 1, updated_at = CURRENT_TIMESTAMP
WHERE id = '00000000-0000-7000-8000-000000000131';
UPDATE common.documents SET current_version_id = '00000000-0000-7000-8000-000000000143', version = version + 1, updated_at = CURRENT_TIMESTAMP
WHERE id = '00000000-0000-7000-8000-000000000133';
INSERT INTO common.document_access_rules (
  id, organization_id, document_id, subject_organization_id, subject_type, access_level, effective_from
) VALUES (
  '00000000-0000-7000-8000-000000000151', '00000000-0000-7000-8000-0000000000a1',
  '00000000-0000-7000-8000-000000000131', '00000000-0000-7000-8000-0000000000a1',
  'ORGANIZATION', 'READ', DATE '2026-01-01'
);
INSERT INTO common.document_releases (
  id, organization_id, document_id, document_version_id, access_rule_id, released_by_user_id
) VALUES (
  '00000000-0000-7000-8000-000000000152', '00000000-0000-7000-8000-0000000000a1',
  '00000000-0000-7000-8000-000000000131', '00000000-0000-7000-8000-000000000141',
  '00000000-0000-7000-8000-000000000151', '00000000-0000-7000-8000-0000000000c1'
);
INSERT INTO common.notifications (id, organization_id, notification_kind) VALUES
  ('00000000-0000-7000-8000-000000000161', '00000000-0000-7000-8000-0000000000a1', 'DUMMY_NOTICE'),
  ('00000000-0000-7000-8000-000000000162', '00000000-0000-7000-8000-0000000000a2', 'DUMMY_NOTICE');
INSERT INTO common.notification_preferences (id, organization_id, membership_id, notification_kind, channel) VALUES
  ('00000000-0000-7000-8000-000000000163', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000d1', 'DUMMY_NOTICE', 'IN_APP');
INSERT INTO common.notification_recipients (id, organization_id, notification_id, membership_id) VALUES
  ('00000000-0000-7000-8000-000000000164', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000161', '00000000-0000-7000-8000-0000000000d1'),
  ('00000000-0000-7000-8000-000000000165', '00000000-0000-7000-8000-0000000000a2', '00000000-0000-7000-8000-000000000162', '00000000-0000-7000-8000-0000000000d2');
INSERT INTO common.notification_deliveries (id, organization_id, notification_recipient_id, channel, attempt_number) VALUES
  ('00000000-0000-7000-8000-000000000166', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000164', 'IN_APP', 1);
INSERT INTO common.activity_events (
  id, organization_id, actor_user_id, event_type, target_domain, target_type, target_id, correlation_id
) VALUES (
  '00000000-0000-7000-8000-000000000171', '00000000-0000-7000-8000-0000000000a1',
  '00000000-0000-7000-8000-0000000000c1', 'DummyRecorded', 'COMMON', 'dummy',
  '00000000-0000-7000-8000-000000000131', 'dummy-correlation-a'
);
INSERT INTO common.audit_events (
  id, organization_id, actor_user_id, actor_membership_organization_id, actor_membership_id,
  access_grant_id, action, outcome, correlation_id, target_domain, target_type, target_id
) VALUES (
  '00000000-0000-7000-8000-000000000172', '00000000-0000-7000-8000-0000000000a2',
  '00000000-0000-7000-8000-0000000000c1', '00000000-0000-7000-8000-0000000000a1',
  '00000000-0000-7000-8000-0000000000d1', '00000000-0000-7000-8000-000000000121',
  'common.dummy.read', 'SUCCESS', 'dummy-correlation-b', 'COMMON', 'document',
  '00000000-0000-7000-8000-000000000133'
);
INSERT INTO common.outbox_events (
  id, organization_id, event_type, schema_version, producer, aggregate_type, aggregate_id, correlation_id
) VALUES (
  '00000000-0000-7000-8000-000000000173', '00000000-0000-7000-8000-0000000000a1',
  'DummyRecorded', 1, 'common', 'dummy', '00000000-0000-7000-8000-000000000131', 'dummy-correlation-a'
);
INSERT INTO common.inbox_receipts (id, organization_id, consumer_name, event_id) VALUES
  ('00000000-0000-7000-8000-000000000174', '00000000-0000-7000-8000-0000000000a1', 'dummy-consumer', '00000000-0000-7000-8000-000000000173'),
  ('00000000-0000-7000-8000-000000000175', '00000000-0000-7000-8000-0000000000a2', 'dummy-consumer', '00000000-0000-7000-8000-000000000173');
`;

if (process.env.DAY4_REPEATED_SIGNAL_SCENARIO) {
  await runRepeatedSignalWorker();
} else if (process.env.DAY4_INTERRUPT_TEST_SIGNAL) {
  await runInterruptionWorker();
} else {
  test("migration discovery and fixture copying require Common but not empty future-domain directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "migration-discovery-"));
    const missingCommonRoot = await mkdtemp(join(tmpdir(), "migration-missing-common-"));
    const emptyCommonRoot = await mkdtemp(join(tmpdir(), "migration-empty-common-"));
    const permissionRoot = await mkdtemp(join(tmpdir(), "migration-permission-"));
    const temporaryRoots = [];
    const makeTarget = async (prefix) => {
      const target = await mkdtemp(join(tmpdir(), prefix));
      temporaryRoots.push(target);
      return target;
    };
    try {
      await mkdir(join(root, "common"));
      const commonMigration = join(root, "common/20970101T000000Z_common_discovery-probe.sql");
      await writeFile(commonMigration, "SELECT 1;\n");

      const commonOnly = await loadMigrations(root);
      assert.deepEqual(commonOnly.map((migration) => migration.path), [
        "database/migrations/common/20970101T000000Z_common_discovery-probe.sql"
      ]);

      const commonOnlyTarget = await makeTarget("migration-copy-common-only-");
      const copiedCommonOnly = await copyMigrationFixture(root, commonOnlyTarget);
      assert.deepEqual(copiedCommonOnly.map((migration) => migration.path), [
        "database/migrations/common/20970101T000000Z_common_discovery-probe.sql"
      ]);
      await assert.rejects(readdir(join(commonOnlyTarget, "practice")), (error) => error?.code === "ENOENT");
      await assert.rejects(readdir(join(commonOnlyTarget, "accounting")), (error) => error?.code === "ENOENT");

      await assert.rejects(
        loadMigrations(missingCommonRoot),
        /Required Common migration (?:directory is missing|set is empty)/
      );
      await assert.rejects(
        copyMigrationFixture(missingCommonRoot, await makeTarget("migration-copy-missing-common-")),
        /Required Common migration directory is missing/
      );

      await mkdir(join(emptyCommonRoot, "common"));
      await assert.rejects(
        copyMigrationFixture(emptyCommonRoot, await makeTarget("migration-copy-empty-common-")),
        /Required Common migration set is empty/
      );

      await mkdir(join(root, "practice"));
      await writeFile(join(root, "practice/20970101T000001Z_practice_discovery-probe.sql"), "SELECT 2;\n");
      await mkdir(join(root, "accounting"));
      await writeFile(join(root, "accounting/20970101T000002Z_accounting_discovery-probe.sql"), "SELECT 3;\n");
      const withOptionalDomains = await copyMigrationFixture(root, await makeTarget("migration-copy-all-domains-"));
      assert.deepEqual(withOptionalDomains.map((migration) => migration.path), [
        "database/migrations/common/20970101T000000Z_common_discovery-probe.sql",
        "database/migrations/practice/20970101T000001Z_practice_discovery-probe.sql",
        "database/migrations/accounting/20970101T000002Z_accounting_discovery-probe.sql"
      ]);

      await rm(join(root, "accounting"), { recursive: true });
      await writeFile(join(root, "accounting"), "not a directory\n");
      await assert.rejects(loadMigrations(root), (error) => error?.code === "ENOTDIR");
      await assert.rejects(
        copyMigrationFixture(root, await makeTarget("migration-copy-enotdir-")),
        (error) => error?.code === "ENOTDIR"
      );

      await mkdir(join(permissionRoot, "common"));
      await mkdir(join(permissionRoot, "practice"));
      await writeFile(join(permissionRoot, "common/20970101T000000Z_common_permission-probe.sql"), "SELECT 1;\n");
      await writeFile(join(permissionRoot, "practice/20970101T000001Z_practice_permission-probe.sql"), "SELECT 2;\n");
      await chmod(join(permissionRoot, "practice"), 0o000);
      let permissionDenied = false;
      try {
        await copyMigrationFixture(permissionRoot, await makeTarget("migration-copy-permission-"));
      } catch (error) {
        if (error?.code === "EACCES" || error?.code === "EPERM") permissionDenied = true;
        else throw error;
      } finally {
        await chmod(join(permissionRoot, "practice"), 0o700);
      }
      if (typeof process.getuid !== "function" || process.getuid() !== 0) {
        assert.equal(permissionDenied, true, "Optional migration-directory permission failure was not propagated.");
      }

      await rm(join(root, "accounting"));
      await rm(commonMigration);
      await assert.rejects(loadMigrations(root), /Required Common migration set is empty/);
    } finally {
      await Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(missingCommonRoot, { recursive: true, force: true }),
        rm(emptyCommonRoot, { recursive: true, force: true }),
        rm(permissionRoot, { recursive: true, force: true }),
        ...temporaryRoots.map((target) => rm(target, { recursive: true, force: true }))
      ]);
    }
  });

  test("child command timeout settles once with an explicit timeout classification", async () => {
    let settlementCount = 0;
    await assert.rejects(
      execute(
        process.execPath,
        ["--eval", "setInterval(() => undefined, 1000)"],
        {},
        25,
        false,
        { onSettle: () => { settlementCount += 1; } }
      ),
      (error) => error instanceof CommandExecutionError && error.kind === "timeout"
    );
    await delay(25);
    assert.equal(settlementCount, 1, "Timed-out child command settled more than once.");
    assert.equal(activeCommands.size, 0, "Timed-out child command remained active.");
  });

  test("exact-project cleanup retries before using its scoped fallback", async () => {
    let attempts = 0;
    let verified = 0;
    let fallbackRuns = 0;
    await performExactProjectCleanup({
      runDown: async () => {
        attempts += 1;
        if (attempts === 1) throw new CommandExecutionError("timeout", "controlled timeout");
        return { status: 0 };
      },
      runFallback: async () => { fallbackRuns += 1; },
      verifyAbsent: async () => { verified += 1; },
      wait: async () => undefined
    });
    assert.equal(attempts, 2);
    assert.equal(verified, 1);
    assert.equal(fallbackRuns, 0);

    attempts = 0;
    verified = 0;
    await performExactProjectCleanup({
      runDown: async () => { attempts += 1; return { status: 1 }; },
      runFallback: async () => { fallbackRuns += 1; },
      verifyAbsent: async () => { verified += 1; },
      wait: async () => undefined
    });
    assert.equal(attempts, 2);
    assert.equal(verified, 1);
    assert.equal(fallbackRuns, 1);
    assert.equal(exactProjectLabel(), `label=com.docker.compose.project=${project}`);
    assert.doesNotMatch(exactProjectLabel(), /cloud-accounting-local/);
  });

  test("signal cleanup completes bounded retry or fallback before one idempotent exit", async () => {
    const exercise = async (signal, fallbackExpected) => {
      let attempts = 0;
      let fallbackRuns = 0;
      let verificationRuns = 0;
      const exitStatuses = [];
      const errors = [];
      const controller = installSignalCleanup({}, {
        cleanupOperation: () => performExactProjectCleanup({
          runDown: async () => {
            attempts += 1;
            if (attempts === 1 || fallbackExpected) {
              throw new CommandExecutionError("timeout", "controlled first-attempt timeout", { timedOut: true });
            }
            return { status: 0 };
          },
          runFallback: async () => { fallbackRuns += 1; },
          verifyAbsent: async () => { verificationRuns += 1; },
          wait: async () => undefined
        }),
        exit: (status) => { exitStatuses.push(status); },
        writeError: (message) => { errors.push(message); }
      });
      const first = controller.handle(signal);
      const repeated = controller.handle(signal);
      assert.strictEqual(repeated, first, "Repeated signal started a competing cleanup sequence.");
      await first;
      assert.equal(attempts, 2, `${signal} did not allow the second cleanup attempt.`);
      assert.equal(fallbackRuns, fallbackExpected ? 1 : 0, `${signal} used an unexpected fallback count.`);
      assert.equal(verificationRuns, 1, `${signal} did not verify final resource absence.`);
      assert.deepEqual(exitStatuses, [signal === "SIGINT" ? 130 : 143]);
      assert.deepEqual(errors, []);
      controller.remove();
    };

    await exercise("SIGINT", false);
    await exercise("SIGTERM", false);
    await exercise("SIGTERM", true);

    const diagnostics = [];
    const failedController = installSignalCleanup({ POSTGRES_PASSWORD: "controlled-secret" }, {
      cleanupOperation: async () => { throw new Error("cleanup failed for controlled-secret"); },
      exit: () => undefined,
      writeError: (message) => { diagnostics.push(message); }
    });
    await failedController.handle("SIGINT");
    assert.match(diagnostics.join("\n"), /cleanup failed after SIGINT/i);
    assert.doesNotMatch(diagnostics.join("\n"), /controlled-secret/);
    assert.match(diagnostics.join("\n"), /\[REDACTED\]/);
    failedController.remove();
  });

  test("repeated real SIGINT and SIGTERM signals cannot preempt retry or fallback cleanup", async () => {
    await verifyRepeatedRealSignals({ primary: "SIGINT", repeated: "SIGINT", scenario: "retry" });
    await verifyRepeatedRealSignals({ primary: "SIGTERM", repeated: "SIGTERM", scenario: "retry" });
    await verifyRepeatedRealSignals({ primary: "SIGINT", repeated: "SIGTERM", scenario: "retry" });
    await verifyRepeatedRealSignals({ primary: "SIGTERM", repeated: "SIGINT", scenario: "fallback" });
  });

  test("live exact-project label fallback removes only isolated Day 4 resources", async () => {
    const environment = createEnvironment();
    const developmentVolumes = ["cloud-accounting-local_postgres_data", "cloud-accounting-local_minio_data"];
    const volumeStatusBefore = new Map();
    for (const volume of developmentVolumes) {
      const result = await execute("docker", ["volume", "inspect", volume], environment, 30_000, true);
      volumeStatusBefore.set(volume, result.status);
    }
    try {
      await composeSuccess(["up", "--detach", "--wait", "postgres"], environment);
      await discoverPostgresPort(environment);
      await performExactProjectCleanup({
        runDown: async () => ({ status: 1 }),
        runFallback: () => removeExactProjectResources(environment),
        verifyAbsent: () => verifyExactProjectAbsent(environment),
        wait: async () => undefined
      });
      await verifyExactProjectAbsent(environment);
      for (const volume of developmentVolumes) {
        const preserved = await execute("docker", ["volume", "inspect", volume], environment, 30_000, true);
        assert.equal(
          preserved.status,
          volumeStatusBefore.get(volume),
          `Exact-project fallback changed unrelated development volume ${volume}.`
        );
      }
    } finally {
      await performExactProjectCleanup({
        runDown: () => compose(["down", "--volumes", "--remove-orphans"], environment, 120_000),
        runFallback: () => removeExactProjectResources(environment),
        verifyAbsent: () => verifyExactProjectAbsent(environment),
        wait: async () => undefined
      });
    }
    assertProjectResourcesAbsent(project);
  });

  test("Common migrations enforce tenant-safe relational integrity and deterministic history", async () => {
    const environment = createEnvironment();
    const signalCleanup = installSignalCleanup(environment);
    let temporaryMigrations;
    let wp001Pool;
    let wp001Router;
    let wp001HttpServer;
    let primaryFailure;
    let cleanupFailure;
    try {
      await composeSuccess(["up", "--detach", "--wait", "postgres"], environment);
      const port = await discoverPostgresPort(environment);

      const concurrentMigrations = await Promise.all([migrate(environment, port), migrate(environment, port)]);
      for (const [index, result] of concurrentMigrations.entries()) {
        assertCommandSucceeded(result, `Concurrent migration runner ${index + 1}`);
      }
      assert.deepEqual(
        concurrentMigrations.map((result) => /6 known, (\d+) applied/.exec(result.stdout)?.[1]).sort(),
        ["0", "6"],
        "Concurrent migration runners did not serialize into one application and one no-op."
      );
      const noOpMigration = await migrate(environment, port);
      assertCommandSucceeded(noOpMigration, "Migration no-op verification");
      assert.match(noOpMigration.stdout, /6 known, 0 applied/);

      assert.equal(await query(environment, "SELECT string_agg(schema_name, ',' ORDER BY schema_name) FROM information_schema.schemata WHERE schema_name IN ('common','practice','accounting');"), "accounting,common,practice");
      assert.equal(await query(environment, "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE';"), "0");
      assert.equal(await query(environment, "SELECT count(*) FROM information_schema.tables WHERE table_schema IN ('practice','accounting');"), "0");
      assert.equal(await query(environment, "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'common' AND table_type = 'BASE TABLE';"), "29");
      assert.equal(await query(environment, `
        SELECT count(*)
        FROM information_schema.tables AS table_record
        WHERE table_record.table_schema = 'common'
          AND table_record.table_type = 'BASE TABLE'
          AND table_record.table_name NOT IN (
            'schema_migrations',
            'organizations',
            'users',
            'permission_catalog',
            'user_credentials',
            'sessions',
            'authentication_throttles',
            'audit_events'
          )
          AND NOT EXISTS (
            SELECT 1
            FROM information_schema.columns AS column_record
            WHERE column_record.table_schema = table_record.table_schema
              AND column_record.table_name = table_record.table_name
              AND column_record.column_name = 'organization_id'
              AND column_record.is_nullable = 'NO'
          );
      `), "0");
      assert.equal(await query(environment, `
        SELECT count(*)
        FROM pg_constraint AS constraint_record
        JOIN pg_class AS child_table ON child_table.oid = constraint_record.conrelid
        JOIN pg_namespace AS child_schema ON child_schema.oid = child_table.relnamespace
        WHERE constraint_record.contype = 'f'
          AND child_schema.nspname = 'common'
          AND NOT EXISTS (
            SELECT 1
            FROM pg_index AS index_record
            WHERE index_record.indrelid = constraint_record.conrelid
              AND index_record.indisvalid
              AND index_record.indisready
              AND index_record.indpred IS NULL
              AND (
                SELECT array_agg(index_column ORDER BY ordinal_position)
                FROM unnest(index_record.indkey::smallint[]) WITH ORDINALITY
                  AS indexed_columns(index_column, ordinal_position)
                WHERE ordinal_position <= cardinality(constraint_record.conkey)
              ) = constraint_record.conkey
          );
      `), "0");
      const ledgerBefore = await query(environment, "SELECT string_agg(migration_id, ',' ORDER BY migration_id) FROM common.schema_migrations;");
      assert.equal(ledgerBefore.split(",").length, 6);
      assert.equal(
        await query(environment, "SELECT string_agg(permission_key, ',' ORDER BY created_at, permission_key) FROM common.permission_catalog;"),
        COMMON_PERMISSION_CATALOGUE.toSorted().join(",")
      );
      assert.equal(await query(environment, "SELECT count(*) FROM common.permission_catalog;"), "21");
      assert.equal(await query(environment, "SELECT count(*) FROM common.permission_catalog WHERE permission_key LIKE 'common.audit.%' OR permission_key = 'common.permission.admin';"), "0");

      await query(environment, seedSql);
      assert.equal(await query(environment, "SELECT count(*) FROM common.organizations;"), "2");
      assert.equal(await query(environment, "SELECT count(*) FROM common.staff_profiles;"), "2");
      assert.equal(await query(environment, "SELECT count(*) FROM common.document_versions;"), "3");

      await query(environment, `
        INSERT INTO common.user_credentials (
          id, user_id, normalized_login_identifier, password_algorithm, password_algorithm_version,
          password_salt, password_tag, password_memory_kib, password_passes,
          password_parallelism, password_tag_length, password_changed_at
        ) VALUES (
          '00000000-0000-7000-8000-000000000401',
          '00000000-0000-7000-8000-0000000000c1',
          'active.user@example.test', 'ARGON2ID', 19,
          decode(repeat('11', 16), 'hex'), decode(repeat('22', 32), 'hex'),
          19456, 2, 1, 32, CURRENT_TIMESTAMP
        );
        INSERT INTO common.sessions (
          id, user_id, token_digest, authenticated_at, issued_at, last_seen_at,
          idle_expires_at, absolute_expires_at, active_organization_id,
          active_membership_id, active_organization_selected_at
        ) VALUES (
          '00000000-0000-7000-8000-000000000402',
          '00000000-0000-7000-8000-0000000000c1',
          decode(repeat('33', 32), 'hex'),
          TIMESTAMPTZ '2026-08-15 00:00:00Z', TIMESTAMPTZ '2026-08-15 00:00:00Z',
          TIMESTAMPTZ '2026-08-15 00:00:00Z', TIMESTAMPTZ '2026-08-15 00:30:00Z',
          TIMESTAMPTZ '2026-08-15 08:00:00Z',
          '00000000-0000-7000-8000-0000000000a1',
          '00000000-0000-7000-8000-0000000000d1',
          TIMESTAMPTZ '2026-08-15 00:00:00Z'
        );
        INSERT INTO common.audit_events (
          id, organization_id, actor_user_id, action, outcome, correlation_id,
          request_id, reason_code, source, target_domain, target_type, target_id
        ) VALUES (
          '00000000-0000-7000-8000-000000000403', NULL, NULL,
          'auth.sign_in.failed', 'FAILURE', 'wp001-correlation', 'wp001-request',
          'INVALID_CREDENTIALS', 'WEB', 'COMMON', 'user', NULL
        );
      `);
      assert.equal(await query(environment, "SELECT normalized_login_identifier FROM common.user_credentials WHERE id = '00000000-0000-7000-8000-000000000401';"), "active.user@example.test");
      assert.equal(await query(environment, "SELECT encode(token_digest, 'hex') = repeat('33', 32) FROM common.sessions WHERE id = '00000000-0000-7000-8000-000000000402';"), "t");
      assert.equal(await query(environment, "SELECT organization_id IS NULL AND source_metadata = '{}'::jsonb FROM common.audit_events WHERE id = '00000000-0000-7000-8000-000000000403';"), "t");

      const credentialInsert = (id, userId, identifier, status = "ACTIVE", memory = 19_456) => `
        INSERT INTO common.user_credentials (
          id, user_id, normalized_login_identifier, status, password_algorithm,
          password_algorithm_version, password_salt, password_tag, password_memory_kib,
          password_passes, password_parallelism, password_tag_length, password_changed_at
        ) VALUES (
          '${id}', '${userId}', '${identifier}', '${status}', 'ARGON2ID', 19,
          decode(repeat('44', 16), 'hex'), decode(repeat('55', 32), 'hex'),
          ${memory}, 2, 1, 32, CURRENT_TIMESTAMP
        );`;
      await expectSqlFailure(
        environment,
        credentialInsert("00000000-0000-7000-8000-000000000404", "00000000-0000-7000-8000-0000000000c2", "active.user@example.test", "ARCHIVED"),
        "Credential identifier uniqueness across states"
      );
      await expectSqlFailure(
        environment,
        credentialInsert("00000000-0000-7000-8000-000000000405", "00000000-0000-7000-8000-0000000000c2", "weak.user@example.test", "ACTIVE", 19455),
        "Credential Argon2id minimum"
      );
      await expectSqlFailure(environment, "UPDATE common.user_credentials SET normalized_login_identifier = 'changed@example.test' WHERE id = '00000000-0000-7000-8000-000000000401';", "Credential identifier immutability");
      await expectSqlFailure(environment, "UPDATE common.user_credentials SET user_id = '00000000-0000-7000-8000-0000000000c2' WHERE id = '00000000-0000-7000-8000-000000000401';", "Credential user immutability");
      await expectSqlFailure(environment, "DELETE FROM common.user_credentials WHERE id = '00000000-0000-7000-8000-000000000401';", "Ordinary credential deletion");
      await expectSqlFailure(environment, `
        INSERT INTO common.sessions (
          id, user_id, token_digest, authenticated_at, issued_at, last_seen_at,
          idle_expires_at, absolute_expires_at
        ) VALUES (
          '00000000-0000-7000-8000-000000000406',
          '00000000-0000-7000-8000-0000000000c1', decode(repeat('66', 32), 'hex'),
          TIMESTAMPTZ '2026-08-15 00:00:00Z', TIMESTAMPTZ '2026-08-15 00:00:00Z',
          TIMESTAMPTZ '2026-08-15 00:00:00Z', TIMESTAMPTZ '2026-08-15 00:31:00Z',
          TIMESTAMPTZ '2026-08-15 08:00:00Z'
        );`, "Session idle maximum");
      await expectSqlFailure(environment, `
        INSERT INTO common.sessions (
          id, user_id, token_digest, authenticated_at, issued_at, last_seen_at,
          idle_expires_at, absolute_expires_at, active_organization_id,
          active_membership_id, active_organization_selected_at
        ) VALUES (
          '00000000-0000-7000-8000-000000000407',
          '00000000-0000-7000-8000-0000000000c1', decode(repeat('77', 32), 'hex'),
          TIMESTAMPTZ '2026-08-15 00:00:00Z', TIMESTAMPTZ '2026-08-15 00:00:00Z',
          TIMESTAMPTZ '2026-08-15 00:00:00Z', TIMESTAMPTZ '2026-08-15 00:30:00Z',
          TIMESTAMPTZ '2026-08-15 08:00:00Z',
          '00000000-0000-7000-8000-0000000000a1',
          '00000000-0000-7000-8000-0000000000d2',
          TIMESTAMPTZ '2026-08-15 00:00:00Z'
        );`, "Cross-tenant session membership");
      await expectSqlFailure(environment, `
        INSERT INTO common.audit_events (
          id, organization_id, action, outcome, correlation_id, request_id,
          reason_code, source, target_domain, target_type, source_metadata
        ) VALUES (
          '00000000-0000-7000-8000-000000000408', NULL, 'auth.sign_in.failed',
          'FAILURE', 'wp001-secret-correlation', 'wp001-secret-request',
          'INVALID_CREDENTIALS', 'WEB', 'COMMON', 'user',
          '{"loginIdentifier":"hidden@example.test"}'::jsonb
        );`, "Authentication audit secret metadata");
      await expectSqlFailure(environment, `
        INSERT INTO common.audit_events (
          id, organization_id, action, outcome, correlation_id, request_id,
          reason_code, source, target_domain, target_type
        ) VALUES (
          '00000000-0000-7000-8000-000000000409', NULL, 'auth.sign_in.failed',
          'FAILURE', 'wp001-reason-correlation', 'wp001-reason-request',
          'SESSION_REVOKED', 'WEB', 'COMMON', 'user'
        );`, "Authentication audit reason pairing");

      const throttleDigest = "decode(repeat('88', 32), 'hex')";
      const throttleAttempts = await Promise.all(Array.from({ length: 10 }, (_, index) => query(
        environment,
        `SELECT limited FROM common.register_authentication_failure(
          '00000000-0000-7000-8000-${String(500 + index).padStart(12, "0")}',
          'IDENTIFIER', ${throttleDigest}, 10
        );`
      )));
      assert.equal(throttleAttempts.filter((value) => value === "t").length, 1, "Exactly the threshold attempt must start cooldown.");
      assert.equal(await query(environment, `SELECT failure_count FROM common.authentication_throttles WHERE throttle_scope = 'IDENTIFIER' AND key_digest = ${throttleDigest};`), "10");
      assert.equal(await query(environment, `SELECT cooldown_until > CURRENT_TIMESTAMP FROM common.authentication_throttles WHERE throttle_scope = 'IDENTIFIER' AND key_digest = ${throttleDigest};`), "t");

      await query(environment, `
        DELETE FROM common.authentication_throttles;
        DELETE FROM common.sessions WHERE id = '00000000-0000-7000-8000-000000000402';
        INSERT INTO common.organizations (id, code, legal_name, display_name) VALUES
          ('00000000-0000-7000-8000-0000000000a3', 'second-active', 'Second Active Test Organization', 'Second Active'),
          ('00000000-0000-7000-8000-0000000000a4', 'inactive-org', 'Inactive Test Organization', 'Inactive Organization'),
          ('00000000-0000-7000-8000-0000000000a5', 'invited-org', 'Invited Test Organization', 'Invited Organization'),
          ('00000000-0000-7000-8000-0000000000a6', 'suspended-org', 'Suspended Test Organization', 'Suspended Organization'),
          ('00000000-0000-7000-8000-0000000000a7', 'ended-org', 'Ended Test Organization', 'Ended Organization');
        UPDATE common.organizations SET status = 'INACTIVE'
        WHERE id = '00000000-0000-7000-8000-0000000000a4';
        INSERT INTO common.users (id, identity_provider, identity_subject, display_name, status) VALUES
          ('00000000-0000-7000-8000-0000000000c3', 'wp001-test', 'disabled-user', 'Disabled Test User', 'DISABLED');
        INSERT INTO common.memberships (id, organization_id, user_id, status, joined_on, ended_on) VALUES
          ('00000000-0000-7000-8000-0000000000d3', '00000000-0000-7000-8000-0000000000a3', '00000000-0000-7000-8000-0000000000c1', 'ACTIVE', DATE '2026-01-01', NULL),
          ('00000000-0000-7000-8000-0000000000d4', '00000000-0000-7000-8000-0000000000a4', '00000000-0000-7000-8000-0000000000c1', 'ACTIVE', DATE '2026-01-01', NULL),
          ('00000000-0000-7000-8000-0000000000d6', '00000000-0000-7000-8000-0000000000a5', '00000000-0000-7000-8000-0000000000c1', 'INVITED', DATE '2026-01-01', NULL),
          ('00000000-0000-7000-8000-0000000000d7', '00000000-0000-7000-8000-0000000000a6', '00000000-0000-7000-8000-0000000000c1', 'SUSPENDED', DATE '2026-01-01', NULL),
          ('00000000-0000-7000-8000-0000000000d8', '00000000-0000-7000-8000-0000000000a7', '00000000-0000-7000-8000-0000000000c1', 'ENDED', DATE '2026-01-01', DATE '2026-08-01');
      `);

      wp001Pool = new Pool({
        connectionString: migrationEnvironment(environment, port).DATABASE_URL,
        connectionTimeoutMillis: 5_000
      });
      const database = createPostgresCommonDatabase(wp001Pool);
      const password = "WP-001 Unicode café passphrase";
      const storedPassword = await hashPassword(password);
      const disabledStoredPassword = await hashPassword(password);
      assert.equal(
        Buffer.from(storedPassword.salt).equals(Buffer.from(disabledStoredPassword.salt)),
        false,
        "Test credential fixture reused an Argon2id salt."
      );
      await wp001Pool.query(
        `UPDATE common.user_credentials
         SET password_salt = $2::bytea,
             password_tag = $3::bytea,
             password_memory_kib = $4,
             password_passes = $5,
             password_parallelism = $6,
             password_tag_length = $7
         WHERE id = $1::uuid`,
        [
          "00000000-0000-7000-8000-000000000401",
          Buffer.from(disabledStoredPassword.salt),
          Buffer.from(disabledStoredPassword.tag),
          disabledStoredPassword.memoryKiB,
          disabledStoredPassword.passes,
          disabledStoredPassword.parallelism,
          disabledStoredPassword.tagLength
        ]
      );
      await wp001Pool.query(
        `INSERT INTO common.user_credentials (
           id, user_id, normalized_login_identifier, password_algorithm,
           password_algorithm_version, password_salt, password_tag,
           password_memory_kib, password_passes, password_parallelism,
           password_tag_length, password_changed_at
         ) VALUES (
           '00000000-0000-7000-8000-000000000410',
           '00000000-0000-7000-8000-0000000000c3',
           'disabled.user@example.test', 'ARGON2ID', 19,
           $1::bytea, $2::bytea, $3, $4, $5, $6, CURRENT_TIMESTAMP
         )`,
        [
          Buffer.from(storedPassword.salt),
          Buffer.from(storedPassword.tag),
          storedPassword.memoryKiB,
          storedPassword.passes,
          storedPassword.parallelism,
          storedPassword.tagLength
        ]
      );
      const service = await CommonAuthenticationService.create({
        database,
        throttleHmacKey: Buffer.alloc(32, 0x61),
        passwordPolicy: { ...storedPassword, memoryKiB: storedPassword.memoryKiB + 1 },
        identifierFailureLimit: 10,
        sourceFailureLimit: 50
      });
      const evidenceAt = (timestamp, suffix, source = "WEB") => ({
        requestId: `wp001-request-${suffix}`,
        correlationId: `wp001-correlation-${suffix}`,
        referenceTime: new Date(timestamp),
        source
      });

      const raceConnectionString = migrationEnvironment(environment, port).DATABASE_URL;
      const raceThrottleKey = Buffer.alloc(32, 0x64);
      const raceIdentifier = "active.user@example.test";
      const raceSource = "198.51.100.64";
      const raceIdentifierDigest = pseudonymizeThrottleKey(raceThrottleKey, "IDENTIFIER", raceIdentifier);
      for (let index = 0; index < 9; index += 1) {
        await wp001Pool.query(
          `SELECT limited FROM common.register_authentication_failure(
             $1::uuid, 'IDENTIFIER', $2::bytea, 10
           )`,
          [`00000000-0000-7000-8000-${String(640 + index).padStart(12, "0")}`, raceIdentifierDigest]
        );
      }
      const blockerPool = new Pool({
        connectionString: raceConnectionString,
        application_name: "wp001-race-blocker",
        max: 1
      });
      const invalidRacePool = new Pool({
        connectionString: raceConnectionString,
        application_name: "wp001-race-invalid",
        max: 1
      });
      const correctRacePool = new Pool({
        connectionString: raceConnectionString,
        application_name: "wp001-race-correct",
        max: 1
      });
      const invalidRaceService = await CommonAuthenticationService.create({
        database: createPostgresCommonDatabase(invalidRacePool),
        throttleHmacKey: raceThrottleKey,
        identifierFailureLimit: 10,
        sourceFailureLimit: 50
      });
      const correctRaceService = await CommonAuthenticationService.create({
        database: createPostgresCommonDatabase(correctRacePool),
        throttleHmacKey: raceThrottleKey,
        identifierFailureLimit: 10,
        sourceFailureLimit: 50
      });
      const blocker = await blockerPool.connect();
      const capture = (operation) => operation.then(
        (value) => ({ status: "fulfilled", value }),
        (reason) => ({ status: "rejected", reason })
      );
      let invalidRace;
      let correctRace;
      try {
        await blocker.query("BEGIN");
        await blocker.query(
          "SELECT id FROM common.user_credentials WHERE normalized_login_identifier = $1 FOR UPDATE",
          [raceIdentifier]
        );
        invalidRace = capture(invalidRaceService.signIn({
          credentials: { loginIdentifier: raceIdentifier, password: "invalid threshold credential" },
          sourceAddress: raceSource,
          evidence: evidenceAt("2026-08-15T00:50:00.000Z", "race-invalid")
        }));
        await waitForSessionWaitEvent(environment, "wp001-race-invalid", "Lock");
        correctRace = capture(correctRaceService.signIn({
          credentials: { loginIdentifier: raceIdentifier, password },
          sourceAddress: raceSource,
          evidence: evidenceAt("2026-08-15T00:50:01.000Z", "race-correct")
        }));
        await waitForSessionWaitEvent(environment, "wp001-race-correct", "Lock");
        await blocker.query("COMMIT");
        const invalidOutcome = await invalidRace;
        const correctOutcome = await correctRace;
        assert.deepEqual(
          { status: invalidOutcome.status, httpStatus: invalidOutcome.reason?.status, code: invalidOutcome.reason?.code },
          { status: "rejected", httpStatus: 429, code: "RATE_LIMITED" }
        );
        assert.deepEqual(
          { status: correctOutcome.status, httpStatus: correctOutcome.reason?.status, code: correctOutcome.reason?.code },
          { status: "rejected", httpStatus: 429, code: "RATE_LIMITED" },
          "A correct candidate created a session after the competing transaction established cooldown."
        );
        assert.equal(
          await query(environment, "SELECT count(*) FROM common.sessions WHERE user_id = '00000000-0000-7000-8000-0000000000c1';"),
          "0",
          "The throttled correct candidate persisted a session."
        );
      } finally {
        await blocker.query("ROLLBACK").catch(() => undefined);
        blocker.release();
        await Promise.all([blockerPool.end(), invalidRacePool.end(), correctRacePool.end()]);
      }
      await wp001Pool.query("DELETE FROM common.authentication_throttles");

      const firstSignIn = await service.signIn({
        credentials: { loginIdentifier: "active.user@example.test", password },
        sourceAddress: "198.51.100.10",
        evidence: evidenceAt("2026-08-15T01:00:00.000Z", "sign-in")
      });
      await assert.rejects(
        service.signIn({
          credentials: { loginIdentifier: "disabled.user@example.test", password },
          sourceAddress: "198.51.100.11",
          evidence: evidenceAt("2026-08-15T01:00:30.000Z", "disabled-user")
        }),
        { status: 401, code: "INVALID_CREDENTIALS" }
      );
      assert.equal(firstSignIn.principal.activeOrganization, null, "Sign-in selected an organization implicitly.");
      assert.deepEqual(
        firstSignIn.principal.eligibleMemberships.map((membership) => membership.organization.code),
        ["dummy-practice", "second-active"]
      );
      assert.equal(await query(environment, "SELECT password_memory_kib FROM common.user_credentials WHERE id = '00000000-0000-7000-8000-000000000401';"), String(storedPassword.memoryKiB + 1));
      assert.equal(await query(environment, `SELECT count(*) FROM common.sessions WHERE token_digest = decode('${digestSessionToken(firstSignIn.sessionToken).toString("hex")}', 'hex');`), "1");
      assert.equal(await query(environment, `SELECT count(*) FROM common.sessions WHERE encode(token_digest, 'base64') LIKE '%' || '${firstSignIn.sessionToken}' || '%';`), "0");

      await assert.rejects(
        service.tenantContext(firstSignIn.sessionToken, evidenceAt("2026-08-15T01:01:00.000Z", "missing-context")),
        { status: 403, code: "ACTIVE_ORGANIZATION_REQUIRED" }
      );
      assert.equal(await query(environment, "SELECT count(*) FROM common.audit_events WHERE action = 'organization.membership.access_denied' AND reason_code = 'ACTIVE_ORGANIZATION_REQUIRED' AND organization_id IS NULL;"), "1");
      await assert.rejects(
        service.selectActiveOrganization(
          firstSignIn.sessionToken,
          "00000000-0000-7000-8000-0000000000a2",
          evidenceAt("2026-08-15T01:02:00.000Z", "outsider")
        ),
        { status: 404, code: "RESOURCE_NOT_FOUND" }
      );
      await assert.rejects(
        service.selectActiveOrganization(
          firstSignIn.sessionToken,
          "00000000-0000-7000-8000-0000000000a4",
          evidenceAt("2026-08-15T01:02:10.000Z", "organization-inactive")
        ),
        { status: 403, code: "ORGANIZATION_INACTIVE" }
      );
      await assert.rejects(
        service.selectActiveOrganization(
          firstSignIn.sessionToken,
          "00000000-0000-7000-8000-0000000000a6",
          evidenceAt("2026-08-15T01:02:20.000Z", "membership-suspended")
        ),
        { status: 403, code: "MEMBERSHIP_INACTIVE" }
      );
      const selected = await service.selectActiveOrganization(
        firstSignIn.sessionToken,
        "00000000-0000-7000-8000-0000000000a3",
        evidenceAt("2026-08-15T01:03:00.000Z", "select")
      );
      assert.equal(selected.principal.activeOrganization.organizationId, "00000000-0000-7000-8000-0000000000a3");
      await assert.rejects(
        service.currentPrincipal(firstSignIn.sessionToken, evidenceAt("2026-08-15T01:04:00.000Z", "replaced")),
        { status: 401, code: "SESSION_REVOKED" }
      );
      const trustedContext = await service.tenantContext(
        selected.sessionToken,
        evidenceAt("2026-08-15T01:05:00.000Z", "tenant")
      );
      assert.deepEqual({
        userId: trustedContext.authenticatedUserId,
        organizationId: trustedContext.activeOrganizationId,
        membershipId: trustedContext.actingMembershipId
      }, {
        userId: "00000000-0000-7000-8000-0000000000c1",
        organizationId: "00000000-0000-7000-8000-0000000000a3",
        membershipId: "00000000-0000-7000-8000-0000000000d3"
      });
      await wp001Pool.query("UPDATE common.memberships SET status = 'SUSPENDED' WHERE id = '00000000-0000-7000-8000-0000000000d3'");
      await assert.rejects(
        service.tenantContext(selected.sessionToken, evidenceAt("2026-08-15T01:06:00.000Z", "membership-inactive")),
        { status: 403, code: "MEMBERSHIP_INACTIVE" }
      );
      assert.equal(await query(environment, "SELECT count(*) FROM common.audit_events WHERE action = 'organization.membership.access_denied' AND reason_code = 'MEMBERSHIP_INACTIVE' AND organization_id = '00000000-0000-7000-8000-0000000000a3';"), "1");
      await wp001Pool.query("UPDATE common.memberships SET status = 'ACTIVE' WHERE id = '00000000-0000-7000-8000-0000000000d3'");

      const renewed = await service.renewSession(
        selected.sessionToken,
        evidenceAt("2026-08-15T01:07:00.000Z", "renew")
      );
      await assert.rejects(
        service.currentPrincipal(selected.sessionToken, evidenceAt("2026-08-15T01:08:00.000Z", "renewed-old")),
        { status: 401, code: "SESSION_REVOKED" }
      );
      assert.equal(await query(environment, `
        SELECT count(DISTINCT absolute_expires_at)
        FROM common.sessions
        WHERE user_id = '00000000-0000-7000-8000-0000000000c1';
      `), "1", "Session renewal changed the original absolute expiry.");
      await wp001Pool.query("UPDATE common.users SET status = 'DISABLED' WHERE id = '00000000-0000-7000-8000-0000000000c1'");
      const inactiveSessionBefore = await wp001Pool.query(
        "SELECT id::text, status, encode(token_digest, 'hex') AS token_digest FROM common.sessions WHERE token_digest = $1::bytea",
        [digestSessionToken(renewed.sessionToken)]
      );
      await assert.rejects(
        service.selectActiveOrganization(
          renewed.sessionToken,
          "00000000-0000-7000-8000-00000000ffff",
          evidenceAt("2026-08-15T01:08:30.000Z", "selection-user-inactive")
        ),
        { status: 403, code: "USER_INACTIVE" }
      );
      const inactiveSelectionAudit = await wp001Pool.query(
        `SELECT
           organization_id,
           actor_user_id::text AS actor_user_id,
           outcome,
           reason_code,
           target_id,
           change_summary,
           source_metadata
         FROM common.audit_events
         WHERE request_id = 'wp001-request-selection-user-inactive'`
      );
      assert.deepEqual(inactiveSelectionAudit.rows, [{
        organization_id: null,
        actor_user_id: "00000000-0000-7000-8000-0000000000c1",
        outcome: "DENIED",
        reason_code: "USER_INACTIVE",
        target_id: null,
        change_summary: {},
        source_metadata: {}
      }]);
      const inactiveSessionAfter = await wp001Pool.query(
        "SELECT id::text, status, encode(token_digest, 'hex') AS token_digest FROM common.sessions WHERE token_digest = $1::bytea",
        [digestSessionToken(renewed.sessionToken)]
      );
      assert.deepEqual(inactiveSessionAfter.rows, inactiveSessionBefore.rows, "Inactive selection rotated or changed the session.");
      await assert.rejects(
        service.currentPrincipal(renewed.sessionToken, evidenceAt("2026-08-15T01:09:00.000Z", "user-inactive")),
        { status: 403, code: "USER_INACTIVE" }
      );
      assert.equal(await query(environment, "SELECT count(*) FROM common.audit_events WHERE request_id = 'wp001-request-user-inactive' AND action = 'organization.context.selection_denied';"), "0", "An unrelated protected route emitted an organization-selection event.");
      await wp001Pool.query("UPDATE common.users SET status = 'ACTIVE' WHERE id = '00000000-0000-7000-8000-0000000000c1'");
      await wp001Pool.query("UPDATE common.user_credentials SET status = 'DISABLED', disabled_at = CURRENT_TIMESTAMP WHERE id = '00000000-0000-7000-8000-000000000401'");
      await assert.rejects(
        service.signIn({
          credentials: { loginIdentifier: "active.user@example.test", password },
          sourceAddress: "198.51.100.18",
          evidence: evidenceAt("2026-08-15T01:10:00.000Z", "credential-disabled")
        }),
        { status: 401, code: "INVALID_CREDENTIALS" }
      );
      await wp001Pool.query("UPDATE common.user_credentials SET status = 'ACTIVE', disabled_at = NULL WHERE id = '00000000-0000-7000-8000-000000000401'");
      await assert.rejects(
        service.currentPrincipal(renewed.sessionToken, evidenceAt("2026-08-15T01:38:00.000Z", "expired")),
        { status: 401, code: "SESSION_EXPIRED" }
      );
      assert.equal(await query(environment, `SELECT status FROM common.sessions WHERE token_digest = decode('${digestSessionToken(renewed.sessionToken).toString("hex")}', 'hex');`), "EXPIRED");
      assert.equal(await query(environment, "SELECT count(*) FROM common.audit_events WHERE action = 'auth.session.expired' AND reason_code = 'SESSION_EXPIRED';"), "1");

      const parallelSessions = await Promise.all(Array.from({ length: 6 }, (_, index) => service.signIn({
        credentials: { loginIdentifier: "active.user@example.test", password },
        sourceAddress: `198.51.100.${20 + index}`,
        evidence: evidenceAt(`2026-08-15T01:${String(10 + index).padStart(2, "0")}:00.000Z`, `parallel-${index}`)
      })));
      assert.equal(await query(environment, "SELECT count(*) FROM common.sessions WHERE user_id = '00000000-0000-7000-8000-0000000000c1' AND status = 'ACTIVE';"), "5");
      assert.equal(await query(environment, "SELECT count(*) FROM common.audit_events WHERE action = 'auth.session.revoked' AND reason_code = 'SESSION_REVOKED';"), "1");
      assert.equal(await query(environment, "SELECT count(*) FROM common.audit_events WHERE action LIKE 'auth.%' AND (change_summary <> '{}'::jsonb OR source_metadata <> '{}'::jsonb);"), "0");
      const activeIdentifierDigest = pseudonymizeThrottleKey(
        Buffer.alloc(32, 0x61),
        "IDENTIFIER",
        "active.user@example.test"
      );
      assert.equal(await query(environment, `SELECT count(*) FROM common.authentication_throttles WHERE throttle_scope = 'IDENTIFIER' AND key_digest = decode('${activeIdentifierDigest.toString("hex")}', 'hex');`), "0", "Successful authentication did not reset its identifier counter.");
      let activeParallelSession;
      for (const result of parallelSessions) {
        const status = await wp001Pool.query(
          "SELECT status FROM common.sessions WHERE token_digest = $1::bytea",
          [digestSessionToken(result.sessionToken)]
        );
        if (status.rows[0]?.status === "ACTIVE") {
          activeParallelSession = result;
          break;
        }
      }
      assert.ok(activeParallelSession);
      await service.signOut(
        undefined,
        evidenceAt("2026-08-15T01:19:00.000Z", "sign-out-missing")
      );
      await service.signOut(
        "A".repeat(43),
        evidenceAt("2026-08-15T01:19:10.000Z", "sign-out-invalid")
      );
      await service.signOut(
        firstSignIn.sessionToken,
        evidenceAt("2026-08-15T01:19:20.000Z", "sign-out-revoked")
      );
      await service.signOut(
        renewed.sessionToken,
        evidenceAt("2026-08-15T01:19:30.000Z", "sign-out-expired")
      );
      await service.signOut(
        activeParallelSession.sessionToken,
        evidenceAt("2026-08-15T01:20:00.000Z", "sign-out")
      );
      await service.signOut(
        activeParallelSession.sessionToken,
        evidenceAt("2026-08-15T01:20:10.000Z", "sign-out-repeat")
      );
      const signOutAudits = await wp001Pool.query(
        `SELECT
           request_id,
           organization_id,
           actor_user_id,
           action,
           outcome,
           reason_code,
           target_id,
           change_summary,
           source_metadata
         FROM common.audit_events
         WHERE request_id IN (
           'wp001-request-sign-out-missing',
           'wp001-request-sign-out-invalid',
           'wp001-request-sign-out-revoked',
           'wp001-request-sign-out-expired',
           'wp001-request-sign-out',
           'wp001-request-sign-out-repeat'
         )
         ORDER BY request_id`
      );
      assert.equal(signOutAudits.rowCount, 6, "A sign-out outcome emitted zero or duplicate audit events.");
      const absentAudits = signOutAudits.rows.filter((row) => row.reason_code === "SESSION_ABSENT");
      assert.deepEqual(
        absentAudits.map((row) => row.request_id),
        [
          "wp001-request-sign-out-expired",
          "wp001-request-sign-out-invalid",
          "wp001-request-sign-out-missing",
          "wp001-request-sign-out-repeat",
          "wp001-request-sign-out-revoked"
        ]
      );
      for (const audit of absentAudits) {
        assert.deepEqual({
          organizationId: audit.organization_id,
          actorUserId: audit.actor_user_id,
          action: audit.action,
          outcome: audit.outcome,
          reasonCode: audit.reason_code,
          targetId: audit.target_id,
          changeSummary: audit.change_summary,
          sourceMetadata: audit.source_metadata
        }, {
          organizationId: null,
          actorUserId: null,
          action: "auth.sign_out.succeeded",
          outcome: "SUCCESS",
          reasonCode: "SESSION_ABSENT",
          targetId: null,
          changeSummary: {},
          sourceMetadata: {}
        });
      }
      const serializedAbsentAudits = JSON.stringify(absentAudits);
      for (const secret of [
        activeParallelSession.sessionToken,
        "A".repeat(43),
        digestSessionToken(activeParallelSession.sessionToken).toString("hex"),
        "__Host-platform_session",
        "x-csrf-token"
      ]) {
        assert.equal(serializedAbsentAudits.includes(secret), false, "An absence audit exposed secret material.");
      }
      assert.deepEqual(
        signOutAudits.rows.filter((row) => row.reason_code === "SESSION_REVOKED").map((row) => ({
          requestId: row.request_id,
          action: row.action,
          outcome: row.outcome
        })),
        [{ requestId: "wp001-request-sign-out", action: "auth.sign_out.succeeded", outcome: "SUCCESS" }],
        "Valid sign-out did not emit exactly one SESSION_REVOKED audit event."
      );
      assert.equal(await service.revokeAllUserSessions(
        "00000000-0000-7000-8000-0000000000c1",
        "PASSWORD_CHANGED",
        evidenceAt("2026-08-15T01:21:00.000Z", "revoke-all")
      ), 4);
      assert.equal(await query(environment, "SELECT count(*) FROM common.sessions WHERE user_id = '00000000-0000-7000-8000-0000000000c1' AND status = 'ACTIVE';"), "0");

      const routeOrigin = "https://wp001.example.test";
      wp001Router = await createCommonAuthenticationRouter({
        environment: "test",
        databaseUrl: migrationEnvironment(environment, port).DATABASE_URL,
        csrfSigningKey: Buffer.alloc(32, 0x71),
        throttleHmacKey: Buffer.alloc(32, 0x72),
        allowedOrigins: new Set([routeOrigin]),
        trustedProxyAddresses: new Set(["127.0.0.1"]),
        secureCookie: false,
        identifierFailureLimit: 10,
        sourceFailureLimit: 50
      });
      wp001HttpServer = createServer(async (request, response) => {
        if (!await wp001Router.handle(request, response)) {
          response.writeHead(404).end();
        }
      });
      await new Promise((resolve, reject) => {
        wp001HttpServer.once("error", reject);
        wp001HttpServer.listen(0, "127.0.0.1", resolve);
      });
      const address = wp001HttpServer.address();
      assert.ok(address && typeof address === "object");
      const routeRoot = `http://127.0.0.1:${address.port}`;
      const browserEvidence = { origin: routeOrigin, "sec-fetch-site": "same-origin" };
      const csrfResponse = await fetch(`${routeRoot}/api/v1/auth/csrf`, { headers: browserEvidence });
      assert.equal(csrfResponse.status, 204);
      const csrfProof = csrfResponse.headers.get("x-csrf-token");
      assert.ok(csrfProof);
      const routeAbsentBefore = await query(environment, "SELECT count(*) FROM common.audit_events WHERE action = 'auth.sign_out.succeeded' AND reason_code = 'SESSION_ABSENT';");
      const routeAbsentSignOut = await fetch(`${routeRoot}/api/v1/auth/sign-out`, {
        method: "POST",
        headers: { ...browserEvidence, "x-csrf-token": csrfProof }
      });
      assert.equal(routeAbsentSignOut.status, 204);
      assert.equal(routeAbsentSignOut.headers.get("cache-control"), "no-store");
      const routeClearingCookie = routeAbsentSignOut.headers.get("set-cookie");
      for (const value of [
        "__Host-platform_session=",
        "Path=/",
        "HttpOnly",
        "SameSite=Lax",
        "Max-Age=0",
        "Expires=Thu, 01 Jan 1970 00:00:00 GMT"
      ]) assert.match(routeClearingCookie, new RegExp(value.replaceAll("/", "\\/"), "i"));
      assert.equal(
        await query(environment, "SELECT count(*) FROM common.audit_events WHERE action = 'auth.sign_out.succeeded' AND reason_code = 'SESSION_ABSENT';"),
        String(Number(routeAbsentBefore) + 1),
        "The public missing-session sign-out did not persist one SESSION_ABSENT audit event."
      );
      const routeSignIn = await fetch(`${routeRoot}/api/v1/auth/sign-in`, {
        method: "POST",
        headers: {
          ...browserEvidence,
          "x-csrf-token": csrfProof,
          "content-type": "application/json"
        },
        body: JSON.stringify({ loginIdentifier: "  ACTIVE.USER@EXAMPLE.TEST  ", password })
      });
      assert.equal(routeSignIn.status, 200);
      assert.equal(routeSignIn.headers.get("cache-control"), "no-store");
      const routeSignInPrincipal = await routeSignIn.json();
      assert.equal(routeSignInPrincipal.activeOrganization, null);
      const initialCookie = routeSignIn.headers.get("set-cookie")?.split(";")[0];
      assert.match(initialCookie, /^__Host-platform_session=[A-Za-z0-9_-]{43}$/);
      const organizationsResponse = await fetch(`${routeRoot}/api/v1/organizations`, {
        headers: { ...browserEvidence, cookie: initialCookie }
      });
      assert.equal(organizationsResponse.status, 200);
      assert.deepEqual(
        (await organizationsResponse.json()).map((organization) => organization.code),
        ["dummy-practice", "second-active"]
      );
      const routeSelection = await fetch(`${routeRoot}/api/v1/auth/active-organization`, {
        method: "PUT",
        headers: {
          ...browserEvidence,
          "x-csrf-token": csrfProof,
          "content-type": "application/json",
          cookie: initialCookie
        },
        body: JSON.stringify({ organizationId: "00000000-0000-7000-8000-0000000000a3" })
      });
      assert.equal(routeSelection.status, 200);
      assert.equal((await routeSelection.json()).activeOrganization.organizationId, "00000000-0000-7000-8000-0000000000a3");
      const selectedCookie = routeSelection.headers.get("set-cookie")?.split(";")[0];
      assert.match(selectedCookie, /^__Host-platform_session=[A-Za-z0-9_-]{43}$/);
      assert.notEqual(selectedCookie, initialCookie);
      const replacedRouteSession = await fetch(`${routeRoot}/api/v1/auth/session`, {
        headers: { ...browserEvidence, cookie: initialCookie }
      });
      assert.equal(replacedRouteSession.status, 401);
      assert.equal((await replacedRouteSession.json()).code, "SESSION_REVOKED");
      const routeSignOut = await fetch(`${routeRoot}/api/v1/auth/sign-out`, {
        method: "POST",
        headers: {
          ...browserEvidence,
          "x-csrf-token": csrfProof,
          cookie: selectedCookie
        }
      });
      assert.equal(routeSignOut.status, 204);
      assert.match(routeSignOut.headers.get("set-cookie"), /Max-Age=0/);
      const signedOutRouteSession = await fetch(`${routeRoot}/api/v1/auth/session`, {
        headers: { ...browserEvidence, cookie: selectedCookie }
      });
      assert.equal(signedOutRouteSession.status, 401);
      assert.equal((await signedOutRouteSession.json()).code, "SESSION_REVOKED");
      await new Promise((resolve, reject) => wp001HttpServer.close((error) => error ? reject(error) : resolve()));
      wp001HttpServer = undefined;
      await wp001Router.close();
      wp001Router = undefined;

      const throttledService = await CommonAuthenticationService.create({
        database,
        throttleHmacKey: Buffer.alloc(32, 0x62),
        identifierFailureLimit: 2,
        sourceFailureLimit: 2
      });
      await assert.rejects(
        throttledService.signIn({
          credentials: { loginIdentifier: "unknown@example.test", password: "not a valid password" },
          sourceAddress: "203.0.113.20",
          evidence: evidenceAt("2026-08-15T02:00:00.000Z", "unknown-one")
        }),
        { status: 401, code: "INVALID_CREDENTIALS" }
      );
      await assert.rejects(
        throttledService.signIn({
          credentials: { loginIdentifier: "unknown@example.test", password: "not a valid password" },
          sourceAddress: "203.0.113.20",
          evidence: evidenceAt("2026-08-15T02:01:00.000Z", "unknown-two")
        }),
        (error) => error?.status === 429 && error?.code === "RATE_LIMITED" && error?.retryAfterSeconds > 0
      );
      const unknownIdentifierDigest = pseudonymizeThrottleKey(
        Buffer.alloc(32, 0x62),
        "IDENTIFIER",
        "unknown@example.test"
      );
      const unknownSourceDigest = pseudonymizeThrottleKey(
        Buffer.alloc(32, 0x62),
        "SOURCE",
        "203.0.113.20"
      );
      assert.equal(await query(environment, `
        SELECT count(*)
        FROM common.authentication_throttles
        WHERE (throttle_scope = 'IDENTIFIER' AND key_digest = decode('${unknownIdentifierDigest.toString("hex")}', 'hex'))
           OR (throttle_scope = 'SOURCE' AND key_digest = decode('${unknownSourceDigest.toString("hex")}', 'hex'));
      `), "2");
      assert.equal(await query(environment, "SELECT count(*) FROM information_schema.columns WHERE table_schema = 'common' AND table_name = 'authentication_throttles' AND column_name ILIKE '%identifier%';"), "0");

      const sharedSourceService = await CommonAuthenticationService.create({
        database,
        throttleHmacKey: Buffer.alloc(32, 0x63),
        identifierFailureLimit: 10,
        sourceFailureLimit: 2
      });
      await assert.rejects(
        sharedSourceService.signIn({
          credentials: { loginIdentifier: "first.nat.user@example.test", password: "not a valid password" },
          sourceAddress: "203.0.113.30",
          evidence: evidenceAt("2026-08-15T02:02:00.000Z", "nat-one")
        }),
        { status: 401, code: "INVALID_CREDENTIALS" }
      );
      await assert.rejects(
        sharedSourceService.signIn({
          credentials: { loginIdentifier: "second.nat.user@example.test", password: "not a valid password" },
          sourceAddress: "203.0.113.30",
          evidence: evidenceAt("2026-08-15T02:03:00.000Z", "nat-two")
        }),
        (error) => error?.status === 429 && error?.code === "RATE_LIMITED" && error?.retryAfterSeconds > 0
      );
      const sharedSourceDigest = pseudonymizeThrottleKey(
        Buffer.alloc(32, 0x63),
        "SOURCE",
        "203.0.113.30"
      );
      assert.equal(await query(environment, `
        SELECT failure_count::text || ':' || (cooldown_until > CURRENT_TIMESTAMP)::text
        FROM common.authentication_throttles
        WHERE throttle_scope = 'SOURCE'
          AND key_digest = decode('${sharedSourceDigest.toString("hex")}', 'hex');
      `), "2:true", "Shared-source/NAT failures were not accumulated across identifiers.");

      const lockOrderCalls = [];
      const lockOrderDatabase = {
        query: database.query,
        transaction: (operation) => database.transaction((transaction) => operation({
          query(statement, parameters) {
            if (statement === "SELECT pg_advisory_xact_lock($1::bigint)") lockOrderCalls.push(parameters[0]);
            return transaction.query(statement, parameters);
          }
        }))
      };
      const lockOrderService = await CommonAuthenticationService.create({
        database: lockOrderDatabase,
        throttleHmacKey: Buffer.alloc(32, 0x65),
        identifierFailureLimit: 10,
        sourceFailureLimit: 50
      });
      await assert.rejects(
        lockOrderService.signIn({
          credentials: { loginIdentifier: "lock.order@example.test", password: "invalid lock-order credential" },
          sourceAddress: "203.0.113.65",
          evidence: evidenceAt("2026-08-15T02:04:00.000Z", "lock-order")
        }),
        { status: 401, code: "INVALID_CREDENTIALS" }
      );
      assert.deepEqual(
        lockOrderCalls,
        ["-3038155233759106002", "4533059639065546914"],
        "Identifier and source advisory locks were not acquired once in deterministic numeric order."
      );

      const expiryKey = Buffer.alloc(32, 0x66);
      const expiryService = await CommonAuthenticationService.create({
        database,
        throttleHmacKey: expiryKey,
        identifierFailureLimit: 10,
        sourceFailureLimit: 2
      });
      const resetIdentifierDigest = pseudonymizeThrottleKey(expiryKey, "IDENTIFIER", "active.user@example.test");
      await wp001Pool.query(
        "SELECT limited FROM common.register_authentication_failure($1::uuid, 'IDENTIFIER', $2::bytea, 10)",
        ["00000000-0000-7000-8000-000000000660", resetIdentifierDigest]
      );
      assert.equal(await query(environment, `SELECT failure_count FROM common.authentication_throttles WHERE throttle_scope = 'IDENTIFIER' AND key_digest = decode('${resetIdentifierDigest.toString("hex")}', 'hex');`), "1");
      await expiryService.signIn({
        credentials: { loginIdentifier: "active.user@example.test", password },
        sourceAddress: "203.0.113.66",
        evidence: evidenceAt("2026-08-15T02:05:00.000Z", "identifier-reset")
      });
      assert.equal(await query(environment, `SELECT count(*) FROM common.authentication_throttles WHERE throttle_scope = 'IDENTIFIER' AND key_digest = decode('${resetIdentifierDigest.toString("hex")}', 'hex');`), "0", "A valid success did not reset its active identifier counter.");

      const expiredIdentifierDigest = pseudonymizeThrottleKey(expiryKey, "IDENTIFIER", "active.user@example.test");
      await wp001Pool.query(
        "SELECT limited FROM common.register_authentication_failure($1::uuid, 'IDENTIFIER', $2::bytea, 1)",
        ["00000000-0000-7000-8000-000000000661", expiredIdentifierDigest]
      );
      await wp001Pool.query(
        `UPDATE common.authentication_throttles
         SET window_started_at = CURRENT_TIMESTAMP - INTERVAL '40 minutes',
             last_failed_at = CURRENT_TIMESTAMP - INTERVAL '39 minutes',
             cooldown_until = CURRENT_TIMESTAMP - INTERVAL '20 minutes',
             expires_at = CURRENT_TIMESTAMP - INTERVAL '1 minute'
         WHERE throttle_scope = 'IDENTIFIER' AND key_digest = $1::bytea`,
        [expiredIdentifierDigest]
      );
      await expiryService.signIn({
        credentials: { loginIdentifier: "active.user@example.test", password },
        sourceAddress: "203.0.113.67",
        evidence: evidenceAt("2026-08-15T02:06:00.000Z", "identifier-expired")
      });
      assert.equal(await query(environment, `SELECT count(*) FROM common.authentication_throttles WHERE throttle_scope = 'IDENTIFIER' AND key_digest = decode('${expiredIdentifierDigest.toString("hex")}', 'hex');`), "0", "Expired identifier cooldown remained effective.");

      const expiredSource = "203.0.113.68";
      const expiredSourceDigest = pseudonymizeThrottleKey(expiryKey, "SOURCE", expiredSource);
      await wp001Pool.query(
        "SELECT limited FROM common.register_authentication_failure($1::uuid, 'SOURCE', $2::bytea, 1)",
        ["00000000-0000-7000-8000-000000000662", expiredSourceDigest]
      );
      await wp001Pool.query(
        `UPDATE common.authentication_throttles
         SET window_started_at = CURRENT_TIMESTAMP - INTERVAL '40 minutes',
             last_failed_at = CURRENT_TIMESTAMP - INTERVAL '39 minutes',
             cooldown_until = CURRENT_TIMESTAMP - INTERVAL '20 minutes',
             expires_at = CURRENT_TIMESTAMP - INTERVAL '1 minute'
         WHERE throttle_scope = 'SOURCE' AND key_digest = $1::bytea`,
        [expiredSourceDigest]
      );
      await assert.rejects(
        expiryService.signIn({
          credentials: { loginIdentifier: "expired.source.unknown@example.test", password: "invalid source-expiry credential" },
          sourceAddress: expiredSource,
          evidence: evidenceAt("2026-08-15T02:07:00.000Z", "source-expired")
        }),
        { status: 401, code: "INVALID_CREDENTIALS" }
      );
      assert.equal(await query(environment, `
        SELECT failure_count::text || ':' || (cooldown_until IS NULL)::text
        FROM common.authentication_throttles
        WHERE throttle_scope = 'SOURCE'
          AND key_digest = decode('${expiredSourceDigest.toString("hex")}', 'hex');
      `), "1:true", "Expired source cooldown did not restart from the first failure.");

      const timingCredential = await wp001Pool.query(
        `SELECT
           password_salt,
           password_tag,
           password_memory_kib,
           password_passes,
           password_parallelism,
           password_tag_length
         FROM common.user_credentials
         WHERE normalized_login_identifier = 'active.user@example.test'`
      );
      const timingRow = timingCredential.rows[0];
      const equivalentService = await CommonAuthenticationService.create({
        database,
        throttleHmacKey: Buffer.alloc(32, 0x67),
        dummyPasswordHash: {
          algorithm: "ARGON2ID",
          version: 19,
          salt: timingRow.password_salt,
          tag: timingRow.password_tag,
          memoryKiB: timingRow.password_memory_kib,
          passes: timingRow.password_passes,
          parallelism: timingRow.password_parallelism,
          tagLength: timingRow.password_tag_length
        },
        identifierFailureLimit: 10,
        sourceFailureLimit: 50
      });
      const equivalentOutcomes = [];
      for (const candidate of [
        { identifier: "active.user@example.test", source: "203.0.113.69", suffix: "equivalent-existing" },
        { identifier: "absent.user@example.test", source: "203.0.113.70", suffix: "equivalent-absent" }
      ]) {
        try {
          await equivalentService.signIn({
            credentials: { loginIdentifier: candidate.identifier, password: "same invalid credential" },
            sourceAddress: candidate.source,
            evidence: evidenceAt("2026-08-15T02:08:00.000Z", candidate.suffix)
          });
          assert.fail("Invalid credentials unexpectedly authenticated.");
        } catch (error) {
          equivalentOutcomes.push({ status: error.status, code: error.code, retryAfterSeconds: error.retryAfterSeconds ?? null });
        }
      }
      assert.deepEqual(equivalentOutcomes, [
        { status: 401, code: "INVALID_CREDENTIALS", retryAfterSeconds: null },
        { status: 401, code: "INVALID_CREDENTIALS", retryAfterSeconds: null }
      ]);
      const equivalentAudits = await wp001Pool.query(
        `SELECT request_id, reason_code, actor_user_id, target_id, change_summary, source_metadata
         FROM common.audit_events
         WHERE request_id IN ('wp001-request-equivalent-existing', 'wp001-request-equivalent-absent')
         ORDER BY request_id`
      );
      assert.deepEqual(equivalentAudits.rows, [
        {
          request_id: "wp001-request-equivalent-absent",
          reason_code: "INVALID_CREDENTIALS",
          actor_user_id: null,
          target_id: null,
          change_summary: {},
          source_metadata: {}
        },
        {
          request_id: "wp001-request-equivalent-existing",
          reason_code: "INVALID_CREDENTIALS",
          actor_user_id: null,
          target_id: null,
          change_summary: {},
          source_metadata: {}
        }
      ]);
      for (const candidate of [
        { scope: "IDENTIFIER", digest: pseudonymizeThrottleKey(Buffer.alloc(32, 0x67), "IDENTIFIER", "active.user@example.test") },
        { scope: "SOURCE", digest: pseudonymizeThrottleKey(Buffer.alloc(32, 0x67), "SOURCE", "203.0.113.69") },
        { scope: "IDENTIFIER", digest: pseudonymizeThrottleKey(Buffer.alloc(32, 0x67), "IDENTIFIER", "absent.user@example.test") },
        { scope: "SOURCE", digest: pseudonymizeThrottleKey(Buffer.alloc(32, 0x67), "SOURCE", "203.0.113.70") }
      ]) {
        assert.equal(await query(environment, `SELECT failure_count FROM common.authentication_throttles WHERE throttle_scope = '${candidate.scope}' AND key_digest = decode('${candidate.digest.toString("hex")}', 'hex');`), "1");
      }

      const rbac = new CommonOrganizationRbacService({ database });
      const wp002Evidence = (timestamp, suffix) => ({
        requestId: `wp002-request-${suffix}`,
        correlationId: `wp002-correlation-${suffix}`,
        referenceTime: new Date(timestamp),
        source: "SYSTEM"
      });
      const insertContextSession = async ({ userId, organizationId, membershipId, timestamp, fill }) => {
        const sessionId = randomUUID();
        const issuedAt = new Date(timestamp);
        const idleExpiresAt = new Date(issuedAt.getTime() + 30 * 60 * 1_000);
        const absoluteExpiresAt = new Date(issuedAt.getTime() + 8 * 60 * 60 * 1_000);
        await wp001Pool.query(
          `INSERT INTO common.sessions (
             id, user_id, token_digest, status, authenticated_at, issued_at, last_seen_at,
             idle_expires_at, absolute_expires_at, active_organization_id,
             active_membership_id, active_organization_selected_at
           ) VALUES (
             $1::uuid, $2::uuid, $3::bytea, 'ACTIVE', $4::timestamptz, $4::timestamptz,
             $4::timestamptz, $5::timestamptz, $6::timestamptz, $7::uuid, $8::uuid, $4::timestamptz
           )`,
          [sessionId, userId, Buffer.alloc(32, fill), issuedAt.toISOString(), idleExpiresAt.toISOString(), absoluteExpiresAt.toISOString(), organizationId, membershipId]
        );
        return sessionId;
      };
      const insertAuthenticatedContextSession = async ({ userId, organizationId, membershipId, timestamp, fill }) => {
        const sessionId = randomUUID();
        const sessionToken = Buffer.alloc(32, fill).toString("base64url");
        const issuedAt = new Date(timestamp);
        const idleExpiresAt = new Date(issuedAt.getTime() + 30 * 60 * 1_000);
        const absoluteExpiresAt = new Date(issuedAt.getTime() + 8 * 60 * 60 * 1_000);
        await wp001Pool.query(
          `INSERT INTO common.sessions (
             id, user_id, token_digest, status, authenticated_at, issued_at, last_seen_at,
             idle_expires_at, absolute_expires_at, active_organization_id,
             active_membership_id, active_organization_selected_at
           ) VALUES (
             $1::uuid, $2::uuid, $3::bytea, 'ACTIVE', $4::timestamptz, $4::timestamptz,
             $4::timestamptz, $5::timestamptz, $6::timestamptz, $7::uuid, $8::uuid, $4::timestamptz
           )`,
          [
            sessionId,
            userId,
            digestSessionToken(sessionToken),
            issuedAt.toISOString(),
            idleExpiresAt.toISOString(),
            absoluteExpiresAt.toISOString(),
            organizationId,
            membershipId
          ]
        );
        return { sessionId, sessionToken };
      };
      const tenantContext = ({ userId, organizationId, membershipId, sessionId, timestamp, suffix }) => ({
        authenticatedUserId: userId,
        sessionId,
        activeOrganizationId: organizationId,
        actingMembershipId: membershipId,
        requestId: `wp002-request-${suffix}`,
        correlationId: `wp002-correlation-${suffix}`,
        referenceTime: new Date(timestamp)
      });
      const assertAuditedMutationNotFound = async ({ context, targetType, suppliedIdentifiers, operation }) => {
        await assert.rejects(operation(), { status: 404, code: "RESOURCE_NOT_FOUND" });
        const audits = await wp001Pool.query(
          `SELECT
             organization_id::text AS "organizationId",
             actor_user_id::text AS "actorUserId",
             actor_membership_id::text AS "actorMembershipId",
             action,
             outcome,
             correlation_id AS "correlationId",
             request_id AS "requestId",
             reason_code AS "reasonCode",
             source,
             target_type AS "targetType",
             target_id::text AS "targetId",
             change_summary AS "changeSummary",
             source_metadata AS "sourceMetadata"
           FROM common.audit_events
           WHERE request_id = $1
             AND action = 'administration.mutation.denied'`,
          [context.requestId]
        );
        assert.deepEqual(audits.rows, [{
          organizationId: context.activeOrganizationId,
          actorUserId: context.authenticatedUserId,
          actorMembershipId: context.actingMembershipId,
          action: "administration.mutation.denied",
          outcome: "DENIED",
          correlationId: context.correlationId,
          requestId: context.requestId,
          reasonCode: "RESOURCE_NOT_FOUND",
          source: "WEB",
          targetType,
          targetId: null,
          changeSummary: {},
          sourceMetadata: {}
        }]);
        const serialized = JSON.stringify(audits.rows);
        for (const suppliedIdentifier of suppliedIdentifiers) {
          assert.equal(serialized.includes(suppliedIdentifier), false, "A denial audit retained an unvalidated supplied identifier.");
        }
        assert.doesNotMatch(serialized, /email|username|credential|password|token|cookie|csrf|secret|sourceAddress/i);
      };

      const foundation = await rbac.createOrganization({
        code: "wp002-test",
        legalName: "WP-002 Test Organization",
        displayName: "WP-002 Test",
        timezone: "Asia/Kathmandu",
        defaultCurrency: "NPR",
        firstOwnerUserId: "00000000-0000-7000-8000-0000000000c1",
        expectedFirstOwnerUserVersion: 1,
        staffCode: "OWNER-001",
        jobTitle: "Test Owner",
        joinedOn: "2026-08-15",
        evidence: wp002Evidence("2026-08-15T10:00:00.000Z", "create-organization")
      });
      assert.equal(foundation.organization.status, "ACTIVE");
      assert.equal(foundation.membership.status, "ACTIVE");
      assert.equal(foundation.staff.status, "ACTIVE");
      assert.equal(await query(environment, `SELECT count(*) FROM common.role_permissions WHERE organization_id = '${foundation.organization.id}' AND role_id = '${foundation.protectedRoles.ownerRoleId}';`), String(PROTECTED_ROLE_PERMISSION_MAPPINGS.organization_owner.length));
      assert.equal(await query(environment, `SELECT count(*) FROM common.role_permissions WHERE organization_id = '${foundation.organization.id}' AND role_id = '${foundation.protectedRoles.administratorRoleId}';`), String(PROTECTED_ROLE_PERMISSION_MAPPINGS.organization_admin.length));
      assert.equal(await query(environment, `SELECT count(*) FROM common.role_permissions WHERE organization_id = '${foundation.organization.id}' AND role_id = '${foundation.protectedRoles.administratorRoleId}' AND permission_key = 'common.organization.admin';`), "0");

      const ownerSessionId = await insertContextSession({
        userId: "00000000-0000-7000-8000-0000000000c1",
        organizationId: foundation.organization.id,
        membershipId: foundation.membership.id,
        timestamp: "2026-08-15T10:01:00.000Z",
        fill: 0x81
      });
      const ownerContext = tenantContext({
        userId: "00000000-0000-7000-8000-0000000000c1",
        organizationId: foundation.organization.id,
        membershipId: foundation.membership.id,
        sessionId: ownerSessionId,
        timestamp: "2026-08-15T10:02:00.000Z",
        suffix: "owner-context"
      });
      assert.equal((await rbac.evaluateAuthorization({ context: ownerContext, permissionKey: "common.organization.admin", referenceTime: ownerContext.referenceTime })).allowed, true);
      const crossTenantContext = tenantContext({
        userId: ownerContext.authenticatedUserId,
        organizationId: ownerContext.activeOrganizationId,
        membershipId: ownerContext.actingMembershipId,
        sessionId: ownerContext.sessionId,
        timestamp: "2026-08-15T10:02:30.000Z",
        suffix: "cross-tenant-organization"
      });
      await assert.rejects(
        rbac.getOrganization(crossTenantContext, "00000000-0000-7000-8000-0000000000a2"),
        { status: 404, code: "RESOURCE_NOT_FOUND" }
      );
      assert.deepEqual(
        (await wp001Pool.query(
          `SELECT organization_id::text AS "organizationId", target_id::text AS "targetId"
           FROM common.audit_events
           WHERE request_id = 'wp002-request-cross-tenant-organization'
             AND action = 'authorization.permission.denied'`
        )).rows,
        [{ organizationId: foundation.organization.id, targetId: null }]
      );

      const administratorUser = await rbac.createGlobalUser({
        identityProvider: "wp002.test",
        identitySubject: "administrator-subject",
        displayName: "Administrator Test User",
        evidence: wp002Evidence("2026-08-15T10:03:00.000Z", "create-administrator")
      });
      const administratorMembership = await rbac.provisionActiveMembership({
        organizationId: foundation.organization.id,
        userId: administratorUser.id,
        expectedOrganizationVersion: 1,
        expectedUserVersion: administratorUser.version,
        joinedOn: "2026-08-15",
        administrativeReference: "ADMIN-TEST",
        evidence: wp002Evidence("2026-08-15T10:04:00.000Z", "provision-administrator")
      });
      const administratorStaff = await rbac.createStaff(ownerContext, foundation.organization.id, {
        membershipId: administratorMembership.id,
        expectedMembershipVersion: administratorMembership.version,
        staffCode: "ADMIN-001",
        jobTitle: "Administrator"
      });
      assert.equal(administratorStaff.membershipId, administratorMembership.id);
      const assignedAdministrator = await rbac.mutateMembershipRole(
        ownerContext,
        foundation.organization.id,
        administratorMembership.id,
        foundation.protectedRoles.administratorRoleId,
        { expectedMembershipVersion: 1, expectedRoleVersion: 1 },
        "ASSIGN"
      );
      assert.equal(assignedAdministrator.version, 2);
      const administratorSessionId = await insertContextSession({
        userId: administratorUser.id,
        organizationId: foundation.organization.id,
        membershipId: administratorMembership.id,
        timestamp: "2026-08-15T10:05:00.000Z",
        fill: 0x82
      });
      const administratorContext = tenantContext({
        userId: administratorUser.id,
        organizationId: foundation.organization.id,
        membershipId: administratorMembership.id,
        sessionId: administratorSessionId,
        timestamp: "2026-08-15T10:06:00.000Z",
        suffix: "administrator-context"
      });
      for (const protectedRoleId of [foundation.protectedRoles.ownerRoleId, foundation.protectedRoles.administratorRoleId]) {
        await assert.rejects(
          rbac.mutateMembershipRole(
            administratorContext,
            foundation.organization.id,
            administratorMembership.id,
            protectedRoleId,
            { expectedMembershipVersion: 2, expectedRoleVersion: 1 },
            "ASSIGN"
          ),
          { status: 404, code: "RESOURCE_NOT_FOUND" }
        );
      }
      assert.equal(await query(environment, `SELECT count(*) FROM common.audit_events WHERE organization_id = '${foundation.organization.id}' AND actor_membership_id = '${administratorMembership.id}' AND action = 'administration.mutation.denied';`), "2");
      await assert.rejects(
        rbac.mutateRolePermission(
          ownerContext,
          foundation.organization.id,
          foundation.protectedRoles.ownerRoleId,
          "common.organization.read",
          { expectedVersion: 1 },
          "REMOVE"
        ),
        { status: 409, code: "STATE_CONFLICT" }
      );

      const delegationTarget = await rbac.createRole(administratorContext, foundation.organization.id, {
        roleKey: "engagement_reviewer",
        displayName: "Engagement Reviewer"
      });
      await assert.rejects(
        rbac.mutateRolePermission(
          administratorContext,
          foundation.organization.id,
          delegationTarget.id,
          "common.organization.admin",
          { expectedVersion: delegationTarget.version },
          "ASSIGN"
        ),
        { status: 404, code: "RESOURCE_NOT_FOUND" }
      );

      const secondOwner = await rbac.mutateMembershipRole(
        ownerContext,
        foundation.organization.id,
        administratorMembership.id,
        foundation.protectedRoles.ownerRoleId,
        { expectedMembershipVersion: 2, expectedRoleVersion: 1 },
        "ASSIGN"
      );
      assert.equal(secondOwner.version, 3);
      const secondOwnerSessionId = await insertContextSession({
        userId: administratorUser.id,
        organizationId: foundation.organization.id,
        membershipId: administratorMembership.id,
        timestamp: "2026-08-15T10:07:00.000Z",
        fill: 0x83
      });
      const secondOwnerContext = tenantContext({
        userId: administratorUser.id,
        organizationId: foundation.organization.id,
        membershipId: administratorMembership.id,
        sessionId: secondOwnerSessionId,
        timestamp: "2026-08-15T10:08:00.000Z",
        suffix: "second-owner-context"
      });
      const ownerRace = await Promise.allSettled([
        rbac.changeMembershipStatus(ownerContext, foundation.organization.id, foundation.membership.id, { expectedVersion: 1, status: "SUSPENDED" }),
        rbac.changeMembershipStatus(secondOwnerContext, foundation.organization.id, administratorMembership.id, { expectedVersion: 3, status: "SUSPENDED" })
      ]);
      assert.equal(ownerRace.filter((result) => result.status === "fulfilled").length, 1, "Exactly one concurrent owner suspension must succeed.");
      assert.equal(ownerRace.filter((result) => result.status === "rejected" && result.reason?.code === "STATE_CONFLICT").length, 1, "The competing last-owner suspension must fail closed.");
      assert.equal(await query(environment, `
        SELECT count(*)
        FROM common.memberships AS membership_record
        JOIN common.users AS user_record ON user_record.id = membership_record.user_id
        JOIN common.staff_profiles AS staff_record
          ON staff_record.organization_id = membership_record.organization_id
         AND staff_record.membership_id = membership_record.id
        JOIN common.membership_roles AS assignment_record
          ON assignment_record.organization_id = membership_record.organization_id
         AND assignment_record.membership_id = membership_record.id
        WHERE membership_record.organization_id = '${foundation.organization.id}'
          AND membership_record.status = 'ACTIVE'
          AND user_record.status = 'ACTIVE'
          AND staff_record.employment_status = 'ACTIVE'
          AND assignment_record.role_id = '${foundation.protectedRoles.ownerRoleId}';
      `), "1");
      const activeOwnerState = (await wp001Pool.query(
        `SELECT membership_record.id::text AS "membershipId", membership_record.user_id::text AS "userId",
                membership_record.version, session_record.id::text AS "sessionId"
         FROM common.memberships AS membership_record
         JOIN common.sessions AS session_record
           ON session_record.active_organization_id = membership_record.organization_id
          AND session_record.active_membership_id = membership_record.id
          AND session_record.user_id = membership_record.user_id
          AND session_record.status = 'ACTIVE'
         WHERE membership_record.organization_id = $1::uuid
           AND membership_record.status = 'ACTIVE'
           AND membership_record.id IN ($2::uuid, $3::uuid)
         LIMIT 1`,
        [foundation.organization.id, foundation.membership.id, administratorMembership.id]
      )).rows[0];
      assert.ok(activeOwnerState, "The serialized owner race did not retain an active owner session.");
      const activeOwnerContext = tenantContext({
        userId: activeOwnerState.userId,
        organizationId: foundation.organization.id,
        membershipId: activeOwnerState.membershipId,
        sessionId: activeOwnerState.sessionId,
        timestamp: "2026-08-15T10:09:00.000Z",
        suffix: "race-surviving-owner"
      });

      const delegatedUser = await rbac.createGlobalUser({
        identityProvider: "wp002.test",
        identitySubject: "delegated-subject",
        displayName: "Delegated Test User",
        evidence: wp002Evidence("2026-08-15T10:10:00.000Z", "create-delegated")
      });
      const delegatedMembership = await rbac.provisionActiveMembership({
        organizationId: foundation.organization.id,
        userId: delegatedUser.id,
        expectedOrganizationVersion: 1,
        expectedUserVersion: 1,
        joinedOn: "2026-08-15",
        evidence: wp002Evidence("2026-08-15T10:11:00.000Z", "provision-delegated")
      });
      await rbac.createStaff(activeOwnerContext, foundation.organization.id, {
        membershipId: delegatedMembership.id,
        expectedMembershipVersion: 1,
        staffCode: "DELEGATED-001"
      });
      let delegatorRole = await rbac.createRole(activeOwnerContext, foundation.organization.id, {
        roleKey: "accounting_poster",
        displayName: "Accounting Poster"
      });
      delegatorRole = await rbac.mutateRolePermission(activeOwnerContext, foundation.organization.id, delegatorRole.id, "common.staff.read", { expectedVersion: delegatorRole.version }, "ASSIGN");
      delegatorRole = await rbac.mutateRolePermission(activeOwnerContext, foundation.organization.id, delegatorRole.id, "common.permission.assign", { expectedVersion: delegatorRole.version }, "ASSIGN");
      delegatorRole = await rbac.mutateRolePermission(activeOwnerContext, foundation.organization.id, delegatorRole.id, "common.role.admin", { expectedVersion: delegatorRole.version }, "ASSIGN");
      const delegatedAfterAssignment = await rbac.mutateMembershipRole(activeOwnerContext, foundation.organization.id, delegatedMembership.id, delegatorRole.id, { expectedMembershipVersion: 1, expectedRoleVersion: delegatorRole.version }, "ASSIGN");
      const delegatedSessionId = await insertContextSession({
        userId: delegatedUser.id,
        organizationId: foundation.organization.id,
        membershipId: delegatedMembership.id,
        timestamp: "2026-08-15T10:12:00.000Z",
        fill: 0x84
      });
      const delegatedContext = tenantContext({
        userId: delegatedUser.id,
        organizationId: foundation.organization.id,
        membershipId: delegatedMembership.id,
        sessionId: delegatedSessionId,
        timestamp: "2026-08-15T10:13:00.000Z",
        suffix: "delegated-context"
      });
      assert.equal((await rbac.evaluateAuthorization({ context: delegatedContext, permissionKey: "common.staff.read", referenceTime: delegatedContext.referenceTime })).allowed, true);
      await assert.rejects(
        rbac.evaluateAuthorization({
          context: delegatedContext,
          permissionKey: "common.staff.read",
          referenceTime: delegatedContext.referenceTime,
          scope: { kind: "CLIENT", clientOrganizationId: "00000000-0000-7000-8000-0000000000a2" }
        }),
        { status: 404, code: "RESOURCE_NOT_FOUND" }
      );
      const blankRole = await rbac.createRole(activeOwnerContext, foundation.organization.id, {
        roleKey: "delegation_target",
        displayName: "Delegation Target"
      });
      const delegationRace = await Promise.allSettled([
        rbac.mutateRolePermission(activeOwnerContext, foundation.organization.id, delegatorRole.id, "common.staff.read", { expectedVersion: delegatorRole.version }, "REMOVE"),
        rbac.mutateRolePermission(delegatedContext, foundation.organization.id, blankRole.id, "common.staff.read", { expectedVersion: blankRole.version }, "ASSIGN")
      ]);
      assert.equal(delegationRace[0].status, "fulfilled", "The authority-removal transaction must complete.");
      assert.equal(["fulfilled", "rejected"].includes(delegationRace[1].status), true);
      if (delegationRace[1].status === "rejected") assert.equal(delegationRace[1].reason.code, "RESOURCE_NOT_FOUND");
      await assert.rejects(
        rbac.evaluateAuthorization({ context: delegatedContext, permissionKey: "common.staff.read", referenceTime: new Date("2026-08-15T10:14:00.000Z") }),
        { status: 404, code: "RESOURCE_NOT_FOUND" }
      );
      assert.equal(await query(environment, `SELECT status FROM common.sessions WHERE id = '${delegatedSessionId}';`), "REVOKED");
      assert.equal(delegatedAfterAssignment.version, 2);

      const delegatedAuthoritySessionId = await insertContextSession({
        userId: delegatedUser.id,
        organizationId: foundation.organization.id,
        membershipId: delegatedMembership.id,
        timestamp: "2026-08-15T10:14:30.000Z",
        fill: 0x88
      });
      const delegatedAuthorityContext = tenantContext({
        userId: delegatedUser.id,
        organizationId: foundation.organization.id,
        membershipId: delegatedMembership.id,
        sessionId: delegatedAuthoritySessionId,
        timestamp: "2026-08-15T10:15:00.000Z",
        suffix: "delegated-role-reactivation"
      });
      let elevatedDormantRole = await rbac.createRole(activeOwnerContext, foundation.organization.id, {
        roleKey: "authority_ceiling_probe",
        displayName: "Authority Ceiling Probe"
      });
      elevatedDormantRole = await rbac.mutateRolePermission(activeOwnerContext, foundation.organization.id, elevatedDormantRole.id, "common.organization.admin", { expectedVersion: elevatedDormantRole.version }, "ASSIGN");
      elevatedDormantRole = await rbac.changeRoleStatus(activeOwnerContext, foundation.organization.id, elevatedDormantRole.id, { expectedVersion: elevatedDormantRole.version, status: "INACTIVE" });
      await assert.rejects(
        rbac.changeRoleStatus(delegatedAuthorityContext, foundation.organization.id, elevatedDormantRole.id, { expectedVersion: elevatedDormantRole.version, status: "ACTIVE" }),
        { status: 404, code: "RESOURCE_NOT_FOUND" }
      );

      await assert.rejects(
        rbac.changeGlobalUserStatus({
          userId: activeOwnerState.userId,
          expectedVersion: 1,
          status: "DISABLED",
          evidence: wp002Evidence("2026-08-15T10:15:00.000Z", "disable-last-owner")
        }),
        { status: 409, code: "STATE_CONFLICT" }
      );
      assert.equal(
        await query(environment, `
          SELECT count(*)
          FROM common.audit_events
          WHERE action = 'organization.owner.protection_denied'
            AND organization_id = '${foundation.organization.id}'
            AND target_type = 'user'
            AND target_id = '${activeOwnerState.userId}';
        `),
        "1"
      );

      const lifecycleUser = await rbac.createGlobalUser({
        identityProvider: "wp002.test",
        identitySubject: "lifecycle-subject",
        displayName: "Lifecycle Test User",
        evidence: wp002Evidence("2026-08-15T10:16:00.000Z", "create-lifecycle-user")
      });
      const lifecycleCredential = await rbac.establishCredential({
        userId: lifecycleUser.id,
        expectedUserVersion: lifecycleUser.version,
        loginIdentifier: "lifecycle.user@example.test",
        password: "WP-002 lifecycle credential phrase",
        blocklist: { isBlocked: async () => false },
        evidence: wp002Evidence("2026-08-15T10:17:00.000Z", "establish-lifecycle-credential")
      });
      assert.equal(lifecycleCredential.version, 1);
      const lifecycleSessionId = randomUUID();
      await wp001Pool.query(
        `INSERT INTO common.sessions (
           id, user_id, token_digest, status, authenticated_at, issued_at, last_seen_at,
           idle_expires_at, absolute_expires_at
         ) VALUES (
           $1::uuid, $2::uuid, $3::bytea, 'ACTIVE',
           '2026-08-15T10:18:00.000Z'::timestamptz,
           '2026-08-15T10:18:00.000Z'::timestamptz,
           '2026-08-15T10:18:00.000Z'::timestamptz,
           '2026-08-15T10:48:00.000Z'::timestamptz,
           '2026-08-15T18:18:00.000Z'::timestamptz
         )`,
        [lifecycleSessionId, lifecycleUser.id, Buffer.alloc(32, 0x87)]
      );
      const disabledLifecycleUser = await rbac.changeGlobalUserStatus({
        userId: lifecycleUser.id,
        expectedVersion: 1,
        status: "DISABLED",
        evidence: wp002Evidence("2026-08-15T10:19:00.000Z", "disable-lifecycle-user")
      });
      assert.equal(disabledLifecycleUser.version, 2);
      assert.deepEqual(
        (await wp001Pool.query(
          `SELECT status, revocation_reason AS "revocationReason"
           FROM common.sessions
           WHERE id = $1::uuid`,
          [lifecycleSessionId]
        )).rows,
        [{ status: "REVOKED", revocationReason: "USER_DISABLED" }]
      );
      assert.equal(
        await query(environment, `
          SELECT count(*)
          FROM common.audit_events
          WHERE action = 'auth.session.revoked'
            AND target_id = '${lifecycleSessionId}'
            AND reason_code = 'SESSION_REVOKED';
        `),
        "1"
      );
      const reactivatedLifecycleUser = await rbac.changeGlobalUserStatus({
        userId: lifecycleUser.id,
        expectedVersion: 2,
        status: "ACTIVE",
        evidence: wp002Evidence("2026-08-15T10:20:00.000Z", "reactivate-lifecycle-user")
      });
      assert.equal(reactivatedLifecycleUser.version, 3);
      const archivedLifecycleUser = await rbac.changeGlobalUserStatus({
        userId: lifecycleUser.id,
        expectedVersion: 3,
        status: "ARCHIVED",
        evidence: wp002Evidence("2026-08-15T10:21:00.000Z", "archive-lifecycle-user")
      });
      assert.equal(archivedLifecycleUser.version, 4);
      await assert.rejects(
        rbac.changeGlobalUserStatus({
          userId: lifecycleUser.id,
          expectedVersion: 4,
          status: "ACTIVE",
          evidence: wp002Evidence("2026-08-15T10:22:00.000Z", "reactivate-archived-user")
        }),
        { status: 409, code: "STATE_CONFLICT" }
      );
      assert.equal(
        await query(environment, `
          SELECT count(*)
          FROM common.audit_events
          WHERE organization_id IS NULL
            AND action = 'administration.mutation.denied'
            AND target_type = 'user'
            AND target_id = '${lifecycleUser.id}';
        `),
        "1"
      );
      assert.equal(
        await query(environment, `
          SELECT count(*)
          FROM common.audit_events
          WHERE target_id = '${lifecycleUser.id}'
            AND (change_summary::text || source_metadata::text) ~* 'lifecycle\\.user|credential|password|token|cookie|secret';
        `),
        "0"
      );

      const transferActorContext = tenantContext({
        userId: activeOwnerState.userId,
        organizationId: foundation.organization.id,
        membershipId: activeOwnerState.membershipId,
        sessionId: activeOwnerState.sessionId,
        timestamp: "2026-08-15T10:23:00.000Z",
        suffix: "ownership-transfer-actor"
      });
      const transferReplacement = (await wp001Pool.query(
        `SELECT membership_record.id::text AS "membershipId",
                membership_record.user_id::text AS "userId",
                membership_record.version,
                staff_record.id::text AS "staffId",
                staff_record.version AS "staffVersion"
         FROM common.memberships AS membership_record
         JOIN common.staff_profiles AS staff_record
           ON staff_record.organization_id = membership_record.organization_id
          AND staff_record.membership_id = membership_record.id
         WHERE membership_record.organization_id = $1::uuid
           AND membership_record.id <> $2::uuid
           AND membership_record.status = 'SUSPENDED'
           AND EXISTS (
             SELECT 1
             FROM common.membership_roles AS assignment_record
             WHERE assignment_record.organization_id = membership_record.organization_id
               AND assignment_record.membership_id = membership_record.id
               AND assignment_record.role_id = $3::uuid
           )
         LIMIT 1`,
        [foundation.organization.id, activeOwnerState.membershipId, foundation.protectedRoles.ownerRoleId]
      )).rows[0];
      assert.ok(transferReplacement, "The owner-protection race did not leave a suspended replacement owner.");
      const inactiveReplacementStaff = await rbac.changeStaffStatus(
        transferActorContext,
        foundation.organization.id,
        transferReplacement.staffId,
        { expectedVersion: Number(transferReplacement.staffVersion), status: "INACTIVE" }
      );
      const staleStaffSessionId = await insertContextSession({
        userId: transferReplacement.userId,
        organizationId: foundation.organization.id,
        membershipId: transferReplacement.membershipId,
        timestamp: "2026-08-15T10:24:00.000Z",
        fill: 0x89
      });
      await rbac.changeStaffStatus(
        transferActorContext,
        foundation.organization.id,
        transferReplacement.staffId,
        { expectedVersion: inactiveReplacementStaff.version, status: "ACTIVE" }
      );
      assert.equal(await query(environment, `SELECT status FROM common.sessions WHERE id = '${staleStaffSessionId}';`), "REVOKED");
      const staleMembershipSessionId = await insertContextSession({
        userId: transferReplacement.userId,
        organizationId: foundation.organization.id,
        membershipId: transferReplacement.membershipId,
        timestamp: "2026-08-15T10:25:00.000Z",
        fill: 0x8a
      });
      const activeReplacementMembership = await rbac.changeMembershipStatus(
        transferActorContext,
        foundation.organization.id,
        transferReplacement.membershipId,
        { expectedVersion: Number(transferReplacement.version), status: "ACTIVE" }
      );
      assert.equal(await query(environment, `SELECT status FROM common.sessions WHERE id = '${staleMembershipSessionId}';`), "REVOKED");
      const replacementTransferSessionId = await insertContextSession({
        userId: transferReplacement.userId,
        organizationId: foundation.organization.id,
        membershipId: transferReplacement.membershipId,
        timestamp: "2026-08-15T10:26:00.000Z",
        fill: 0x8b
      });
      const transferredOwner = await rbac.transferOwnership(
        { ...transferActorContext, referenceTime: new Date("2026-08-15T10:27:00.000Z") },
        foundation.organization.id,
        {
          replacementMembershipId: transferReplacement.membershipId,
          expectedOwnerMembershipVersion: Number(activeOwnerState.version),
          expectedReplacementMembershipVersion: activeReplacementMembership.version,
          expectedOwnerRoleVersion: 1
        }
      );
      assert.equal(transferredOwner.id, transferReplacement.membershipId);
      assert.equal(
        await query(environment, `
          SELECT count(*)
          FROM common.membership_roles
          WHERE organization_id = '${foundation.organization.id}'
            AND role_id = '${foundation.protectedRoles.ownerRoleId}'
            AND membership_id = '${transferReplacement.membershipId}';
        `),
        "1"
      );
      assert.equal(
        await query(environment, `
          SELECT count(*)
          FROM common.membership_roles
          WHERE organization_id = '${foundation.organization.id}'
            AND role_id = '${foundation.protectedRoles.ownerRoleId}'
            AND membership_id = '${activeOwnerState.membershipId}';
        `),
        "0"
      );
      assert.equal(await query(environment, `SELECT status FROM common.sessions WHERE id = '${activeOwnerState.sessionId}';`), "REVOKED");
      assert.equal(await query(environment, `SELECT status FROM common.sessions WHERE id = '${replacementTransferSessionId}';`), "REVOKED");

      const reactivationFoundation = await rbac.createOrganization({
        code: "wp002-reactivate",
        legalName: "WP-002 Reactivation Organization",
        displayName: "WP-002 Reactivation",
        timezone: "Asia/Kathmandu",
        defaultCurrency: "NPR",
        firstOwnerUserId: "00000000-0000-7000-8000-0000000000c1",
        expectedFirstOwnerUserVersion: 1,
        staffCode: "REACTIVATE-OWNER",
        joinedOn: "2026-08-15",
        evidence: wp002Evidence("2026-08-15T11:00:00.000Z", "create-reactivation")
      });
      const reactivationSessionId = await insertContextSession({
        userId: "00000000-0000-7000-8000-0000000000c1",
        organizationId: reactivationFoundation.organization.id,
        membershipId: reactivationFoundation.membership.id,
        timestamp: "2026-08-15T11:01:00.000Z",
        fill: 0x85
      });
      const reactivationContext = tenantContext({
        userId: "00000000-0000-7000-8000-0000000000c1",
        organizationId: reactivationFoundation.organization.id,
        membershipId: reactivationFoundation.membership.id,
        sessionId: reactivationSessionId,
        timestamp: "2026-08-15T11:02:00.000Z",
        suffix: "reactivation-context"
      });
      const inactiveOrganization = await rbac.changeOrganizationStatus(reactivationContext, reactivationFoundation.organization.id, { expectedVersion: 1, status: "INACTIVE" });
      assert.equal(inactiveOrganization.status, "INACTIVE");
      const reactivatedOrganization = await rbac.reactivateOrganization({
        organizationId: reactivationFoundation.organization.id,
        expectedOrganizationVersion: 2,
        actorUserId: "00000000-0000-7000-8000-0000000000c1",
        evidence: wp002Evidence("2026-08-15T11:03:00.000Z", "reactivate-complete-owner")
      });
      assert.equal(reactivatedOrganization.status, "ACTIVE");
      const archiveSessionId = await insertContextSession({
        userId: "00000000-0000-7000-8000-0000000000c1",
        organizationId: reactivationFoundation.organization.id,
        membershipId: reactivationFoundation.membership.id,
        timestamp: "2026-08-15T11:04:00.000Z",
        fill: 0x86
      });
      const archiveContext = tenantContext({
        userId: "00000000-0000-7000-8000-0000000000c1",
        organizationId: reactivationFoundation.organization.id,
        membershipId: reactivationFoundation.membership.id,
        sessionId: archiveSessionId,
        timestamp: "2026-08-15T11:05:00.000Z",
        suffix: "archive-context"
      });
      await rbac.changeOrganizationStatus(archiveContext, reactivationFoundation.organization.id, { expectedVersion: 3, status: "ARCHIVED" });
      await assert.rejects(
        rbac.reactivateOrganization({ organizationId: reactivationFoundation.organization.id, expectedOrganizationVersion: 4, actorUserId: "00000000-0000-7000-8000-0000000000c1", evidence: wp002Evidence("2026-08-15T11:06:00.000Z", "reactivate-archived") }),
        { status: 409, code: "STATE_CONFLICT" }
      );

      const incompleteFoundation = await rbac.createOrganization({
        code: "wp002-incomplete",
        legalName: "WP-002 Incomplete Owner Organization",
        displayName: "WP-002 Incomplete",
        timezone: "Asia/Kathmandu",
        defaultCurrency: "NPR",
        firstOwnerUserId: "00000000-0000-7000-8000-0000000000c1",
        expectedFirstOwnerUserVersion: 1,
        staffCode: "INCOMPLETE-OWNER",
        joinedOn: "2026-08-15",
        evidence: wp002Evidence("2026-08-15T11:10:00.000Z", "create-incomplete")
      });
      await wp001Pool.query("UPDATE common.organizations SET status = 'INACTIVE', version = 2 WHERE id = $1::uuid", [incompleteFoundation.organization.id]);
      await wp001Pool.query("UPDATE common.staff_profiles SET employment_status = 'INACTIVE' WHERE id = $1::uuid", [incompleteFoundation.staff.id]);
      await assert.rejects(
        rbac.reactivateOrganization({ organizationId: incompleteFoundation.organization.id, expectedOrganizationVersion: 2, actorUserId: "00000000-0000-7000-8000-0000000000c1", evidence: wp002Evidence("2026-08-15T11:11:00.000Z", "reactivate-incomplete") }),
        { status: 409, code: "STATE_CONFLICT" }
      );

      const correctionFoundation = await rbac.createOrganization({
        code: "wp002-correction",
        legalName: "WP-002 Correction Organization",
        displayName: "WP-002 Correction",
        timezone: "Asia/Kathmandu",
        defaultCurrency: "NPR",
        firstOwnerUserId: "00000000-0000-7000-8000-0000000000c1",
        expectedFirstOwnerUserVersion: 1,
        staffCode: "CORRECTION-OWNER",
        joinedOn: "2026-08-15",
        evidence: wp002Evidence("2026-08-15T12:00:00.000Z", "create-correction-foundation")
      });
      const correctionOwnerSession = await insertAuthenticatedContextSession({
        userId: "00000000-0000-7000-8000-0000000000c1",
        organizationId: correctionFoundation.organization.id,
        membershipId: correctionFoundation.membership.id,
        timestamp: "2026-08-15T12:01:00.000Z",
        fill: 0x91
      });
      const correctionOwnerContext = tenantContext({
        userId: "00000000-0000-7000-8000-0000000000c1",
        organizationId: correctionFoundation.organization.id,
        membershipId: correctionFoundation.membership.id,
        sessionId: correctionOwnerSession.sessionId,
        timestamp: "2026-08-15T12:02:00.000Z",
        suffix: "correction-owner"
      });
      const correctionConnectionString = migrationEnvironment(environment, port).DATABASE_URL;
      const activationMutationPool = new Pool({
        connectionString: correctionConnectionString,
        application_name: "wp002-activation-mutation",
        max: 2
      });
      const activationObservationPool = new Pool({
        connectionString: correctionConnectionString,
        application_name: "wp002-activation-observation",
        max: 2
      });
      try {
        const activationMutationDatabase = createPostgresCommonDatabase(activationMutationPool);
        const activationMutationService = new CommonOrganizationRbacService({ database: activationMutationDatabase });
        const activationObservationService = new CommonOrganizationRbacService({
          database: createPostgresCommonDatabase(activationObservationPool)
        });
        const unpaddedReference = await activationMutationService.patchMembership(
          correctionOwnerContext,
          correctionFoundation.organization.id,
          correctionFoundation.membership.id,
          { expectedVersion: correctionFoundation.membership.version, administrativeReference: "ADMIN-TEST" }
        );
        assert.equal(unpaddedReference.administrativeReference, "ADMIN-TEST");
        assert.equal(
          (await activationObservationPool.query(
            "SELECT administrative_reference AS reference FROM common.memberships WHERE organization_id = $1::uuid AND id = $2::uuid",
            [correctionFoundation.organization.id, correctionFoundation.membership.id]
          )).rows[0]?.reference,
          "ADMIN-TEST"
        );
        const maximumAdministrativeReference = "R".repeat(128);
        const maximumReference = await activationMutationService.patchMembership(
          correctionOwnerContext,
          correctionFoundation.organization.id,
          correctionFoundation.membership.id,
          { expectedVersion: unpaddedReference.version, administrativeReference: maximumAdministrativeReference }
        );
        assert.equal(maximumReference.administrativeReference, maximumAdministrativeReference);
        const clearedReference = await activationMutationService.patchMembership(
          correctionOwnerContext,
          correctionFoundation.organization.id,
          correctionFoundation.membership.id,
          { expectedVersion: maximumReference.version, administrativeReference: null }
        );
        assert.equal(clearedReference.administrativeReference, null);
        for (const invalidReference of [" ADMIN-TEST", "ADMIN-TEST ", "   "]) {
          await assert.rejects(
            activationMutationService.patchMembership(
              correctionOwnerContext,
              correctionFoundation.organization.id,
              correctionFoundation.membership.id,
              { expectedVersion: clearedReference.version, administrativeReference: invalidReference }
            ),
            { status: 422, code: "VALIDATION_FAILED" }
          );
        }
        assert.equal(
          (await activationObservationPool.query(
            "SELECT administrative_reference AS reference, version::text FROM common.memberships WHERE organization_id = $1::uuid AND id = $2::uuid",
            [correctionFoundation.organization.id, correctionFoundation.membership.id]
          )).rows[0]?.reference,
          null
        );
        const invalidReferenceUser = await rbac.createGlobalUser({
          identityProvider: "wp002.correction",
          identitySubject: "invalid-administrative-reference-subject",
          displayName: "Invalid Administrative Reference",
          evidence: wp002Evidence("2026-08-15T12:02:10.000Z", "create-invalid-administrative-reference-user")
        });
        await assert.rejects(
          activationMutationService.provisionActiveMembership({
            organizationId: correctionFoundation.organization.id,
            userId: invalidReferenceUser.id,
            expectedOrganizationVersion: 1,
            expectedUserVersion: invalidReferenceUser.version,
            joinedOn: "2026-08-15",
            administrativeReference: " PADDED-INTERNAL",
            evidence: wp002Evidence("2026-08-15T12:02:11.000Z", "provision-invalid-administrative-reference")
          }),
          { status: 422, code: "VALIDATION_FAILED" }
        );
        assert.equal(
          (await activationObservationPool.query(
            "SELECT count(*)::text AS count FROM common.memberships WHERE organization_id = $1::uuid AND user_id = $2::uuid",
            [correctionFoundation.organization.id, invalidReferenceUser.id]
          )).rows[0]?.count,
          "0"
        );
        const omittedReferenceUser = await rbac.createGlobalUser({
          identityProvider: "wp002.correction",
          identitySubject: "omitted-administrative-reference-subject",
          displayName: "Omitted Administrative Reference",
          evidence: wp002Evidence("2026-08-15T12:02:12.000Z", "create-omitted-administrative-reference-user")
        });
        const omittedReferenceMembership = await activationMutationService.provisionActiveMembership({
          organizationId: correctionFoundation.organization.id,
          userId: omittedReferenceUser.id,
          expectedOrganizationVersion: 1,
          expectedUserVersion: omittedReferenceUser.version,
          joinedOn: "2026-08-15",
          evidence: wp002Evidence("2026-08-15T12:02:13.000Z", "provision-omitted-administrative-reference")
        });
        assert.equal(omittedReferenceMembership.administrativeReference, null);
        let activationRole = await activationMutationService.createRole(
          correctionOwnerContext,
          correctionFoundation.organization.id,
          { roleKey: "staff_reader_activation", displayName: "Staff Reader Activation" }
        );
        activationRole = await activationMutationService.mutateRolePermission(
          correctionOwnerContext,
          correctionFoundation.organization.id,
          activationRole.id,
          "common.staff.read",
          { expectedVersion: activationRole.version },
          "ASSIGN"
        );

        const createUnstaffedAuthorityTarget = async ({ suffix, fill, timestamp }) => {
          const targetUser = await rbac.createGlobalUser({
            identityProvider: "wp002.correction",
            identitySubject: `${suffix}-subject`,
            displayName: `${suffix} user`,
            evidence: wp002Evidence(timestamp, `create-${suffix}`)
          });
          const targetMembership = await rbac.provisionActiveMembership({
            organizationId: correctionFoundation.organization.id,
            userId: targetUser.id,
            expectedOrganizationVersion: 1,
            expectedUserVersion: targetUser.version,
            joinedOn: "2026-08-15",
            evidence: wp002Evidence(timestamp, `provision-${suffix}`)
          });
          const assignedMembership = await activationMutationService.mutateMembershipRole(
            correctionOwnerContext,
            correctionFoundation.organization.id,
            targetMembership.id,
            activationRole.id,
            { expectedMembershipVersion: targetMembership.version, expectedRoleVersion: activationRole.version },
            "ASSIGN"
          );
          const contextualSession = await insertAuthenticatedContextSession({
            userId: targetUser.id,
            organizationId: correctionFoundation.organization.id,
            membershipId: targetMembership.id,
            timestamp,
            fill
          });
          return { targetUser, targetMembership: assignedMembership, contextualSession };
        };

        const activationTarget = await createUnstaffedAuthorityTarget({
          suffix: "activation-target",
          fill: 0x92,
          timestamp: "2026-08-15T12:03:00.000Z"
        });
        const preActivationContext = tenantContext({
          userId: activationTarget.targetUser.id,
          organizationId: correctionFoundation.organization.id,
          membershipId: activationTarget.targetMembership.id,
          sessionId: activationTarget.contextualSession.sessionId,
          timestamp: "2026-08-15T12:04:00.000Z",
          suffix: "pre-staff-activation"
        });
        await assert.rejects(
          activationObservationService.evaluateAuthorization({
            context: preActivationContext,
            permissionKey: "common.staff.read",
            referenceTime: preActivationContext.referenceTime
          }),
          { status: 404, code: "RESOURCE_NOT_FOUND" },
          "A contextual session used assigned authority before the active staff chain existed."
        );
        const staffActivationActor = {
          ...correctionOwnerContext,
          requestId: "wp002-request-create-staff-activation",
          correlationId: "wp002-correlation-create-staff-activation",
          referenceTime: new Date("2026-08-15T12:05:00.000Z")
        };
        const activatedStaff = await activationMutationService.createStaff(
          staffActivationActor,
          correctionFoundation.organization.id,
          {
            membershipId: activationTarget.targetMembership.id,
            expectedMembershipVersion: activationTarget.targetMembership.version,
            staffCode: "ACTIVATION-STAFF"
          }
        );
        assert.equal(activatedStaff.status, "ACTIVE");
        assert.deepEqual(
          (await activationObservationPool.query(
            `SELECT status, revocation_reason AS "revocationReason"
             FROM common.sessions
             WHERE id = $1::uuid`,
            [activationTarget.contextualSession.sessionId]
          )).rows,
          [{ status: "REVOKED", revocationReason: "SESSION_REVOKED" }]
        );
        await assert.rejects(
          service.currentPrincipal(
            activationTarget.contextualSession.sessionToken,
            evidenceAt("2026-08-15T12:06:00.000Z", "staff-activation-session-revoked")
          ),
          { status: 401, code: "SESSION_REVOKED" }
        );
        await assert.rejects(
          activationObservationService.evaluateAuthorization({
            context: { ...preActivationContext, referenceTime: new Date("2026-08-15T12:06:30.000Z") },
            permissionKey: "common.staff.read",
            referenceTime: new Date("2026-08-15T12:06:30.000Z")
          }),
          { status: 404, code: "RESOURCE_NOT_FOUND" },
          "The replaced contextual session used authority activated by staff creation."
        );
        assert.deepEqual(
          (await activationObservationPool.query(
            `SELECT action, outcome, reason_code AS "reasonCode", request_id AS "requestId",
                    correlation_id AS "correlationId"
             FROM common.audit_events
             WHERE request_id = $1
               AND action IN ('auth.session.revoked', 'staff.created')
             ORDER BY action`,
            [staffActivationActor.requestId]
          )).rows,
          [
            {
              action: "auth.session.revoked",
              outcome: "FAILURE",
              reasonCode: "SESSION_REVOKED",
              requestId: staffActivationActor.requestId,
              correlationId: staffActivationActor.correlationId
            },
            {
              action: "staff.created",
              outcome: "SUCCESS",
              reasonCode: "STAFF_CREATED",
              requestId: staffActivationActor.requestId,
              correlationId: staffActivationActor.correlationId
            }
          ]
        );
        const freshActivationSession = await insertAuthenticatedContextSession({
          userId: activationTarget.targetUser.id,
          organizationId: correctionFoundation.organization.id,
          membershipId: activationTarget.targetMembership.id,
          timestamp: "2026-08-15T12:07:00.000Z",
          fill: 0x93
        });
        const freshActivationContext = tenantContext({
          userId: activationTarget.targetUser.id,
          organizationId: correctionFoundation.organization.id,
          membershipId: activationTarget.targetMembership.id,
          sessionId: freshActivationSession.sessionId,
          timestamp: "2026-08-15T12:08:00.000Z",
          suffix: "fresh-staff-activation"
        });
        assert.equal((await activationObservationService.evaluateAuthorization({
          context: freshActivationContext,
          permissionKey: "common.staff.read",
          referenceTime: freshActivationContext.referenceTime
        })).allowed, true);
        await assert.rejects(
          activationObservationService.evaluateAuthorization({
            context: freshActivationContext,
            permissionKey: "common.organization.admin",
            referenceTime: freshActivationContext.referenceTime
          }),
          { status: 404, code: "RESOURCE_NOT_FOUND" },
          "A fresh context acquired authority that was not assigned to its role."
        );

        const databaseFailingWhen = (predicate, message) => ({
          query: activationMutationDatabase.query,
          transaction: (operation) => activationMutationDatabase.transaction((transaction) => operation({
            query(statement, parameters) {
              if (predicate(statement, parameters)) throw new Error(message);
              return transaction.query(statement, parameters);
            }
          }))
        });
        const assertStaffActivationRolledBack = async ({ target, actor, expectedMessage }) => {
          await assert.rejects(
            actor.operation(),
            new RegExp(expectedMessage)
          );
          assert.equal(
            (await activationObservationPool.query(
              "SELECT count(*)::text AS count FROM common.staff_profiles WHERE organization_id = $1::uuid AND membership_id = $2::uuid",
              [correctionFoundation.organization.id, target.targetMembership.id]
            )).rows[0]?.count,
            "0"
          );
          assert.equal(
            (await activationObservationPool.query(
              "SELECT status FROM common.sessions WHERE id = $1::uuid",
              [target.contextualSession.sessionId]
            )).rows[0]?.status,
            "ACTIVE"
          );
          assert.equal(
            (await activationObservationPool.query(
              "SELECT count(*)::text AS count FROM common.audit_events WHERE request_id = $1",
              [actor.context.requestId]
            )).rows[0]?.count,
            "0"
          );
        };

        const auditFailureTarget = await createUnstaffedAuthorityTarget({
          suffix: "audit-failure-target",
          fill: 0x94,
          timestamp: "2026-08-15T12:09:00.000Z"
        });
        const auditFailureContext = {
          ...correctionOwnerContext,
          requestId: "wp002-request-staff-audit-failure",
          correlationId: "wp002-correlation-staff-audit-failure",
          referenceTime: new Date("2026-08-15T12:10:00.000Z")
        };
        const auditFailureService = new CommonOrganizationRbacService({
          database: databaseFailingWhen(
            (_statement, parameters) => parameters?.[5] === "staff.created",
            "controlled staff administration audit failure"
          )
        });
        await assertStaffActivationRolledBack({
          target: auditFailureTarget,
          actor: {
            context: auditFailureContext,
            operation: () => auditFailureService.createStaff(
              auditFailureContext,
              correctionFoundation.organization.id,
              {
                membershipId: auditFailureTarget.targetMembership.id,
                expectedMembershipVersion: auditFailureTarget.targetMembership.version,
                staffCode: "AUDIT-FAIL-STAFF"
              }
            )
          },
          expectedMessage: "controlled staff administration audit failure"
        });

        const revocationFailureTarget = await createUnstaffedAuthorityTarget({
          suffix: "revocation-failure-target",
          fill: 0x95,
          timestamp: "2026-08-15T12:11:00.000Z"
        });
        const revocationFailureContext = {
          ...correctionOwnerContext,
          requestId: "wp002-request-staff-revocation-failure",
          correlationId: "wp002-correlation-staff-revocation-failure",
          referenceTime: new Date("2026-08-15T12:12:00.000Z")
        };
        const revocationFailureService = new CommonOrganizationRbacService({
          database: databaseFailingWhen(
            (statement) => statement.includes("UPDATE common.sessions AS session_record"),
            "controlled staff session revocation failure"
          )
        });
        await assertStaffActivationRolledBack({
          target: revocationFailureTarget,
          actor: {
            context: revocationFailureContext,
            operation: () => revocationFailureService.createStaff(
              revocationFailureContext,
              correctionFoundation.organization.id,
              {
                membershipId: revocationFailureTarget.targetMembership.id,
                expectedMembershipVersion: revocationFailureTarget.targetMembership.version,
                staffCode: "REVOCATION-FAIL-STAFF"
              }
            )
          },
          expectedMessage: "controlled staff session revocation failure"
        });

        const mutationFailureTarget = await createUnstaffedAuthorityTarget({
          suffix: "mutation-failure-target",
          fill: 0x96,
          timestamp: "2026-08-15T12:13:00.000Z"
        });
        const mutationFailureContext = {
          ...correctionOwnerContext,
          requestId: "wp002-request-staff-mutation-failure",
          correlationId: "wp002-correlation-staff-mutation-failure",
          referenceTime: new Date("2026-08-15T12:14:00.000Z")
        };
        await assert.rejects(
          activationMutationService.createStaff(
            mutationFailureContext,
            correctionFoundation.organization.id,
            {
              membershipId: mutationFailureTarget.targetMembership.id,
              expectedMembershipVersion: mutationFailureTarget.targetMembership.version,
              staffCode: activatedStaff.staffCode
            }
          ),
          { status: 409, code: "STATE_CONFLICT" }
        );
        assert.equal(
          (await activationObservationPool.query(
            "SELECT count(*)::text AS count FROM common.staff_profiles WHERE organization_id = $1::uuid AND membership_id = $2::uuid",
            [correctionFoundation.organization.id, mutationFailureTarget.targetMembership.id]
          )).rows[0]?.count,
          "0"
        );
        assert.equal(
          (await activationObservationPool.query(
            "SELECT status FROM common.sessions WHERE id = $1::uuid",
            [mutationFailureTarget.contextualSession.sessionId]
          )).rows[0]?.status,
          "ACTIVE"
        );
        const duplicateStaffAudit = (await activationObservationPool.query(
          `SELECT action, outcome, reason_code AS "reasonCode", target_type AS "targetType",
                  change_summary AS "changeSummary"
           FROM common.audit_events
           WHERE request_id = $1`,
          [mutationFailureContext.requestId]
        )).rows;
        assert.deepEqual(duplicateStaffAudit, [{
          action: "administration.mutation.denied",
          outcome: "DENIED",
          reasonCode: "STATE_CONFLICT",
          targetType: "staff",
          changeSummary: { expectedVersion: mutationFailureTarget.targetMembership.version }
        }]);
        assert.doesNotMatch(
          JSON.stringify(duplicateStaffAudit),
          /staff_profiles_code_key|duplicate key|insert into|staffCode/i
        );

        const protectedTarget = await createUnstaffedAuthorityTarget({
          suffix: "protected-target",
          fill: 0x97,
          timestamp: "2026-08-15T12:15:00.000Z"
        });
        for (const protectedRoleId of [
          correctionFoundation.protectedRoles.ownerRoleId,
          correctionFoundation.protectedRoles.administratorRoleId
        ]) {
          await assert.rejects(
            activationMutationService.mutateMembershipRole(
              correctionOwnerContext,
              correctionFoundation.organization.id,
              protectedTarget.targetMembership.id,
              protectedRoleId,
              {
                expectedMembershipVersion: protectedTarget.targetMembership.version,
                expectedRoleVersion: 1
              },
              "ASSIGN"
            ),
            { status: 409, code: "STATE_CONFLICT" }
          );
        }
        assert.equal(
          (await activationObservationPool.query(
            `SELECT count(*)::text AS count
             FROM common.membership_roles
             WHERE organization_id = $1::uuid
               AND membership_id = $2::uuid
               AND role_id = ANY($3::uuid[])`,
            [
              correctionFoundation.organization.id,
              protectedTarget.targetMembership.id,
              [
                correctionFoundation.protectedRoles.ownerRoleId,
                correctionFoundation.protectedRoles.administratorRoleId
              ]
            ]
          )).rows[0]?.count,
          "0"
        );

        const correctionAdministrator = await rbac.createGlobalUser({
          identityProvider: "wp002.correction",
          identitySubject: "dormant-owner-administrator-subject",
          displayName: "Dormant Owner Administrator",
          evidence: wp002Evidence("2026-08-15T12:16:00.000Z", "create-dormant-owner-administrator")
        });
        const correctionAdministratorMembership = await rbac.provisionActiveMembership({
          organizationId: correctionFoundation.organization.id,
          userId: correctionAdministrator.id,
          expectedOrganizationVersion: 1,
          expectedUserVersion: correctionAdministrator.version,
          joinedOn: "2026-08-15",
          evidence: wp002Evidence("2026-08-15T12:17:00.000Z", "provision-dormant-owner-administrator")
        });
        await activationMutationService.createStaff(
          correctionOwnerContext,
          correctionFoundation.organization.id,
          {
            membershipId: correctionAdministratorMembership.id,
            expectedMembershipVersion: correctionAdministratorMembership.version,
            staffCode: "CORRECTION-ADMIN"
          }
        );
        const assignedCorrectionAdministrator = await activationMutationService.mutateMembershipRole(
          correctionOwnerContext,
          correctionFoundation.organization.id,
          correctionAdministratorMembership.id,
          correctionFoundation.protectedRoles.administratorRoleId,
          { expectedMembershipVersion: correctionAdministratorMembership.version, expectedRoleVersion: 1 },
          "ASSIGN"
        );
        const correctionAdministratorSession = await insertAuthenticatedContextSession({
          userId: correctionAdministrator.id,
          organizationId: correctionFoundation.organization.id,
          membershipId: correctionAdministratorMembership.id,
          timestamp: "2026-08-15T12:18:00.000Z",
          fill: 0x98
        });
        const correctionAdministratorContext = tenantContext({
          userId: correctionAdministrator.id,
          organizationId: correctionFoundation.organization.id,
          membershipId: correctionAdministratorMembership.id,
          sessionId: correctionAdministratorSession.sessionId,
          timestamp: "2026-08-15T12:19:00.000Z",
          suffix: "dormant-owner-administrator"
        });
        const dormantOwnerUser = await rbac.createGlobalUser({
          identityProvider: "wp002.correction",
          identitySubject: "dormant-owner-target-subject",
          displayName: "Dormant Owner Target",
          evidence: wp002Evidence("2026-08-15T12:20:00.000Z", "create-dormant-owner-target")
        });
        const dormantOwnerMembership = await rbac.provisionActiveMembership({
          organizationId: correctionFoundation.organization.id,
          userId: dormantOwnerUser.id,
          expectedOrganizationVersion: 1,
          expectedUserVersion: dormantOwnerUser.version,
          joinedOn: "2026-08-15",
          evidence: wp002Evidence("2026-08-15T12:21:00.000Z", "provision-dormant-owner-target")
        });
        await wp001Pool.query(
          `INSERT INTO common.membership_roles (organization_id, membership_id, role_id, created_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, '2026-08-15T12:22:00.000Z'::timestamptz)`,
          [
            correctionFoundation.organization.id,
            dormantOwnerMembership.id,
            correctionFoundation.protectedRoles.ownerRoleId
          ]
        );
        const dormantOwnerSession = await insertAuthenticatedContextSession({
          userId: dormantOwnerUser.id,
          organizationId: correctionFoundation.organization.id,
          membershipId: dormantOwnerMembership.id,
          timestamp: "2026-08-15T12:22:00.000Z",
          fill: 0x99
        });
        await assert.rejects(
          activationMutationService.createStaff(
            correctionAdministratorContext,
            correctionFoundation.organization.id,
            {
              membershipId: dormantOwnerMembership.id,
              expectedMembershipVersion: dormantOwnerMembership.version,
              staffCode: "DORMANT-OWNER"
            }
          ),
          { status: 404, code: "RESOURCE_NOT_FOUND" }
        );
        assert.equal(
          (await activationObservationPool.query(
            "SELECT count(*)::text AS count FROM common.staff_profiles WHERE organization_id = $1::uuid AND membership_id = $2::uuid",
            [correctionFoundation.organization.id, dormantOwnerMembership.id]
          )).rows[0]?.count,
          "0",
          "An Administrator activated a dormant protected Owner assignment by creating staff."
        );
        assert.equal(
          (await activationObservationPool.query(
            "SELECT status FROM common.sessions WHERE id = $1::uuid",
            [dormantOwnerSession.sessionId]
          )).rows[0]?.status,
          "ACTIVE",
          "A denied dormant-owner activation changed the target session."
        );
        assert.equal(assignedCorrectionAdministrator.version, 2);

        const dormantOwnerStaff = await activationMutationService.createStaff(
          {
            ...correctionOwnerContext,
            requestId: "wp002-request-owner-creates-dormant-owner-staff",
            correlationId: "wp002-correlation-owner-creates-dormant-owner-staff",
            referenceTime: new Date("2026-08-15T12:22:20.000Z")
          },
          correctionFoundation.organization.id,
          {
            membershipId: dormantOwnerMembership.id,
            expectedMembershipVersion: dormantOwnerMembership.version,
            staffCode: "DORMANT-OWNER"
          }
        );
        const suspendedDormantOwnerMembership = await activationMutationService.changeMembershipStatus(
          {
            ...correctionOwnerContext,
            requestId: "wp002-request-suspend-dormant-owner-membership",
            correlationId: "wp002-correlation-suspend-dormant-owner-membership",
            referenceTime: new Date("2026-08-15T12:22:30.000Z")
          },
          correctionFoundation.organization.id,
          dormantOwnerMembership.id,
          { expectedVersion: dormantOwnerMembership.version, status: "SUSPENDED" }
        );
        await assert.rejects(
          activationMutationService.changeMembershipStatus(
            {
              ...correctionAdministratorContext,
              requestId: "wp002-request-admin-reactivates-dormant-owner-membership",
              correlationId: "wp002-correlation-admin-reactivates-dormant-owner-membership",
              referenceTime: new Date("2026-08-15T12:22:40.000Z")
            },
            correctionFoundation.organization.id,
            dormantOwnerMembership.id,
            { expectedVersion: suspendedDormantOwnerMembership.version, status: "ACTIVE" }
          ),
          { status: 404, code: "RESOURCE_NOT_FOUND" }
        );
        assert.equal(dormantOwnerStaff.version, 1);
        const activationContext = (base, suffix, timestamp) => ({
          ...base,
          requestId: `wp002-request-${suffix}`,
          correlationId: `wp002-correlation-${suffix}`,
          referenceTime: new Date(timestamp)
        });
        await assert.rejects(
          activationMutationService.changeMembershipStatus(
            activationContext(correctionOwnerContext, "stale-owner-membership-reactivation", "2026-08-15T12:22:45.000Z"),
            correctionFoundation.organization.id,
            dormantOwnerMembership.id,
            { expectedVersion: suspendedDormantOwnerMembership.version + 1, status: "ACTIVE" }
          ),
          { status: 409, code: "STATE_CONFLICT" }
        );
        const activeDormantOwnerMembership = await activationMutationService.changeMembershipStatus(
          activationContext(correctionOwnerContext, "owner-reactivates-owner-membership", "2026-08-15T12:22:50.000Z"),
          correctionFoundation.organization.id,
          dormantOwnerMembership.id,
          { expectedVersion: suspendedDormantOwnerMembership.version, status: "ACTIVE" }
        );
        assert.equal(activeDormantOwnerMembership.status, "ACTIVE");
        assert.equal(
          (await activationObservationPool.query(
            "SELECT status FROM common.sessions WHERE id = $1::uuid",
            [dormantOwnerSession.sessionId]
          )).rows[0]?.status,
          "REVOKED"
        );
        const activeOwnerTargetSession = await insertAuthenticatedContextSession({
          userId: dormantOwnerUser.id,
          organizationId: correctionFoundation.organization.id,
          membershipId: dormantOwnerMembership.id,
          timestamp: "2026-08-15T12:22:51.000Z",
          fill: 0x9a
        });
        const activeOwnerTargetContext = tenantContext({
          userId: dormantOwnerUser.id,
          organizationId: correctionFoundation.organization.id,
          membershipId: dormantOwnerMembership.id,
          sessionId: activeOwnerTargetSession.sessionId,
          timestamp: "2026-08-15T12:22:52.000Z",
          suffix: "fresh-owner-membership-reactivation"
        });
        assert.equal((await activationObservationService.evaluateAuthorization({
          context: activeOwnerTargetContext,
          permissionKey: "common.organization.admin",
          referenceTime: activeOwnerTargetContext.referenceTime
        })).allowed, true);
        const inactiveDormantOwnerStaff = await activationMutationService.changeStaffStatus(
          activationContext(correctionOwnerContext, "inactivate-owner-staff", "2026-08-15T12:22:53.000Z"),
          correctionFoundation.organization.id,
          dormantOwnerStaff.id,
          { expectedVersion: dormantOwnerStaff.version, status: "INACTIVE" }
        );
        assert.equal(
          (await activationObservationPool.query(
            "SELECT status FROM common.sessions WHERE id = $1::uuid",
            [activeOwnerTargetSession.sessionId]
          )).rows[0]?.status,
          "REVOKED"
        );
        await assert.rejects(
          activationMutationService.changeStaffStatus(
            activationContext(correctionAdministratorContext, "admin-reactivates-owner-staff", "2026-08-15T12:22:54.000Z"),
            correctionFoundation.organization.id,
            dormantOwnerStaff.id,
            { expectedVersion: inactiveDormantOwnerStaff.version, status: "ACTIVE" }
          ),
          { status: 404, code: "RESOURCE_NOT_FOUND" }
        );
        const activeDormantOwnerStaff = await activationMutationService.changeStaffStatus(
          activationContext(correctionOwnerContext, "owner-reactivates-owner-staff", "2026-08-15T12:22:55.000Z"),
          correctionFoundation.organization.id,
          dormantOwnerStaff.id,
          { expectedVersion: inactiveDormantOwnerStaff.version, status: "ACTIVE" }
        );
        assert.equal(activeDormantOwnerStaff.status, "ACTIVE");
        await assert.rejects(
          activationMutationService.patchStaff(
            activationContext(correctionOwnerContext, "duplicate-staff-code-update", "2026-08-15T12:22:55.250Z"),
            correctionFoundation.organization.id,
            dormantOwnerStaff.id,
            { expectedVersion: activeDormantOwnerStaff.version, staffCode: activatedStaff.staffCode }
          ),
          { status: 409, code: "STATE_CONFLICT" }
        );
        assert.deepEqual(
          (await activationObservationPool.query(
            "SELECT staff_code AS \"staffCode\", version::text FROM common.staff_profiles WHERE organization_id = $1::uuid AND id = $2::uuid",
            [correctionFoundation.organization.id, dormantOwnerStaff.id]
          )).rows,
          [{ staffCode: "DORMANT-OWNER", version: String(activeDormantOwnerStaff.version) }]
        );
        const postStaffActivationSession = await insertAuthenticatedContextSession({
          userId: dormantOwnerUser.id,
          organizationId: correctionFoundation.organization.id,
          membershipId: dormantOwnerMembership.id,
          timestamp: "2026-08-15T12:22:55.500Z",
          fill: 0x9d
        });
        const postStaffActivationContext = tenantContext({
          userId: dormantOwnerUser.id,
          organizationId: correctionFoundation.organization.id,
          membershipId: dormantOwnerMembership.id,
          sessionId: postStaffActivationSession.sessionId,
          timestamp: "2026-08-15T12:22:55.750Z",
          suffix: "fresh-owner-staff-reactivation"
        });
        assert.equal((await activationObservationService.evaluateAuthorization({
          context: postStaffActivationContext,
          permissionKey: "common.organization.admin",
          referenceTime: postStaffActivationContext.referenceTime
        })).allowed, true);

        const dormantAdministratorUser = await rbac.createGlobalUser({
          identityProvider: "wp002.correction",
          identitySubject: "dormant-administrator-target-subject",
          displayName: "Dormant Administrator Target",
          evidence: wp002Evidence("2026-08-15T12:22:56.000Z", "create-dormant-administrator-target")
        });
        const dormantAdministratorMembership = await rbac.provisionActiveMembership({
          organizationId: correctionFoundation.organization.id,
          userId: dormantAdministratorUser.id,
          expectedOrganizationVersion: 1,
          expectedUserVersion: dormantAdministratorUser.version,
          joinedOn: "2026-08-15",
          evidence: wp002Evidence("2026-08-15T12:22:57.000Z", "provision-dormant-administrator-target")
        });
        await activationObservationPool.query(
          `INSERT INTO common.membership_roles (organization_id, membership_id, role_id, created_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, '2026-08-15T12:22:58.000Z'::timestamptz)`,
          [
            correctionFoundation.organization.id,
            dormantAdministratorMembership.id,
            correctionFoundation.protectedRoles.administratorRoleId
          ]
        );
        const dormantAdministratorStaff = await activationMutationService.createStaff(
          activationContext(correctionOwnerContext, "owner-creates-dormant-administrator-staff", "2026-08-15T12:22:59.000Z"),
          correctionFoundation.organization.id,
          {
            membershipId: dormantAdministratorMembership.id,
            expectedMembershipVersion: dormantAdministratorMembership.version,
            staffCode: "DORMANT-ADMINISTRATOR"
          }
        );
        const suspendedDormantAdministratorMembership = await activationMutationService.changeMembershipStatus(
          activationContext(correctionOwnerContext, "suspend-administrator-membership", "2026-08-15T12:23:00.000Z"),
          correctionFoundation.organization.id,
          dormantAdministratorMembership.id,
          { expectedVersion: dormantAdministratorMembership.version, status: "SUSPENDED" }
        );
        await assert.rejects(
          activationMutationService.changeMembershipStatus(
            activationContext(correctionAdministratorContext, "admin-reactivates-administrator-membership", "2026-08-15T12:23:01.000Z"),
            correctionFoundation.organization.id,
            dormantAdministratorMembership.id,
            { expectedVersion: suspendedDormantAdministratorMembership.version, status: "ACTIVE" }
          ),
          { status: 404, code: "RESOURCE_NOT_FOUND" }
        );
        await activationMutationService.changeMembershipStatus(
          activationContext(correctionOwnerContext, "owner-reactivates-administrator-membership", "2026-08-15T12:23:02.000Z"),
          correctionFoundation.organization.id,
          dormantAdministratorMembership.id,
          { expectedVersion: suspendedDormantAdministratorMembership.version, status: "ACTIVE" }
        );
        const inactiveDormantAdministratorStaff = await activationMutationService.changeStaffStatus(
          activationContext(correctionOwnerContext, "inactivate-administrator-staff", "2026-08-15T12:23:03.000Z"),
          correctionFoundation.organization.id,
          dormantAdministratorStaff.id,
          { expectedVersion: dormantAdministratorStaff.version, status: "INACTIVE" }
        );
        await assert.rejects(
          activationMutationService.changeStaffStatus(
            activationContext(correctionAdministratorContext, "admin-reactivates-administrator-staff", "2026-08-15T12:23:04.000Z"),
            correctionFoundation.organization.id,
            dormantAdministratorStaff.id,
            { expectedVersion: inactiveDormantAdministratorStaff.version, status: "ACTIVE" }
          ),
          { status: 404, code: "RESOURCE_NOT_FOUND" }
        );
        await activationMutationService.changeStaffStatus(
          activationContext(correctionOwnerContext, "owner-reactivates-administrator-staff", "2026-08-15T12:23:05.000Z"),
          correctionFoundation.organization.id,
          dormantAdministratorStaff.id,
          { expectedVersion: inactiveDormantAdministratorStaff.version, status: "ACTIVE" }
        );

        const ordinaryReactivationTarget = await createUnstaffedAuthorityTarget({
          suffix: "ordinary-reactivation-target",
          fill: 0x9b,
          timestamp: "2026-08-15T12:23:06.000Z"
        });
        const ordinaryReactivationStaff = await activationMutationService.createStaff(
          activationContext(correctionOwnerContext, "create-ordinary-reactivation-staff", "2026-08-15T12:23:07.000Z"),
          correctionFoundation.organization.id,
          {
            membershipId: ordinaryReactivationTarget.targetMembership.id,
            expectedMembershipVersion: ordinaryReactivationTarget.targetMembership.version,
            staffCode: "ORDINARY-REACTIVATION"
          }
        );
        const suspendedOrdinaryMembership = await activationMutationService.changeMembershipStatus(
          activationContext(correctionOwnerContext, "suspend-ordinary-membership", "2026-08-15T12:23:08.000Z"),
          correctionFoundation.organization.id,
          ordinaryReactivationTarget.targetMembership.id,
          { expectedVersion: ordinaryReactivationTarget.targetMembership.version, status: "SUSPENDED" }
        );
        const activeOrdinaryMembership = await activationObservationService.changeMembershipStatus(
          activationContext(correctionAdministratorContext, "admin-reactivates-ordinary-membership", "2026-08-15T12:23:09.000Z"),
          correctionFoundation.organization.id,
          ordinaryReactivationTarget.targetMembership.id,
          { expectedVersion: suspendedOrdinaryMembership.version, status: "ACTIVE" }
        );
        assert.equal(activeOrdinaryMembership.status, "ACTIVE");
        const inactiveOrdinaryStaff = await activationMutationService.changeStaffStatus(
          activationContext(correctionOwnerContext, "inactivate-ordinary-staff", "2026-08-15T12:23:10.000Z"),
          correctionFoundation.organization.id,
          ordinaryReactivationStaff.id,
          { expectedVersion: ordinaryReactivationStaff.version, status: "INACTIVE" }
        );
        const activeOrdinaryStaff = await activationObservationService.changeStaffStatus(
          activationContext(correctionAdministratorContext, "admin-reactivates-ordinary-staff", "2026-08-15T12:23:11.000Z"),
          correctionFoundation.organization.id,
          ordinaryReactivationStaff.id,
          { expectedVersion: inactiveOrdinaryStaff.version, status: "ACTIVE" }
        );
        assert.equal(activeOrdinaryStaff.status, "ACTIVE");
        assert.equal(
          (await activationObservationPool.query(
            "SELECT status FROM common.sessions WHERE id = $1::uuid",
            [ordinaryReactivationTarget.contextualSession.sessionId]
          )).rows[0]?.status,
          "REVOKED"
        );

        const ineligibleReactivationTarget = await createUnstaffedAuthorityTarget({
          suffix: "ineligible-reactivation-target",
          fill: 0x9c,
          timestamp: "2026-08-15T12:23:12.000Z"
        });
        const ineligibleReactivationStaff = await activationMutationService.createStaff(
          activationContext(correctionOwnerContext, "create-ineligible-reactivation-staff", "2026-08-15T12:23:13.000Z"),
          correctionFoundation.organization.id,
          {
            membershipId: ineligibleReactivationTarget.targetMembership.id,
            expectedMembershipVersion: ineligibleReactivationTarget.targetMembership.version,
            staffCode: "INELIGIBLE-REACTIVATION"
          }
        );
        const suspendedIneligibleMembership = await activationMutationService.changeMembershipStatus(
          activationContext(correctionOwnerContext, "suspend-ineligible-membership", "2026-08-15T12:23:14.000Z"),
          correctionFoundation.organization.id,
          ineligibleReactivationTarget.targetMembership.id,
          { expectedVersion: ineligibleReactivationTarget.targetMembership.version, status: "SUSPENDED" }
        );
        await activationMutationService.changeStaffStatus(
          activationContext(correctionOwnerContext, "inactivate-ineligible-staff", "2026-08-15T12:23:15.000Z"),
          correctionFoundation.organization.id,
          ineligibleReactivationStaff.id,
          { expectedVersion: ineligibleReactivationStaff.version, status: "INACTIVE" }
        );
        await assert.rejects(
          activationMutationService.changeMembershipStatus(
            activationContext(correctionOwnerContext, "reactivate-ineligible-membership", "2026-08-15T12:23:16.000Z"),
            correctionFoundation.organization.id,
            ineligibleReactivationTarget.targetMembership.id,
            { expectedVersion: suspendedIneligibleMembership.version, status: "ACTIVE" }
          ),
          { status: 409, code: "STATE_CONFLICT" }
        );

        const rollbackReactivationTarget = await createUnstaffedAuthorityTarget({
          suffix: "rollback-reactivation-target",
          fill: 0x9e,
          timestamp: "2026-08-15T12:23:17.000Z"
        });
        await activationMutationService.createStaff(
          activationContext(correctionOwnerContext, "create-rollback-reactivation-staff", "2026-08-15T12:23:18.000Z"),
          correctionFoundation.organization.id,
          {
            membershipId: rollbackReactivationTarget.targetMembership.id,
            expectedMembershipVersion: rollbackReactivationTarget.targetMembership.version,
            staffCode: "ROLLBACK-REACTIVATION"
          }
        );
        const suspendedRollbackMembership = await activationMutationService.changeMembershipStatus(
          activationContext(correctionOwnerContext, "suspend-rollback-reactivation-membership", "2026-08-15T12:23:19.000Z"),
          correctionFoundation.organization.id,
          rollbackReactivationTarget.targetMembership.id,
          { expectedVersion: rollbackReactivationTarget.targetMembership.version, status: "SUSPENDED" }
        );
        const rollbackReactivationSessionId = await insertContextSession({
          userId: rollbackReactivationTarget.targetUser.id,
          organizationId: correctionFoundation.organization.id,
          membershipId: rollbackReactivationTarget.targetMembership.id,
          timestamp: "2026-08-15T12:23:20.000Z",
          fill: 0x9f
        });
        const rollbackCases = [
          {
            suffix: "mutation",
            message: "controlled membership activation mutation failure",
            predicate: (statement) => statement.includes("UPDATE common.memberships AS membership_record")
          },
          {
            suffix: "revocation",
            message: "controlled membership activation revocation failure",
            predicate: (statement) => statement.includes("UPDATE common.sessions AS session_record")
          },
          {
            suffix: "security-audit",
            message: "controlled membership activation security audit failure",
            predicate: (_statement, parameters) => parameters?.[5] === "auth.session.revoked"
          },
          {
            suffix: "administration-audit",
            message: "controlled membership activation administration audit failure",
            predicate: (_statement, parameters) => parameters?.[5] === "membership.status.changed"
          }
        ];
        for (const [index, rollbackCase] of rollbackCases.entries()) {
          const rollbackContext = activationContext(
            correctionOwnerContext,
            `membership-reactivation-${rollbackCase.suffix}-failure`,
            `2026-08-15T12:23:${String(21 + index).padStart(2, "0")}.000Z`
          );
          const rollbackService = new CommonOrganizationRbacService({
            database: databaseFailingWhen(rollbackCase.predicate, rollbackCase.message)
          });
          await assert.rejects(
            rollbackService.changeMembershipStatus(
              rollbackContext,
              correctionFoundation.organization.id,
              rollbackReactivationTarget.targetMembership.id,
              { expectedVersion: suspendedRollbackMembership.version, status: "ACTIVE" }
            ),
            new RegExp(rollbackCase.message)
          );
          assert.deepEqual(
            (await activationObservationPool.query(
              "SELECT status, version::text FROM common.memberships WHERE organization_id = $1::uuid AND id = $2::uuid",
              [correctionFoundation.organization.id, rollbackReactivationTarget.targetMembership.id]
            )).rows,
            [{ status: "SUSPENDED", version: String(suspendedRollbackMembership.version) }]
          );
          assert.equal(
            (await activationObservationPool.query(
              "SELECT status FROM common.sessions WHERE id = $1::uuid",
              [rollbackReactivationSessionId]
            )).rows[0]?.status,
            "ACTIVE"
          );
          assert.equal(
            (await activationObservationPool.query(
              "SELECT count(*)::text AS count FROM common.audit_events WHERE request_id = $1",
              [rollbackContext.requestId]
            )).rows[0]?.count,
            "0"
          );
        }

        const assignmentRaceTarget = await createUnstaffedAuthorityTarget({
          suffix: "post-lock-assignment-race-target",
          fill: 0xa2,
          timestamp: "2026-08-15T12:23:25.000Z"
        });
        await activationMutationService.createStaff(
          activationContext(correctionOwnerContext, "create-assignment-race-staff", "2026-08-15T12:23:26.000Z"),
          correctionFoundation.organization.id,
          {
            membershipId: assignmentRaceTarget.targetMembership.id,
            expectedMembershipVersion: assignmentRaceTarget.targetMembership.version,
            staffCode: "ASSIGNMENT-RACE"
          }
        );
        const suspendedAssignmentRaceMembership = await activationMutationService.changeMembershipStatus(
          activationContext(correctionOwnerContext, "suspend-assignment-race-membership", "2026-08-15T12:23:27.000Z"),
          correctionFoundation.organization.id,
          assignmentRaceTarget.targetMembership.id,
          { expectedVersion: assignmentRaceTarget.targetMembership.version, status: "SUSPENDED" }
        );
        const assignmentRacePool = new Pool({
          connectionString: correctionConnectionString,
          application_name: "wp002-post-lock-assignment",
          max: 1
        });
        const assignmentLockHolder = await activationObservationPool.connect();
        try {
          const assignmentRaceService = new CommonOrganizationRbacService({
            database: createPostgresCommonDatabase(assignmentRacePool)
          });
          await assignmentLockHolder.query("BEGIN");
          await assignmentLockHolder.query(
            "SELECT pg_advisory_xact_lock(hashtextextended('wp002:organization:' || $1::text, 0))",
            [correctionFoundation.organization.id]
          );
          const assignmentRejection = assert.rejects(
            assignmentRaceService.changeMembershipStatus(
              activationContext(correctionAdministratorContext, "post-lock-protected-assignment", "2026-08-15T12:23:28.000Z"),
              correctionFoundation.organization.id,
              assignmentRaceTarget.targetMembership.id,
              { expectedVersion: suspendedAssignmentRaceMembership.version, status: "ACTIVE" }
            ),
            { status: 404, code: "RESOURCE_NOT_FOUND" }
          );
          await waitForSessionWaitEvent(environment, "wp002-post-lock-assignment", "Lock");
          await assignmentLockHolder.query(
            `INSERT INTO common.membership_roles (organization_id, membership_id, role_id, created_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, '2026-08-15T12:23:28.500Z'::timestamptz)`,
            [
              correctionFoundation.organization.id,
              assignmentRaceTarget.targetMembership.id,
              correctionFoundation.protectedRoles.ownerRoleId
            ]
          );
          await assignmentLockHolder.query("COMMIT");
          await assignmentRejection;
        } finally {
          await assignmentLockHolder.query("ROLLBACK").catch(() => undefined);
          assignmentLockHolder.release();
          await assignmentRacePool.end();
        }

        const stateRaceTarget = await createUnstaffedAuthorityTarget({
          suffix: "post-lock-state-race-target",
          fill: 0xa3,
          timestamp: "2026-08-15T12:23:29.000Z"
        });
        await activationMutationService.createStaff(
          activationContext(correctionOwnerContext, "create-state-race-staff", "2026-08-15T12:23:30.000Z"),
          correctionFoundation.organization.id,
          {
            membershipId: stateRaceTarget.targetMembership.id,
            expectedMembershipVersion: stateRaceTarget.targetMembership.version,
            staffCode: "STATE-RACE"
          }
        );
        const suspendedStateRaceMembership = await activationMutationService.changeMembershipStatus(
          activationContext(correctionOwnerContext, "suspend-state-race-membership", "2026-08-15T12:23:31.000Z"),
          correctionFoundation.organization.id,
          stateRaceTarget.targetMembership.id,
          { expectedVersion: stateRaceTarget.targetMembership.version, status: "SUSPENDED" }
        );
        const stateRacePool = new Pool({
          connectionString: correctionConnectionString,
          application_name: "wp002-post-lock-state",
          max: 1
        });
        const stateLockHolder = await activationObservationPool.connect();
        try {
          const stateRaceService = new CommonOrganizationRbacService({
            database: createPostgresCommonDatabase(stateRacePool)
          });
          await stateLockHolder.query("BEGIN");
          await stateLockHolder.query(
            "SELECT pg_advisory_xact_lock(hashtextextended('wp002:organization:' || $1::text, 0))",
            [correctionFoundation.organization.id]
          );
          const stateRejection = assert.rejects(
            stateRaceService.changeMembershipStatus(
              activationContext(correctionOwnerContext, "post-lock-inactive-user", "2026-08-15T12:23:32.000Z"),
              correctionFoundation.organization.id,
              stateRaceTarget.targetMembership.id,
              { expectedVersion: suspendedStateRaceMembership.version, status: "ACTIVE" }
            ),
            { status: 409, code: "STATE_CONFLICT" }
          );
          await waitForSessionWaitEvent(environment, "wp002-post-lock-state", "Lock");
          await stateLockHolder.query(
            "UPDATE common.users SET status = 'DISABLED', version = version + 1, updated_at = '2026-08-15T12:23:32.500Z'::timestamptz WHERE id = $1::uuid",
            [stateRaceTarget.targetUser.id]
          );
          await stateLockHolder.query("COMMIT");
          await stateRejection;
        } finally {
          await stateLockHolder.query("ROLLBACK").catch(() => undefined);
          stateLockHolder.release();
          await stateRacePool.end();
        }

        const duplicateRole = await activationMutationService.createRole(
          activationContext(correctionOwnerContext, "create-duplicate-role-source", "2026-08-15T12:23:33.000Z"),
          correctionFoundation.organization.id,
          { roleKey: "duplicate_role_service", displayName: "Duplicate Role Source" }
        );
        const duplicateRoleContext = activationContext(
          correctionOwnerContext,
          "duplicate-role-service-conflict",
          "2026-08-15T12:23:34.000Z"
        );
        await assert.rejects(
          activationObservationService.createRole(
            duplicateRoleContext,
            correctionFoundation.organization.id,
            { roleKey: duplicateRole.roleKey, displayName: "Duplicate Role Attempt" }
          ),
          { status: 409, code: "STATE_CONFLICT" }
        );
        const duplicateRoleAudit = (await activationObservationPool.query(
          `SELECT action, outcome, reason_code AS "reasonCode", change_summary AS "changeSummary"
           FROM common.audit_events
           WHERE request_id = $1`,
          [duplicateRoleContext.requestId]
        )).rows;
        assert.deepEqual(duplicateRoleAudit, [{
          action: "administration.mutation.denied",
          outcome: "DENIED",
          reasonCode: "STATE_CONFLICT",
          changeSummary: {}
        }]);
        assert.doesNotMatch(
          JSON.stringify(duplicateRoleAudit),
          /roles_business_key|duplicate key|insert into|duplicate_role_service/i
        );

        const concurrentRoleContexts = [
          activationContext(correctionOwnerContext, "concurrent-role-one", "2026-08-15T12:23:35.000Z"),
          activationContext(correctionOwnerContext, "concurrent-role-two", "2026-08-15T12:23:35.000Z")
        ];
        const concurrentRoleResults = await Promise.allSettled([
          activationMutationService.createRole(
            concurrentRoleContexts[0],
            correctionFoundation.organization.id,
            { roleKey: "concurrent_role_key", displayName: "Concurrent Role One" }
          ),
          activationObservationService.createRole(
            concurrentRoleContexts[1],
            correctionFoundation.organization.id,
            { roleKey: "concurrent_role_key", displayName: "Concurrent Role Two" }
          )
        ]);
        assert.equal(concurrentRoleResults.filter((result) => result.status === "fulfilled").length, 1);
        assert.equal(
          concurrentRoleResults.filter((result) => result.status === "rejected" && result.reason?.status === 409 && result.reason?.code === "STATE_CONFLICT").length,
          1
        );
        assert.equal(
          (await activationObservationPool.query(
            "SELECT count(*)::text AS count FROM common.roles WHERE organization_id = $1::uuid AND role_key = 'concurrent_role_key'",
            [correctionFoundation.organization.id]
          )).rows[0]?.count,
          "1"
        );
        assert.deepEqual(
          (await activationObservationPool.query(
            `SELECT action, outcome, reason_code AS "reasonCode"
             FROM common.audit_events
             WHERE request_id = ANY($1::text[])
             ORDER BY outcome`,
            [concurrentRoleContexts.map((context) => context.requestId)]
          )).rows,
          [
            { action: "administration.mutation.denied", outcome: "DENIED", reasonCode: "STATE_CONFLICT" },
            { action: "role.created", outcome: "SUCCESS", reasonCode: "ROLE_CREATED" }
          ]
        );

        const concurrentStaffTargets = await Promise.all([
          createUnstaffedAuthorityTarget({
            suffix: "concurrent-staff-one",
            fill: 0xa4,
            timestamp: "2026-08-15T12:23:36.000Z"
          }),
          createUnstaffedAuthorityTarget({
            suffix: "concurrent-staff-two",
            fill: 0xa5,
            timestamp: "2026-08-15T12:23:36.000Z"
          })
        ]);
        const concurrentStaffContexts = [
          activationContext(correctionOwnerContext, "concurrent-staff-one", "2026-08-15T12:23:37.000Z"),
          activationContext(correctionOwnerContext, "concurrent-staff-two", "2026-08-15T12:23:37.000Z")
        ];
        const concurrentStaffResults = await Promise.allSettled([
          activationMutationService.createStaff(
            concurrentStaffContexts[0],
            correctionFoundation.organization.id,
            {
              membershipId: concurrentStaffTargets[0].targetMembership.id,
              expectedMembershipVersion: concurrentStaffTargets[0].targetMembership.version,
              staffCode: "CONCURRENT-STAFF-CODE"
            }
          ),
          activationObservationService.createStaff(
            concurrentStaffContexts[1],
            correctionFoundation.organization.id,
            {
              membershipId: concurrentStaffTargets[1].targetMembership.id,
              expectedMembershipVersion: concurrentStaffTargets[1].targetMembership.version,
              staffCode: "CONCURRENT-STAFF-CODE"
            }
          )
        ]);
        assert.equal(concurrentStaffResults.filter((result) => result.status === "fulfilled").length, 1);
        assert.equal(
          concurrentStaffResults.filter((result) => result.status === "rejected" && result.reason?.status === 409 && result.reason?.code === "STATE_CONFLICT").length,
          1
        );
        assert.equal(
          (await activationObservationPool.query(
            "SELECT count(*)::text AS count FROM common.staff_profiles WHERE organization_id = $1::uuid AND staff_code = 'CONCURRENT-STAFF-CODE'",
            [correctionFoundation.organization.id]
          )).rows[0]?.count,
          "1"
        );
        assert.deepEqual(
          (await activationObservationPool.query(
            `SELECT action, outcome, reason_code AS "reasonCode"
             FROM common.audit_events
             WHERE request_id = ANY($1::text[])
               AND action IN ('staff.created', 'administration.mutation.denied')
             ORDER BY outcome`,
            [concurrentStaffContexts.map((context) => context.requestId)]
          )).rows,
          [
            { action: "administration.mutation.denied", outcome: "DENIED", reasonCode: "STATE_CONFLICT" },
            { action: "staff.created", outcome: "SUCCESS", reasonCode: "STAFF_CREATED" }
          ]
        );

        const unknownFailureTarget = await createUnstaffedAuthorityTarget({
          suffix: "unknown-unique-failure-target",
          fill: 0xa6,
          timestamp: "2026-08-15T12:23:38.000Z"
        });
        const unknownFailure = Object.assign(new Error("controlled unknown uniqueness failure"), {
          code: "23505",
          constraint: "unrecognized_constraint"
        });
        const unknownFailureContext = activationContext(
          correctionOwnerContext,
          "unknown-unique-failure",
          "2026-08-15T12:23:39.000Z"
        );
        const unknownFailureDatabase = {
          query: activationMutationDatabase.query,
          transaction: (operation) => activationMutationDatabase.transaction((transaction) => operation({
            query(statement, parameters) {
              if (statement.includes("INSERT INTO common.staff_profiles AS staff_record")) throw unknownFailure;
              return transaction.query(statement, parameters);
            }
          }))
        };
        const exactUnknownFailureService = new CommonOrganizationRbacService({ database: unknownFailureDatabase });
        await assert.rejects(
          exactUnknownFailureService.createStaff(
            unknownFailureContext,
            correctionFoundation.organization.id,
            {
              membershipId: unknownFailureTarget.targetMembership.id,
              expectedMembershipVersion: unknownFailureTarget.targetMembership.version,
              staffCode: "UNKNOWN-FAILURE"
            }
          ),
          (error) => error === unknownFailure && error.status === undefined && error.code === "23505"
        );
        assert.equal(
          (await activationObservationPool.query(
            "SELECT count(*)::text AS count FROM common.staff_profiles WHERE organization_id = $1::uuid AND membership_id = $2::uuid",
            [correctionFoundation.organization.id, unknownFailureTarget.targetMembership.id]
          )).rows[0]?.count,
          "0"
        );
        assert.equal(
          (await activationObservationPool.query(
            "SELECT count(*)::text AS count FROM common.audit_events WHERE request_id = $1",
            [unknownFailureContext.requestId]
          )).rows[0]?.count,
          "0"
        );

        const separateOrganization = await rbac.createOrganization({
          code: "wp002-separate-uniqueness",
          legalName: "WP-002 Separate Uniqueness Organization",
          displayName: "WP-002 Separate Uniqueness",
          timezone: "Asia/Kathmandu",
          defaultCurrency: "NPR",
          firstOwnerUserId: "00000000-0000-7000-8000-0000000000c1",
          expectedFirstOwnerUserVersion: 1,
          staffCode: "CONCURRENT-STAFF-CODE",
          joinedOn: "2026-08-15",
          evidence: wp002Evidence("2026-08-15T12:23:40.000Z", "create-separate-uniqueness-organization")
        });
        const separateOrganizationSession = await insertAuthenticatedContextSession({
          userId: "00000000-0000-7000-8000-0000000000c1",
          organizationId: separateOrganization.organization.id,
          membershipId: separateOrganization.membership.id,
          timestamp: "2026-08-15T12:23:41.000Z",
          fill: 0xa7
        });
        const separateOrganizationContext = tenantContext({
          userId: "00000000-0000-7000-8000-0000000000c1",
          organizationId: separateOrganization.organization.id,
          membershipId: separateOrganization.membership.id,
          sessionId: separateOrganizationSession.sessionId,
          timestamp: "2026-08-15T12:23:42.000Z",
          suffix: "separate-organization-uniqueness"
        });
        const separateOrganizationRole = await activationObservationService.createRole(
          separateOrganizationContext,
          separateOrganization.organization.id,
          { roleKey: "concurrent_role_key", displayName: "Separate Organization Role" }
        );
        assert.equal(separateOrganization.staff.staffCode, "CONCURRENT-STAFF-CODE");
        assert.equal(separateOrganizationRole.roleKey, "concurrent_role_key");

        const liveHttpTarget = await createUnstaffedAuthorityTarget({
          suffix: "live-http-duplicate-staff-target",
          fill: 0xa8,
          timestamp: "2026-08-15T12:23:43.000Z"
        });
        const liveReferenceTime = new Date();
        const liveOwnerSession = await insertAuthenticatedContextSession({
          userId: "00000000-0000-7000-8000-0000000000c1",
          organizationId: correctionFoundation.organization.id,
          membershipId: correctionFoundation.membership.id,
          timestamp: liveReferenceTime.toISOString(),
          fill: 0xa9
        });
        const liveOrigin = "https://wp002-correction.example.test";
        const liveCsrfSigningKey = Buffer.alloc(32, 0xaa);
        wp001Router = await createCommonAdministrationRouter({
          environment: "test",
          databaseUrl: correctionConnectionString,
          csrfSigningKey: liveCsrfSigningKey,
          throttleHmacKey: Buffer.alloc(32, 0xab),
          allowedOrigins: new Set([liveOrigin]),
          trustedProxyAddresses: new Set(["127.0.0.1"]),
          secureCookie: false,
          identifierFailureLimit: 10,
          sourceFailureLimit: 50
        });
        wp001HttpServer = createServer(async (request, response) => {
          if (!await wp001Router.handle(request, response)) response.writeHead(404).end();
        });
        await new Promise((resolve, reject) => {
          wp001HttpServer.once("error", reject);
          wp001HttpServer.listen(0, "127.0.0.1", resolve);
        });
        const liveAddress = wp001HttpServer.address();
        assert.ok(liveAddress && typeof liveAddress === "object");
        const liveRoot = `http://127.0.0.1:${liveAddress.port}`;
        const liveHeaders = {
          origin: liveOrigin,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          "x-csrf-token": issueCsrfProof({
            signingKey: liveCsrfSigningKey,
            referenceTime: liveReferenceTime,
            randomSource: () => Buffer.alloc(32, 0xac)
          }),
          cookie: `__Host-platform_session=${liveOwnerSession.sessionToken}`
        };
        const paddedReferenceResponse = await fetch(
          `${liveRoot}/api/v1/organizations/${correctionFoundation.organization.id}/memberships/${correctionFoundation.membership.id}`,
          {
            method: "PATCH",
            headers: liveHeaders,
            body: JSON.stringify({ expectedVersion: clearedReference.version, administrativeReference: " PADDED-LIVE" })
          }
        );
        assert.equal(paddedReferenceResponse.status, 422);
        assert.equal((await paddedReferenceResponse.json()).code, "VALIDATION_FAILED");
        const duplicateStaffResponse = await fetch(
          `${liveRoot}/api/v1/organizations/${correctionFoundation.organization.id}/staff`,
          {
            method: "POST",
            headers: liveHeaders,
            body: JSON.stringify({
              membershipId: liveHttpTarget.targetMembership.id,
              expectedMembershipVersion: liveHttpTarget.targetMembership.version,
              staffCode: "CONCURRENT-STAFF-CODE"
            })
          }
        );
        assert.equal(duplicateStaffResponse.status, 409);
        const duplicateStaffProblem = await duplicateStaffResponse.json();
        assert.equal(duplicateStaffProblem.code, "STATE_CONFLICT");
        assert.doesNotMatch(
          JSON.stringify(duplicateStaffProblem),
          /staff_profiles_code_key|duplicate key|insert into|CONCURRENT-STAFF-CODE|sql/i
        );
        const duplicateRoleResponse = await fetch(
          `${liveRoot}/api/v1/organizations/${correctionFoundation.organization.id}/roles`,
          {
            method: "POST",
            headers: liveHeaders,
            body: JSON.stringify({ roleKey: "concurrent_role_key", displayName: "Live Duplicate Role" })
          }
        );
        assert.equal(duplicateRoleResponse.status, 409);
        const duplicateRoleProblem = await duplicateRoleResponse.json();
        assert.equal(duplicateRoleProblem.code, "STATE_CONFLICT");
        assert.doesNotMatch(
          JSON.stringify(duplicateRoleProblem),
          /roles_business_key|duplicate key|insert into|concurrent_role_key|sql/i
        );
        await new Promise((resolve, reject) => wp001HttpServer.close((error) => error ? reject(error) : resolve()));
        wp001HttpServer = undefined;
        await wp001Router.close();
        wp001Router = undefined;

        const absentMembershipId = "00000000-0000-7000-8000-00000000f101";
        const absentStaffId = "00000000-0000-7000-8000-00000000f102";
        const absentRoleId = "00000000-0000-7000-8000-00000000f103";
        const contextFor = (suffix, timestamp) => ({
          ...correctionOwnerContext,
          requestId: `wp002-request-${suffix}`,
          correlationId: `wp002-correlation-${suffix}`,
          referenceTime: new Date(timestamp)
        });
        const absentMembershipContext = contextFor("absent-membership-mutation", "2026-08-15T12:23:00.000Z");
        await assertAuditedMutationNotFound({
          context: absentMembershipContext,
          targetType: "membership",
          suppliedIdentifiers: [absentMembershipId],
          operation: () => activationMutationService.changeMembershipStatus(
            absentMembershipContext,
            correctionFoundation.organization.id,
            absentMembershipId,
            { expectedVersion: 1, status: "SUSPENDED" }
          )
        });
        const foreignMembershipContext = contextFor("foreign-membership-mutation", "2026-08-15T12:23:10.000Z");
        await assertAuditedMutationNotFound({
          context: foreignMembershipContext,
          targetType: "membership",
          suppliedIdentifiers: ["00000000-0000-7000-8000-0000000000d2"],
          operation: () => activationMutationService.changeMembershipStatus(
            foreignMembershipContext,
            correctionFoundation.organization.id,
            "00000000-0000-7000-8000-0000000000d2",
            { expectedVersion: 1, status: "SUSPENDED" }
          )
        });

        const absentStaffContext = contextFor("absent-staff-mutation", "2026-08-15T12:23:20.000Z");
        await assertAuditedMutationNotFound({
          context: absentStaffContext,
          targetType: "staff",
          suppliedIdentifiers: [absentStaffId],
          operation: () => activationMutationService.changeStaffStatus(
            absentStaffContext,
            correctionFoundation.organization.id,
            absentStaffId,
            { expectedVersion: 1, status: "INACTIVE" }
          )
        });
        const foreignStaffContext = contextFor("foreign-staff-mutation", "2026-08-15T12:23:30.000Z");
        await assertAuditedMutationNotFound({
          context: foreignStaffContext,
          targetType: "staff",
          suppliedIdentifiers: ["00000000-0000-7000-8000-0000000000e2"],
          operation: () => activationMutationService.changeStaffStatus(
            foreignStaffContext,
            correctionFoundation.organization.id,
            "00000000-0000-7000-8000-0000000000e2",
            { expectedVersion: 1, status: "INACTIVE" }
          )
        });

        const absentRoleContext = contextFor("absent-role-mutation", "2026-08-15T12:23:40.000Z");
        await assertAuditedMutationNotFound({
          context: absentRoleContext,
          targetType: "role",
          suppliedIdentifiers: [absentRoleId],
          operation: () => activationMutationService.patchRole(
            absentRoleContext,
            correctionFoundation.organization.id,
            absentRoleId,
            { expectedVersion: 1, displayName: "Absent role" }
          )
        });
        const foreignRoleContext = contextFor("foreign-role-mutation", "2026-08-15T12:23:50.000Z");
        await assertAuditedMutationNotFound({
          context: foreignRoleContext,
          targetType: "role",
          suppliedIdentifiers: ["00000000-0000-7000-8000-0000000000f2"],
          operation: () => activationMutationService.patchRole(
            foreignRoleContext,
            correctionFoundation.organization.id,
            "00000000-0000-7000-8000-0000000000f2",
            { expectedVersion: 1, displayName: "Foreign role" }
          )
        });

        const absentPermissionKey = "common.absent.assign";
        const absentPermissionContext = contextFor("absent-role-permission-target", "2026-08-15T12:24:00.000Z");
        await assertAuditedMutationNotFound({
          context: absentPermissionContext,
          targetType: "role",
          suppliedIdentifiers: [absentPermissionKey],
          operation: () => activationMutationService.mutateRolePermission(
            absentPermissionContext,
            correctionFoundation.organization.id,
            activationRole.id,
            absentPermissionKey,
            { expectedVersion: activationRole.version },
            "ASSIGN"
          )
        });
        const foreignRolePermissionContext = contextFor("foreign-role-permission-target", "2026-08-15T12:24:10.000Z");
        await assertAuditedMutationNotFound({
          context: foreignRolePermissionContext,
          targetType: "role",
          suppliedIdentifiers: ["00000000-0000-7000-8000-0000000000f2"],
          operation: () => activationMutationService.mutateRolePermission(
            foreignRolePermissionContext,
            correctionFoundation.organization.id,
            "00000000-0000-7000-8000-0000000000f2",
            "common.staff.read",
            { expectedVersion: 1 },
            "ASSIGN"
          )
        });

        const unassignedRole = await activationMutationService.createRole(
          correctionOwnerContext,
          correctionFoundation.organization.id,
          { roleKey: "unassigned_relation_probe", displayName: "Unassigned Relation Probe" }
        );
        const absentAssignmentContext = contextFor("absent-membership-role-assignment", "2026-08-15T12:24:20.000Z");
        await assertAuditedMutationNotFound({
          context: absentAssignmentContext,
          targetType: "membership",
          suppliedIdentifiers: [unassignedRole.id],
          operation: () => activationMutationService.mutateMembershipRole(
            absentAssignmentContext,
            correctionFoundation.organization.id,
            activationTarget.targetMembership.id,
            unassignedRole.id,
            {
              expectedMembershipVersion: activationTarget.targetMembership.version,
              expectedRoleVersion: unassignedRole.version
            },
            "REMOVE"
          )
        });
        const foreignAssignmentContext = contextFor("foreign-membership-role-assignment", "2026-08-15T12:24:30.000Z");
        await assertAuditedMutationNotFound({
          context: foreignAssignmentContext,
          targetType: "role",
          suppliedIdentifiers: ["00000000-0000-7000-8000-0000000000f2"],
          operation: () => activationMutationService.mutateMembershipRole(
            foreignAssignmentContext,
            correctionFoundation.organization.id,
            activationTarget.targetMembership.id,
            "00000000-0000-7000-8000-0000000000f2",
            { expectedMembershipVersion: activationTarget.targetMembership.version, expectedRoleVersion: 1 },
            "REMOVE"
          )
        });

        const absentTransferContext = contextFor("absent-ownership-transfer-target", "2026-08-15T12:24:40.000Z");
        await assertAuditedMutationNotFound({
          context: absentTransferContext,
          targetType: "membership",
          suppliedIdentifiers: [absentMembershipId],
          operation: () => activationMutationService.transferOwnership(
            absentTransferContext,
            correctionFoundation.organization.id,
            {
              replacementMembershipId: absentMembershipId,
              expectedOwnerMembershipVersion: clearedReference.version,
              expectedReplacementMembershipVersion: 1,
              expectedOwnerRoleVersion: 1
            }
          )
        });
        const foreignTransferContext = contextFor("foreign-ownership-transfer-target", "2026-08-15T12:24:50.000Z");
        await assertAuditedMutationNotFound({
          context: foreignTransferContext,
          targetType: "membership",
          suppliedIdentifiers: ["00000000-0000-7000-8000-0000000000d2"],
          operation: () => activationMutationService.transferOwnership(
            foreignTransferContext,
            correctionFoundation.organization.id,
            {
              replacementMembershipId: "00000000-0000-7000-8000-0000000000d2",
              expectedOwnerMembershipVersion: clearedReference.version,
              expectedReplacementMembershipVersion: 1,
              expectedOwnerRoleVersion: 1
            }
          )
        });

        const denialAuditFailureContext = contextFor("denial-audit-insert-failure", "2026-08-15T12:25:00.000Z");
        const denialAuditFailureService = new CommonOrganizationRbacService({
          database: databaseFailingWhen(
            (_statement, parameters) => parameters?.[5] === "administration.mutation.denied",
            "controlled mutation denial audit failure"
          )
        });
        await assert.rejects(
          denialAuditFailureService.patchMembership(
            denialAuditFailureContext,
            correctionFoundation.organization.id,
            absentMembershipId,
            { expectedVersion: 1, administrativeReference: "SHOULD-NOT-PERSIST" }
          ),
          /controlled mutation denial audit failure/
        );
        assert.equal(
          (await activationObservationPool.query(
            "SELECT count(*)::text AS count FROM common.audit_events WHERE request_id = $1",
            [denialAuditFailureContext.requestId]
          )).rows[0]?.count,
          "0"
        );
        assert.equal(
          (await activationObservationPool.query(
            "SELECT count(*)::text AS count FROM common.memberships WHERE organization_id = $1::uuid AND administrative_reference = 'SHOULD-NOT-PERSIST'",
            [correctionFoundation.organization.id]
          )).rows[0]?.count,
          "0"
        );
      } finally {
        await Promise.all([activationMutationPool.end(), activationObservationPool.end()]);
      }

      const legacyOrganizationId = randomUUID();
      const legacyMembershipId = randomUUID();
      const legacyStaffId = randomUUID();
      await wp001Pool.query(
        "INSERT INTO common.organizations (id, code, legal_name, display_name) VALUES ($1::uuid, 'wp002-legacy', 'WP-002 Legacy Organization', 'WP-002 Legacy')",
        [legacyOrganizationId]
      );
      await wp001Pool.query(
        "INSERT INTO common.memberships (id, organization_id, user_id, status, joined_on) VALUES ($1::uuid, $2::uuid, '00000000-0000-7000-8000-0000000000c1', 'ACTIVE', DATE '2026-08-15')",
        [legacyMembershipId, legacyOrganizationId]
      );
      await wp001Pool.query(
        "INSERT INTO common.staff_profiles (id, organization_id, membership_id, staff_code, employment_status) VALUES ($1::uuid, $2::uuid, $3::uuid, 'LEGACY-OWNER', 'ACTIVE')",
        [legacyStaffId, legacyOrganizationId, legacyMembershipId]
      );
      const legacyBootstrapSession = await insertAuthenticatedContextSession({
        userId: "00000000-0000-7000-8000-0000000000c1",
        organizationId: legacyOrganizationId,
        membershipId: legacyMembershipId,
        timestamp: "2026-08-15T11:19:00.000Z",
        fill: 0xa1
      });
      const legacyBootstrapContext = tenantContext({
        userId: "00000000-0000-7000-8000-0000000000c1",
        organizationId: legacyOrganizationId,
        membershipId: legacyMembershipId,
        sessionId: legacyBootstrapSession.sessionId,
        timestamp: "2026-08-15T11:19:30.000Z",
        suffix: "pre-bootstrap-authority"
      });
      await assert.rejects(
        rbac.evaluateAuthorization({
          context: legacyBootstrapContext,
          permissionKey: "common.organization.admin",
          referenceTime: legacyBootstrapContext.referenceTime
        }),
        { status: 404, code: "RESOURCE_NOT_FOUND" },
        "A contextual session used protected Owner authority before explicit bootstrap."
      );
      const bootstrapRace = await Promise.allSettled([
        rbac.bootstrapOrganization({ organizationId: legacyOrganizationId, expectedOrganizationVersion: 1, firstOwnerMembershipId: legacyMembershipId, expectedMembershipVersion: 1, evidence: wp002Evidence("2026-08-15T11:20:00.000Z", "bootstrap-one") }),
        rbac.bootstrapOrganization({ organizationId: legacyOrganizationId, expectedOrganizationVersion: 1, firstOwnerMembershipId: legacyMembershipId, expectedMembershipVersion: 1, evidence: wp002Evidence("2026-08-15T11:20:00.000Z", "bootstrap-two") })
      ]);
      assert.equal(bootstrapRace.filter((result) => result.status === "fulfilled").length, 1);
      assert.equal(bootstrapRace.filter((result) => result.status === "rejected" && result.reason?.code === "STATE_CONFLICT").length, 1);
      assert.equal(await query(environment, `SELECT count(*) FROM common.roles WHERE organization_id = '${legacyOrganizationId}' AND is_builtin = true;`), "2");
      assert.equal(await query(environment, `SELECT count(*) FROM common.role_permissions WHERE organization_id = '${legacyOrganizationId}';`), "41");
      assert.deepEqual(
        (await wp001Pool.query(
          `SELECT status, revocation_reason AS "revocationReason"
           FROM common.sessions
           WHERE id = $1::uuid`,
          [legacyBootstrapSession.sessionId]
        )).rows,
        [{ status: "REVOKED", revocationReason: "SESSION_REVOKED" }]
      );
      await assert.rejects(
        service.currentPrincipal(
          legacyBootstrapSession.sessionToken,
          evidenceAt("2026-08-15T11:21:00.000Z", "bootstrap-session-revoked")
        ),
        { status: 401, code: "SESSION_REVOKED" }
      );
      await assert.rejects(
        rbac.evaluateAuthorization({
          context: { ...legacyBootstrapContext, referenceTime: new Date("2026-08-15T11:21:30.000Z") },
          permissionKey: "common.organization.admin",
          referenceTime: new Date("2026-08-15T11:21:30.000Z")
        }),
        { status: 404, code: "RESOURCE_NOT_FOUND" },
        "The replaced bootstrap context used newly created Owner authority."
      );
      assert.equal(
        await query(environment, `
          SELECT count(*)
          FROM common.audit_events
          WHERE organization_id = '${legacyOrganizationId}'
            AND action = 'auth.session.revoked'
            AND target_id = '${legacyBootstrapSession.sessionId}'
            AND reason_code = 'SESSION_REVOKED';
        `),
        "1"
      );
      assert.equal(
        await query(environment, `
          SELECT count(DISTINCT request_id)::text || ':' || count(DISTINCT correlation_id)::text
          FROM common.audit_events
          WHERE organization_id = '${legacyOrganizationId}'
            AND action IN ('auth.session.revoked', 'organization.owner.bootstrapped');
        `),
        "1:1",
        "Bootstrap mutation, contextual-session revocation and administration audit did not share one cause."
      );
      const freshBootstrapSession = await insertAuthenticatedContextSession({
        userId: "00000000-0000-7000-8000-0000000000c1",
        organizationId: legacyOrganizationId,
        membershipId: legacyMembershipId,
        timestamp: "2026-08-15T11:22:00.000Z",
        fill: 0xb1
      });
      const freshBootstrapContext = tenantContext({
        userId: "00000000-0000-7000-8000-0000000000c1",
        organizationId: legacyOrganizationId,
        membershipId: legacyMembershipId,
        sessionId: freshBootstrapSession.sessionId,
        timestamp: "2026-08-15T11:23:00.000Z",
        suffix: "fresh-bootstrap-owner"
      });
      assert.equal((await rbac.evaluateAuthorization({
        context: freshBootstrapContext,
        permissionKey: "common.organization.admin",
        referenceTime: freshBootstrapContext.referenceTime
      })).allowed, true);

      const rollbackBootstrapOrganizationId = randomUUID();
      const rollbackBootstrapMembershipId = randomUUID();
      const rollbackBootstrapStaffId = randomUUID();
      await wp001Pool.query(
        "INSERT INTO common.organizations (id, code, legal_name, display_name) VALUES ($1::uuid, 'wp002-bootstrap-rollback', 'WP-002 Bootstrap Rollback Organization', 'WP-002 Bootstrap Rollback')",
        [rollbackBootstrapOrganizationId]
      );
      await wp001Pool.query(
        "INSERT INTO common.memberships (id, organization_id, user_id, status, joined_on) VALUES ($1::uuid, $2::uuid, '00000000-0000-7000-8000-0000000000c1', 'ACTIVE', DATE '2026-08-15')",
        [rollbackBootstrapMembershipId, rollbackBootstrapOrganizationId]
      );
      await wp001Pool.query(
        "INSERT INTO common.staff_profiles (id, organization_id, membership_id, staff_code, employment_status) VALUES ($1::uuid, $2::uuid, $3::uuid, 'ROLLBACK-OWNER', 'ACTIVE')",
        [rollbackBootstrapStaffId, rollbackBootstrapOrganizationId, rollbackBootstrapMembershipId]
      );
      const rollbackBootstrapSession = await insertAuthenticatedContextSession({
        userId: "00000000-0000-7000-8000-0000000000c1",
        organizationId: rollbackBootstrapOrganizationId,
        membershipId: rollbackBootstrapMembershipId,
        timestamp: "2026-08-15T11:24:00.000Z",
        fill: 0xb2
      });
      const rollbackBootstrapEvidence = wp002Evidence(
        "2026-08-15T11:25:00.000Z",
        "bootstrap-audit-failure"
      );
      const rollbackBootstrapService = new CommonOrganizationRbacService({
        database: {
          query: database.query,
          transaction: (operation) => database.transaction((transaction) => operation({
            query(statement, parameters) {
              if (parameters?.[5] === "organization.owner.bootstrapped") {
                throw new Error("controlled bootstrap administration audit failure");
              }
              return transaction.query(statement, parameters);
            }
          }))
        }
      });
      await assert.rejects(
        rollbackBootstrapService.bootstrapOrganization({
          organizationId: rollbackBootstrapOrganizationId,
          expectedOrganizationVersion: 1,
          firstOwnerMembershipId: rollbackBootstrapMembershipId,
          expectedMembershipVersion: 1,
          evidence: rollbackBootstrapEvidence
        }),
        /controlled bootstrap administration audit failure/
      );
      assert.equal(
        await query(environment, `SELECT count(*) FROM common.roles WHERE organization_id = '${rollbackBootstrapOrganizationId}';`),
        "0"
      );
      assert.equal(
        await query(environment, `SELECT count(*) FROM common.membership_roles WHERE organization_id = '${rollbackBootstrapOrganizationId}';`),
        "0"
      );
      assert.equal(
        await query(environment, `SELECT status FROM common.sessions WHERE id = '${rollbackBootstrapSession.sessionId}';`),
        "ACTIVE"
      );
      assert.equal(
        (await wp001Pool.query(
          "SELECT count(*)::text AS count FROM common.audit_events WHERE request_id = $1",
          [rollbackBootstrapEvidence.requestId]
        )).rows[0]?.count,
        "0"
      );
      assert.equal(await query(environment, `SELECT count(*) FROM common.audit_events WHERE action IN ('user.created','user.credential.established','user.status.changed') AND organization_id IS NULL AND (change_summary::text ~* 'email|username|credential|password|token|cookie|secret');`), "0");

      await expectSqlFailure(environment, "INSERT INTO common.roles (id, role_key, display_name) VALUES ('00000000-0000-7000-8000-000000000201','missing_org','Missing Org');", "Non-null tenant key");
      await expectSqlFailure(environment, "INSERT INTO common.staff_profiles (id, organization_id, membership_id, staff_code) VALUES ('00000000-0000-7000-8000-000000000202','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000d2','CROSS');", "Cross-tenant staff membership");
      await expectSqlFailure(environment, "INSERT INTO common.membership_roles (organization_id, membership_id, role_id) VALUES ('00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000d1','00000000-0000-7000-8000-0000000000f2');", "Cross-tenant role assignment");
      await expectSqlFailure(environment, "INSERT INTO common.access_grants (id,organization_id,membership_id,client_organization_id,organization_relationship_id,scope_type,domain_scope,effective_from) VALUES ('00000000-0000-7000-8000-000000000203','00000000-0000-7000-8000-0000000000a2','00000000-0000-7000-8000-0000000000d2','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000b1','ORGANIZATION','COMMON',DATE '2026-01-01');", "Invalid provider/client relationship");
      await expectSqlFailure(environment, "INSERT INTO common.access_grants (id,organization_id,membership_id,client_organization_id,organization_relationship_id,scope_type,domain_scope,effective_from) VALUES ('00000000-0000-7000-8000-000000000211','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000d1','00000000-0000-7000-8000-0000000000a2','00000000-0000-7000-8000-0000000000b1','ORGANIZATION','COMMON',DATE '2025-12-31');", "Grant dates outside relationship");
      await expectSqlFailure(environment, "UPDATE common.organization_relationships SET status = 'INACTIVE' WHERE id = '00000000-0000-7000-8000-0000000000b1';", "Relationship change invalidating active grant");
      await query(environment, "UPDATE common.access_grants SET status = 'SUSPENDED' WHERE id = '00000000-0000-7000-8000-000000000121';");
      await expectSqlFailure(environment, "UPDATE common.organization_relationships SET effective_to = DATE '2026-06-30' WHERE id = '00000000-0000-7000-8000-0000000000b1';", "Relationship change invalidating suspended grant");
      await query(environment, "UPDATE common.access_grants SET status = 'ACTIVE' WHERE id = '00000000-0000-7000-8000-000000000121';");
      await expectSqlFailure(environment, "INSERT INTO common.organization_relationships (id,organization_id,related_organization_id,relationship_type,effective_from) VALUES ('00000000-0000-7000-8000-000000000212','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000a1','PROVIDES_SERVICE_TO',DATE '2026-01-01');", "Self relationship");
      await query(environment, "INSERT INTO common.organization_relationships (id,organization_id,related_organization_id,relationship_type,status,effective_from) VALUES ('00000000-0000-7000-8000-0000000000b2','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000a2','ACCOUNTING_SERVICE_FOR','INACTIVE',DATE '2026-01-01');");
      await expectSqlFailure(environment, "INSERT INTO common.access_grants (id,organization_id,membership_id,client_organization_id,organization_relationship_id,scope_type,domain_scope,status,effective_from) VALUES ('00000000-0000-7000-8000-000000000213','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000d1','00000000-0000-7000-8000-0000000000a2','00000000-0000-7000-8000-0000000000b2','ORGANIZATION','COMMON','ACTIVE',DATE '2026-01-01');", "Inactive relationship grant");
      await expectSqlFailure(environment, "INSERT INTO common.access_grants (id,organization_id,membership_id,client_organization_id,organization_relationship_id,branch_id,scope_type,domain_scope,effective_from) VALUES ('00000000-0000-7000-8000-000000000204','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000d1','00000000-0000-7000-8000-0000000000a2','00000000-0000-7000-8000-0000000000b1','00000000-0000-7000-8000-000000000101','BRANCH','COMMON',DATE '2026-01-01');", "Cross-tenant branch scope");
      await expectSqlFailure(environment, "INSERT INTO common.access_grants (id,organization_id,membership_id,client_organization_id,organization_relationship_id,fiscal_year_id,scope_type,domain_scope,effective_from) VALUES ('00000000-0000-7000-8000-000000000205','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000d1','00000000-0000-7000-8000-0000000000a2','00000000-0000-7000-8000-0000000000b1','00000000-0000-7000-8000-000000000111','FISCAL_YEAR','COMMON',DATE '2026-01-01');", "Cross-tenant fiscal-year scope");

      await query(environment, `
        INSERT INTO common.organization_relationships (
          id, organization_id, related_organization_id, relationship_type, effective_from
        ) VALUES
          ('00000000-0000-7000-8000-0000000000b3','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000a2','PROVIDES_SERVICE_TO',DATE '2026-01-03'),
          ('00000000-0000-7000-8000-0000000000b4','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000a2','PROVIDES_SERVICE_TO',DATE '2026-01-04'),
          ('00000000-0000-7000-8000-0000000000b5','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000a2','PROVIDES_SERVICE_TO',DATE '2026-01-05'),
          ('00000000-0000-7000-8000-0000000000b6','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000a2','PROVIDES_SERVICE_TO',DATE '2026-01-06'),
          ('00000000-0000-7000-8000-0000000000b7','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000a2','PROVIDES_SERVICE_TO',DATE '2026-01-07'),
          ('00000000-0000-7000-8000-0000000000b8','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000a2','PROVIDES_SERVICE_TO',DATE '2026-01-08'),
          ('00000000-0000-7000-8000-0000000000b9','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000a2','PROVIDES_SERVICE_TO',DATE '2026-01-09'),
          ('00000000-0000-7000-8000-0000000000ba','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000a2','PROVIDES_SERVICE_TO',DATE '2026-01-10');
        INSERT INTO common.access_grants (
          id, organization_id, membership_id, client_organization_id, organization_relationship_id,
          scope_type, domain_scope, status, effective_from, effective_to, revoked_at
        ) VALUES
          ('00000000-0000-7000-8000-000000000304','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000d1','00000000-0000-7000-8000-0000000000a2','00000000-0000-7000-8000-0000000000b7','ORGANIZATION','COMMON','REVOKED',DATE '2026-06-01',DATE '2026-12-31',CURRENT_TIMESTAMP),
          ('00000000-0000-7000-8000-000000000305','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000d1','00000000-0000-7000-8000-0000000000a2','00000000-0000-7000-8000-0000000000b8','ORGANIZATION','COMMON','REVOKED',DATE '2026-06-01',DATE '2026-12-31',CURRENT_TIMESTAMP),
          ('00000000-0000-7000-8000-000000000306','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000d1','00000000-0000-7000-8000-0000000000a2','00000000-0000-7000-8000-0000000000b9','ORGANIZATION','COMMON','REVOKED',DATE '2026-06-01',DATE '2026-12-31',CURRENT_TIMESTAMP),
          ('00000000-0000-7000-8000-000000000307','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000d1','00000000-0000-7000-8000-0000000000a2','00000000-0000-7000-8000-0000000000ba','ORGANIZATION','COMMON','REVOKED',DATE '2026-06-01',DATE '2026-12-31',CURRENT_TIMESTAMP);
      `);

      const activeGrant = (id, relationshipId) => `
        INSERT INTO common.access_grants (
          id, organization_id, membership_id, client_organization_id, organization_relationship_id,
          scope_type, domain_scope, effective_from, effective_to
        ) VALUES (
          '${id}','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000d1',
          '00000000-0000-7000-8000-0000000000a2','${relationshipId}',
          'ORGANIZATION','COMMON',DATE '2026-06-01',DATE '2026-12-31'
        );`;
      await verifySerializedRejection(
        environment, port, "Grant-create-first versus relationship deactivation",
        activeGrant("00000000-0000-7000-8000-000000000301", "00000000-0000-7000-8000-0000000000b3"),
        "UPDATE common.organization_relationships SET status = 'INACTIVE' WHERE id = '00000000-0000-7000-8000-0000000000b3';"
      );
      await verifySerializedRejection(
        environment, port, "Relationship-deactivation-first versus grant creation",
        "UPDATE common.organization_relationships SET status = 'INACTIVE' WHERE id = '00000000-0000-7000-8000-0000000000b4';",
        activeGrant("00000000-0000-7000-8000-000000000302", "00000000-0000-7000-8000-0000000000b4")
      );
      await verifySerializedRejection(
        environment, port, "Grant-create-first versus relationship contraction",
        activeGrant("00000000-0000-7000-8000-000000000303", "00000000-0000-7000-8000-0000000000b5"),
        "UPDATE common.organization_relationships SET effective_to = DATE '2026-05-31' WHERE id = '00000000-0000-7000-8000-0000000000b5';"
      );
      await verifySerializedRejection(
        environment, port, "Relationship-contraction-first versus grant creation",
        "UPDATE common.organization_relationships SET effective_to = DATE '2026-05-31' WHERE id = '00000000-0000-7000-8000-0000000000b6';",
        activeGrant("00000000-0000-7000-8000-000000000308", "00000000-0000-7000-8000-0000000000b6")
      );
      await verifySerializedRejection(
        environment, port, "Grant-reactivation-first versus relationship deactivation",
        "UPDATE common.access_grants SET status = 'ACTIVE', revoked_at = NULL WHERE id = '00000000-0000-7000-8000-000000000304';",
        "UPDATE common.organization_relationships SET status = 'INACTIVE' WHERE id = '00000000-0000-7000-8000-0000000000b7';"
      );
      await verifySerializedRejection(
        environment, port, "Relationship-deactivation-first versus grant reactivation",
        "UPDATE common.organization_relationships SET status = 'INACTIVE' WHERE id = '00000000-0000-7000-8000-0000000000b8';",
        "UPDATE common.access_grants SET status = 'ACTIVE', revoked_at = NULL WHERE id = '00000000-0000-7000-8000-000000000305';"
      );
      await verifySerializedRejection(
        environment, port, "Grant-reactivation-first versus relationship contraction",
        "UPDATE common.access_grants SET status = 'ACTIVE', revoked_at = NULL WHERE id = '00000000-0000-7000-8000-000000000306';",
        "UPDATE common.organization_relationships SET effective_to = DATE '2026-05-31' WHERE id = '00000000-0000-7000-8000-0000000000b9';"
      );
      await verifySerializedRejection(
        environment, port, "Relationship-contraction-first versus grant reactivation",
        "UPDATE common.organization_relationships SET effective_to = DATE '2026-05-31' WHERE id = '00000000-0000-7000-8000-0000000000ba';",
        "UPDATE common.access_grants SET status = 'ACTIVE', revoked_at = NULL WHERE id = '00000000-0000-7000-8000-000000000307';"
      );
      assert.equal(await query(environment, `
        SELECT count(*)
        FROM common.access_grants AS grant_record
        JOIN common.organization_relationships AS relationship_record
          ON relationship_record.organization_id = grant_record.organization_id
         AND relationship_record.related_organization_id = grant_record.client_organization_id
         AND relationship_record.id = grant_record.organization_relationship_id
        WHERE grant_record.status IN ('ACTIVE', 'SUSPENDED')
          AND (
            relationship_record.status <> 'ACTIVE'
            OR grant_record.effective_from < relationship_record.effective_from
            OR (relationship_record.effective_to IS NOT NULL AND (
              grant_record.effective_to IS NULL OR grant_record.effective_to > relationship_record.effective_to
            ))
          );
      `), "0");
      await expectSqlFailure(environment, "UPDATE common.documents SET current_version_id = '00000000-0000-7000-8000-000000000142' WHERE id = '00000000-0000-7000-8000-000000000131';", "Wrong-document current version");
      await expectSqlFailure(environment, "INSERT INTO common.document_versions (id,organization_id,document_id,version_number,storage_key,original_filename,content_type,byte_length,checksum,created_by_user_id) VALUES ('00000000-0000-7000-8000-000000000206','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-000000000133',2,'dummy/cross','cross.txt','text/plain',1,repeat('d',64),'00000000-0000-7000-8000-0000000000c1');", "Cross-tenant document version");
      await expectSqlFailure(environment, "INSERT INTO common.document_versions (id,organization_id,document_id,version_number,storage_key,original_filename,content_type,byte_length,checksum,malware_scan_status,created_by_user_id) VALUES ('00000000-0000-7000-8000-000000000214','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-000000000132',2,'dummy/missing-scan-time','terminal.txt','text/plain',1,repeat('e',64),'CLEAN','00000000-0000-7000-8000-0000000000c1');", "Terminal scan state without timestamp");
      await query(environment, "INSERT INTO common.document_versions (id,organization_id,document_id,version_number,storage_key,original_filename,content_type,byte_length,checksum,created_by_user_id) VALUES ('00000000-0000-7000-8000-000000000215','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-000000000132',2,'dummy/pending-scan','pending.txt','text/plain',2,repeat('f',64),'00000000-0000-7000-8000-0000000000c1');");
      await query(environment, "UPDATE common.document_versions SET malware_scan_status = 'CLEAN', malware_scanned_at = CURRENT_TIMESTAMP WHERE id = '00000000-0000-7000-8000-000000000215';");
      await expectSqlFailure(environment, "UPDATE common.document_versions SET malware_scan_status = 'FAILED', malware_scanned_at = CURRENT_TIMESTAMP WHERE id = '00000000-0000-7000-8000-000000000215';", "Terminal-to-terminal scan transition");
      await expectSqlFailure(environment, "UPDATE common.document_versions SET byte_length = 3 WHERE id = '00000000-0000-7000-8000-000000000215';", "Document-version content update");
      await expectSqlFailure(environment, "DELETE FROM common.document_versions WHERE id = '00000000-0000-7000-8000-000000000215';", "Document-version deletion");
      await expectSqlFailure(environment, "UPDATE common.document_releases SET released_at = released_at + INTERVAL '1 second' WHERE id = '00000000-0000-7000-8000-000000000152';", "Document-release update");
      await expectSqlFailure(environment, "DELETE FROM common.document_releases WHERE id = '00000000-0000-7000-8000-000000000152';", "Document-release deletion");
      await expectSqlFailure(environment, "INSERT INTO common.notification_recipients (id,organization_id,notification_id,membership_id) VALUES ('00000000-0000-7000-8000-000000000207','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-000000000161','00000000-0000-7000-8000-0000000000d2');", "Cross-tenant notification recipient");
      await expectSqlFailure(environment, "UPDATE common.notification_recipients SET status = 'READ' WHERE id = '00000000-0000-7000-8000-000000000164';", "Read notification without timestamp");
      await query(environment, "UPDATE common.notification_recipients SET status = 'READ', read_at = CURRENT_TIMESTAMP WHERE id = '00000000-0000-7000-8000-000000000164';");
      await query(environment, "UPDATE common.notification_recipients SET status = 'DISMISSED', dismissed_at = CURRENT_TIMESTAMP WHERE id = '00000000-0000-7000-8000-000000000164';");
      await query(environment, "UPDATE common.notification_recipients SET status = 'DISMISSED', dismissed_at = CURRENT_TIMESTAMP WHERE id = '00000000-0000-7000-8000-000000000165';");
      await expectSqlFailure(environment, "UPDATE common.notification_recipients SET dismissed_at = created_at - INTERVAL '1 second' WHERE id = '00000000-0000-7000-8000-000000000165';", "Dismissal timestamp before creation");
      await query(environment, `
        INSERT INTO common.notifications (id, organization_id, notification_kind) VALUES
          ('00000000-0000-7000-8000-000000000231','00000000-0000-7000-8000-0000000000a1','INSERT_STATE_PROBE_1'),
          ('00000000-0000-7000-8000-000000000232','00000000-0000-7000-8000-0000000000a1','INSERT_STATE_PROBE_2'),
          ('00000000-0000-7000-8000-000000000233','00000000-0000-7000-8000-0000000000a1','INSERT_STATE_PROBE_3'),
          ('00000000-0000-7000-8000-000000000234','00000000-0000-7000-8000-0000000000a1','INSERT_STATE_PROBE_4');
      `);
      const recipientInsert = (id, notificationId, stateValues) => `
        INSERT INTO common.notification_recipients (
          id, organization_id, notification_id, membership_id, status, read_at, dismissed_at, created_at
        ) VALUES (
          '${id}','00000000-0000-7000-8000-0000000000a1','${notificationId}',
          '00000000-0000-7000-8000-0000000000d1',${stateValues}
        );`;
      await expectSqlFailure(environment, recipientInsert("00000000-0000-7000-8000-000000000241", "00000000-0000-7000-8000-000000000231", "'UNREAD', TIMESTAMPTZ '2026-01-02 00:00:00Z', NULL, TIMESTAMPTZ '2026-01-01 00:00:00Z'"), "UNREAD insert with read timestamp");
      await expectSqlFailure(environment, recipientInsert("00000000-0000-7000-8000-000000000242", "00000000-0000-7000-8000-000000000231", "'UNREAD', NULL, TIMESTAMPTZ '2026-01-02 00:00:00Z', TIMESTAMPTZ '2026-01-01 00:00:00Z'"), "UNREAD insert with dismissal timestamp");
      await expectSqlFailure(environment, recipientInsert("00000000-0000-7000-8000-000000000243", "00000000-0000-7000-8000-000000000231", "'READ', NULL, NULL, TIMESTAMPTZ '2026-01-01 00:00:00Z'"), "READ insert without read timestamp");
      await expectSqlFailure(environment, recipientInsert("00000000-0000-7000-8000-000000000244", "00000000-0000-7000-8000-000000000231", "'READ', TIMESTAMPTZ '2026-01-02 00:00:00Z', TIMESTAMPTZ '2026-01-03 00:00:00Z', TIMESTAMPTZ '2026-01-01 00:00:00Z'"), "READ insert with dismissal timestamp");
      await expectSqlFailure(environment, recipientInsert("00000000-0000-7000-8000-000000000245", "00000000-0000-7000-8000-000000000231", "'DISMISSED', NULL, NULL, TIMESTAMPTZ '2026-01-01 00:00:00Z'"), "DISMISSED insert without dismissal timestamp");
      await expectSqlFailure(environment, recipientInsert("00000000-0000-7000-8000-000000000246", "00000000-0000-7000-8000-000000000231", "'READ', TIMESTAMPTZ '2025-12-31 00:00:00Z', NULL, TIMESTAMPTZ '2026-01-01 00:00:00Z'"), "READ insert before recipient creation");
      await expectSqlFailure(environment, recipientInsert("00000000-0000-7000-8000-000000000247", "00000000-0000-7000-8000-000000000231", "'DISMISSED', NULL, TIMESTAMPTZ '2025-12-31 00:00:00Z', TIMESTAMPTZ '2026-01-01 00:00:00Z'"), "DISMISSED insert before recipient creation");
      await query(environment, recipientInsert("00000000-0000-7000-8000-000000000248", "00000000-0000-7000-8000-000000000231", "'UNREAD', NULL, NULL, TIMESTAMPTZ '2026-01-01 00:00:00Z'"));
      await query(environment, recipientInsert("00000000-0000-7000-8000-000000000249", "00000000-0000-7000-8000-000000000232", "'READ', TIMESTAMPTZ '2026-01-02 00:00:00Z', NULL, TIMESTAMPTZ '2026-01-01 00:00:00Z'"));
      await query(environment, recipientInsert("00000000-0000-7000-8000-000000000250", "00000000-0000-7000-8000-000000000233", "'DISMISSED', NULL, TIMESTAMPTZ '2026-01-02 00:00:00Z', TIMESTAMPTZ '2026-01-01 00:00:00Z'"));
      await query(environment, recipientInsert("00000000-0000-7000-8000-000000000251", "00000000-0000-7000-8000-000000000234", "'DISMISSED', TIMESTAMPTZ '2026-01-02 00:00:00Z', TIMESTAMPTZ '2026-01-03 00:00:00Z', TIMESTAMPTZ '2026-01-01 00:00:00Z'"));
      await expectSqlFailure(environment, "INSERT INTO common.branches (id,organization_id,code,name) VALUES ('00000000-0000-7000-8000-000000000208','00000000-0000-7000-8000-0000000000a1','A-HO','Duplicate');", "Tenant-scoped branch code");
      await expectSqlFailure(environment, "INSERT INTO common.notification_deliveries (id,organization_id,notification_recipient_id,channel,attempt_number) VALUES ('00000000-0000-7000-8000-000000000209','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-000000000164','IN_APP',1);", "Tenant-scoped delivery attempt");
      await expectSqlFailure(environment, "INSERT INTO common.inbox_receipts (id,organization_id,consumer_name,event_id) VALUES ('00000000-0000-7000-8000-000000000210','00000000-0000-7000-8000-0000000000a1','dummy-consumer','00000000-0000-7000-8000-000000000173');", "Tenant-scoped inbox receipt");
      await query(environment, `
        INSERT INTO common.audit_events (
          id, organization_id, action, outcome, correlation_id, target_domain, target_type
        ) VALUES (
          '00000000-0000-7000-8000-000000000176','00000000-0000-7000-8000-0000000000a1',
          'common.system.probe','SUCCESS','dummy-system-actor','COMMON','system'
        );
        INSERT INTO common.audit_events (
          id, organization_id, actor_user_id, action, outcome, correlation_id, target_domain, target_type
        ) VALUES (
          '00000000-0000-7000-8000-000000000177','00000000-0000-7000-8000-0000000000a1',
          '00000000-0000-7000-8000-0000000000c1','common.global.probe','SUCCESS','dummy-global-actor','COMMON','user'
        );
        INSERT INTO common.audit_events (
          id, organization_id, actor_user_id, actor_membership_organization_id, actor_membership_id,
          action, outcome, correlation_id, target_domain, target_type
        ) VALUES (
          '00000000-0000-7000-8000-000000000178','00000000-0000-7000-8000-0000000000a1',
          '00000000-0000-7000-8000-0000000000c1','00000000-0000-7000-8000-0000000000a1',
          '00000000-0000-7000-8000-0000000000d1','common.member.probe','SUCCESS','dummy-member-actor','COMMON','membership'
        );
      `);
      await expectSqlFailure(environment, "INSERT INTO common.audit_events (id,organization_id,access_grant_id,action,outcome,correlation_id,target_domain,target_type) VALUES ('00000000-0000-7000-8000-000000000216','00000000-0000-7000-8000-0000000000a2','00000000-0000-7000-8000-000000000121','invalid','SUCCESS','invalid-grant-only','COMMON','audit');", "Grant context without membership");
      await expectSqlFailure(environment, "INSERT INTO common.audit_events (id,organization_id,actor_user_id,actor_membership_organization_id,action,outcome,correlation_id,target_domain,target_type) VALUES ('00000000-0000-7000-8000-000000000217','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000c1','00000000-0000-7000-8000-0000000000a1','invalid','SUCCESS','partial-membership','COMMON','audit');", "Partial membership context");
      await expectSqlFailure(environment, "INSERT INTO common.audit_events (id,organization_id,actor_user_id,actor_membership_organization_id,actor_membership_id,action,outcome,correlation_id,target_domain,target_type) VALUES ('00000000-0000-7000-8000-000000000218','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000c2','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000d1','invalid','SUCCESS','mismatched-user','COMMON','audit');", "Actor membership belongs to another user");
      await expectSqlFailure(environment, "INSERT INTO common.audit_events (id,organization_id,actor_user_id,actor_membership_organization_id,actor_membership_id,action,outcome,correlation_id,target_domain,target_type) VALUES ('00000000-0000-7000-8000-000000000219','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000c2','00000000-0000-7000-8000-0000000000a2','00000000-0000-7000-8000-0000000000d2','invalid','SUCCESS','missing-cross-grant','COMMON','audit');", "Cross-organization membership without grant");
      await expectSqlFailure(environment, "INSERT INTO common.audit_events (id,organization_id,actor_user_id,actor_membership_organization_id,actor_membership_id,access_grant_id,action,outcome,correlation_id,target_domain,target_type) VALUES ('00000000-0000-7000-8000-000000000220','00000000-0000-7000-8000-0000000000a1','00000000-0000-7000-8000-0000000000c2','00000000-0000-7000-8000-0000000000a2','00000000-0000-7000-8000-0000000000d2','00000000-0000-7000-8000-000000000121','invalid','SUCCESS','wrong-grant-context','COMMON','audit');", "Inconsistent provider/client grant context");
      await expectSqlFailure(environment, "UPDATE common.audit_events SET action = 'changed' WHERE id = '00000000-0000-7000-8000-000000000172';", "Audit update");
      await expectSqlFailure(environment, "DELETE FROM common.audit_events WHERE id = '00000000-0000-7000-8000-000000000172';", "Audit delete");
      await expectSqlFailure(environment, "DELETE FROM common.organizations WHERE id = '00000000-0000-7000-8000-0000000000a2';", "Audit cascade protection");
      assert.equal(await query(environment, "SELECT count(*) FROM common.audit_events WHERE id = '00000000-0000-7000-8000-000000000172';"), "1");

      const lockMarker = `DAY4_LOCK_READY_${randomUUID().slice(0, 8)}`;
      const lockApplicationName = `day4-lock-${randomUUID().slice(0, 8)}`;
      const lockHolder = startMarkedPsqlCommand(environment, `
        SET application_name = '${lockApplicationName}';
        SELECT pg_advisory_lock(40400420260810::bigint);
        SELECT '${lockMarker}';
        SELECT pg_sleep(12);
        SELECT pg_advisory_unlock(40400420260810::bigint);
      `, lockMarker, 20_000);
      void lockHolder.ready.catch(() => undefined);
      await waitForSessionWaitEvent(environment, lockApplicationName, "Timeout");
      const lockTimeout = await migrate(environment, port);
      assert.notEqual(lockTimeout.status, 0, "Migration runner ignored the bounded advisory lock timeout.");
      assert.equal(await query(environment, "SELECT count(*) FROM common.schema_migrations;"), "6");
      assert.equal((await lockHolder.completed).status, 0, "Advisory-lock fixture failed to release its lock.");

      temporaryMigrations = await mkdtemp(join(tmpdir(), "day4-migrations-"));
      await copyMigrationFixture("database/migrations", temporaryMigrations);
      const lastMigration = join(temporaryMigrations, "common/20260815T120000Z_common_add-organization-rbac-administration.sql");
      await appendFile(lastMigration, "\n-- deliberate checksum-change fixture\n");
      const changedChecksum = await migrate(environment, port, temporaryMigrations);
      assert.notEqual(changedChecksum.status, 0, "Changed migration checksum unexpectedly passed.");
      assert.equal(await query(environment, "SELECT count(*) FROM common.schema_migrations;"), "6");

      await writeFile(lastMigration, await readFile("database/migrations/common/20260815T120000Z_common_add-organization-rbac-administration.sql"));
      const firstMigration = join(temporaryMigrations, "common/20260810T134530Z_common_create-namespaces.sql");
      const firstMigrationContent = await readFile(firstMigration, "utf8");
      await rm(firstMigration);
      const missingHistory = await migrate(environment, port, temporaryMigrations);
      assert.notEqual(missingHistory.status, 0, "Missing applied migration history unexpectedly passed.");
      assert.equal(await query(environment, "SELECT count(*) FROM common.schema_migrations;"), "6");
      await writeFile(firstMigration, firstMigrationContent);

      const failingMigration = join(temporaryMigrations, "common/20980101T000000Z_common_transaction-rollback-probe.sql");
      await writeFile(
        failingMigration,
        "CREATE TABLE common.transaction_rollback_probe (id uuid PRIMARY KEY);\nSELECT 1 / 0;\n"
      );
      const failedTransaction = await migrate(environment, port, temporaryMigrations);
      assert.notEqual(failedTransaction.status, 0, "Deliberately failing migration unexpectedly passed.");
      assert.equal(await query(environment, "SELECT to_regclass('common.transaction_rollback_probe');"), "");
      assert.equal(await query(environment, "SELECT count(*) FROM common.schema_migrations;"), "6");
      await rm(failingMigration);

      await writeFile(
        join(temporaryMigrations, "common/20990101T000000Z_common_forward-correction-probe.sql"),
        "CREATE TABLE common.forward_correction_probe (id uuid PRIMARY KEY, note text NOT NULL);\n"
      );
      const forwardCorrection = await migrate(environment, port, temporaryMigrations);
      assert.equal(forwardCorrection.status, 0, "Reviewed forward-correction fixture failed.");
      assert.match(forwardCorrection.stdout, /7 known, 1 applied/);
      assert.equal(await query(environment, "SELECT to_regclass('common.forward_correction_probe');"), "common.forward_correction_probe");
      assert.equal(await query(environment, "SELECT count(*) FROM common.schema_migrations;"), "7");

      await writeFile(
        join(temporaryMigrations, "common/20990102T000000Z_common_change-string-mode-fixture.sql"),
        "SET standard_conforming_strings = off;\n"
      );
      await writeFile(
        join(temporaryMigrations, "common/20990102T000001Z_common_verify-string-mode-fixture.sql"),
        `DO $mode$
        BEGIN
          IF current_setting('standard_conforming_strings') IS DISTINCT FROM 'on' THEN
            RAISE EXCEPTION 'migration runner did not establish standard_conforming_strings=on';
          END IF;
        END
        $mode$;
        CREATE TABLE common.string_mode_probe (id uuid PRIMARY KEY);
        `
      );
      const knownStringMode = await migrate(environment, port, temporaryMigrations);
      assertCommandSucceeded(knownStringMode, "Known string-parsing mode migration verification");
      assert.match(knownStringMode.stdout, /9 known, 2 applied/);
      assert.equal(await query(environment, "SELECT to_regclass('common.string_mode_probe');"), "common.string_mode_probe");
      assert.equal(await query(environment, "SELECT count(*) FROM common.schema_migrations;"), "9");

      const fixtureNoOp = await migrate(environment, port, temporaryMigrations);
      assertCommandSucceeded(fixtureNoOp, "Fixture migration no-op verification");
      assert.match(fixtureNoOp.stdout, /9 known, 0 applied/);
      assert.equal(await query(environment, "SELECT count(*) FROM common.schema_migrations;"), "9");
    } catch (error) {
      primaryFailure = error;
    } finally {
      try {
        if (wp001HttpServer) {
          await new Promise((resolve) => wp001HttpServer.close(() => resolve()));
        }
        if (wp001Router) await wp001Router.close();
        if (wp001Pool) await wp001Pool.end();
        if (temporaryMigrations) await rm(temporaryMigrations, { recursive: true, force: true });
        await cleanup(environment);
      } catch (error) {
        cleanupFailure = error;
      }
      signalCleanup.remove();
    }
    if (primaryFailure && cleanupFailure) {
      throw new AggregateError([primaryFailure, cleanupFailure], "Day 4 database verification and exact-project cleanup both failed.");
    }
    if (primaryFailure) throw primaryFailure;
    if (cleanupFailure) throw cleanupFailure;
    assertProjectResourcesAbsent(project);
  });

  test("isolated Day 4 database cleanup handles SIGINT and SIGTERM", async () => {
    await Promise.all([verifyInterruptionCleanup("SIGINT"), verifyInterruptionCleanup("SIGTERM")]);
  });
}
