import assert from "node:assert/strict";
import { appendFile, chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadMigrations } from "../../apps/api/scripts/migrate.mjs";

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
        concurrentMigrations.map((result) => /4 known, (\d+) applied/.exec(result.stdout)?.[1]).sort(),
        ["0", "4"],
        "Concurrent migration runners did not serialize into one application and one no-op."
      );
      const noOpMigration = await migrate(environment, port);
      assertCommandSucceeded(noOpMigration, "Migration no-op verification");
      assert.match(noOpMigration.stdout, /4 known, 0 applied/);

      assert.equal(await query(environment, "SELECT string_agg(schema_name, ',' ORDER BY schema_name) FROM information_schema.schemata WHERE schema_name IN ('common','practice','accounting');"), "accounting,common,practice");
      assert.equal(await query(environment, "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE';"), "0");
      assert.equal(await query(environment, "SELECT count(*) FROM information_schema.tables WHERE table_schema IN ('practice','accounting');"), "0");
      assert.equal(await query(environment, "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'common' AND table_type = 'BASE TABLE';"), "26");
      assert.equal(await query(environment, `
        SELECT count(*)
        FROM information_schema.tables AS table_record
        WHERE table_record.table_schema = 'common'
          AND table_record.table_type = 'BASE TABLE'
          AND table_record.table_name NOT IN ('schema_migrations', 'organizations', 'users', 'permission_catalog')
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
      assert.equal(ledgerBefore.split(",").length, 4);

      await query(environment, seedSql);
      assert.equal(await query(environment, "SELECT count(*) FROM common.organizations;"), "2");
      assert.equal(await query(environment, "SELECT count(*) FROM common.staff_profiles;"), "2");
      assert.equal(await query(environment, "SELECT count(*) FROM common.document_versions;"), "3");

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
      assert.equal(await query(environment, "SELECT count(*) FROM common.schema_migrations;"), "4");
      assert.equal((await lockHolder.completed).status, 0, "Advisory-lock fixture failed to release its lock.");

      temporaryMigrations = await mkdtemp(join(tmpdir(), "day4-migrations-"));
      await copyMigrationFixture("database/migrations", temporaryMigrations);
      const lastMigration = join(temporaryMigrations, "common/20260810T134533Z_common_create-events-notifications-audit.sql");
      await appendFile(lastMigration, "\n-- deliberate checksum-change fixture\n");
      const changedChecksum = await migrate(environment, port, temporaryMigrations);
      assert.notEqual(changedChecksum.status, 0, "Changed migration checksum unexpectedly passed.");
      assert.equal(await query(environment, "SELECT count(*) FROM common.schema_migrations;"), "4");

      await writeFile(lastMigration, await readFile("database/migrations/common/20260810T134533Z_common_create-events-notifications-audit.sql"));
      const firstMigration = join(temporaryMigrations, "common/20260810T134530Z_common_create-namespaces.sql");
      const firstMigrationContent = await readFile(firstMigration, "utf8");
      await rm(firstMigration);
      const missingHistory = await migrate(environment, port, temporaryMigrations);
      assert.notEqual(missingHistory.status, 0, "Missing applied migration history unexpectedly passed.");
      assert.equal(await query(environment, "SELECT count(*) FROM common.schema_migrations;"), "4");
      await writeFile(firstMigration, firstMigrationContent);

      const failingMigration = join(temporaryMigrations, "common/20980101T000000Z_common_transaction-rollback-probe.sql");
      await writeFile(
        failingMigration,
        "CREATE TABLE common.transaction_rollback_probe (id uuid PRIMARY KEY);\nSELECT 1 / 0;\n"
      );
      const failedTransaction = await migrate(environment, port, temporaryMigrations);
      assert.notEqual(failedTransaction.status, 0, "Deliberately failing migration unexpectedly passed.");
      assert.equal(await query(environment, "SELECT to_regclass('common.transaction_rollback_probe');"), "");
      assert.equal(await query(environment, "SELECT count(*) FROM common.schema_migrations;"), "4");
      await rm(failingMigration);

      await writeFile(
        join(temporaryMigrations, "common/20990101T000000Z_common_forward-correction-probe.sql"),
        "CREATE TABLE common.forward_correction_probe (id uuid PRIMARY KEY, note text NOT NULL);\n"
      );
      const forwardCorrection = await migrate(environment, port, temporaryMigrations);
      assert.equal(forwardCorrection.status, 0, "Reviewed forward-correction fixture failed.");
      assert.match(forwardCorrection.stdout, /5 known, 1 applied/);
      assert.equal(await query(environment, "SELECT to_regclass('common.forward_correction_probe');"), "common.forward_correction_probe");
      assert.equal(await query(environment, "SELECT count(*) FROM common.schema_migrations;"), "5");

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
      assert.match(knownStringMode.stdout, /7 known, 2 applied/);
      assert.equal(await query(environment, "SELECT to_regclass('common.string_mode_probe');"), "common.string_mode_probe");
      assert.equal(await query(environment, "SELECT count(*) FROM common.schema_migrations;"), "7");

      const fixtureNoOp = await migrate(environment, port, temporaryMigrations);
      assertCommandSucceeded(fixtureNoOp, "Fixture migration no-op verification");
      assert.match(fixtureNoOp.stdout, /7 known, 0 applied/);
      assert.equal(await query(environment, "SELECT count(*) FROM common.schema_migrations;"), "7");
    } catch (error) {
      primaryFailure = error;
    } finally {
      try {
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
