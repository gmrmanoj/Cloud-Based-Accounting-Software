import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const modulePath = fileURLToPath(import.meta.url);
const repositoryRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const configuredRoot = process.env.MIGRATIONS_ROOT?.trim();
const migrationsRoot = configuredRoot
  ? (isAbsolute(configuredRoot) ? configuredRoot : resolve(process.cwd(), configuredRoot))
  : join(repositoryRoot, "database/migrations");
const databaseUrl = process.env.DATABASE_URL?.trim();
const migrationPattern = /^(\d{8}T\d{6}Z)_(common|practice|accounting)_([a-z0-9]+(?:-[a-z0-9]+)*)\.sql$/;
const advisoryLockId = "40400420260810";
const lockTimeoutMs = 10_000;

const delay = (milliseconds) => new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));

const readMigrationDirectory = async (directory, required) => {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      if (!required) return [];
      throw new Error(`Required Common migration directory is missing: ${directory}.`, { cause: error });
    }
    throw error;
  }
};

export const loadMigrations = async (root = migrationsRoot) => {
  const migrations = [];
  const identifiers = new Set();
  for (const domain of ["common", "practice", "accounting"]) {
    const directory = join(root, domain);
    const entries = await readMigrationDirectory(directory, domain === "common");
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".sql")) continue;
      const match = entry.name.match(migrationPattern);
      if (!match) throw new Error(`Migration filename is invalid: ${domain}/${entry.name}.`);
      if (match[2] !== domain) throw new Error(`Migration domain does not match its directory: ${domain}/${entry.name}.`);
      if (identifiers.has(match[1])) throw new Error(`Migration identifier is duplicated: ${match[1]}.`);
      identifiers.add(match[1]);
      const absolutePath = join(directory, entry.name);
      const sql = await readFile(absolutePath, "utf8");
      migrations.push({
        id: entry.name.slice(0, -4),
        identifier: match[1],
        path: `database/migrations/${domain}/${entry.name}`,
        sql,
        checksum: createHash("sha256").update(sql).digest("hex")
      });
    }
  }
  migrations.sort((left, right) => left.identifier.localeCompare(right.identifier) || left.path.localeCompare(right.path));
  if (!migrations.some((migration) => migration.path.startsWith("database/migrations/common/"))) {
    throw new Error("Required Common migration set is empty.");
  }
  return migrations;
};

const obtainAdvisoryLock = async (client) => {
  const deadline = Date.now() + lockTimeoutMs;
  while (Date.now() < deadline) {
    const result = await client.query("SELECT pg_try_advisory_lock($1::bigint) AS locked", [advisoryLockId]);
    if (result.rows[0]?.locked === true) return;
    await delay(200);
  }
  throw new Error("Migration advisory lock was not available within 10 seconds.");
};

const readAppliedMigrations = async (client) => {
  const exists = await client.query("SELECT to_regclass('common.schema_migrations') AS ledger");
  if (!exists.rows[0]?.ledger) return { exists: false, records: new Map() };
  const result = await client.query(
    "SELECT migration_id, file_path, checksum_sha256 FROM common.schema_migrations ORDER BY migration_id"
  );
  return { exists: true, records: new Map(result.rows.map((row) => [row.migration_id, row])) };
};

const assertHistoryIsUnambiguous = (migrations, applied) => {
  const availableIds = new Set(migrations.map((migration) => migration.id));
  for (const migrationId of applied.keys()) {
    if (!availableIds.has(migrationId)) throw new Error(`Migration history references a missing file: ${migrationId}.`);
  }
  let encounteredPending = false;
  for (const migration of migrations) {
    if (!applied.has(migration.id)) encounteredPending = true;
    else if (encounteredPending) throw new Error(`Migration ordering is ambiguous before applied migration: ${migration.id}.`);
  }
};

const applyMigration = async (client, migration, ledgerExists) => {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL standard_conforming_strings = on");
    await client.query(migration.sql);
    if (!ledgerExists) {
      const result = await client.query("SELECT to_regclass('common.schema_migrations') AS ledger");
      if (!result.rows[0]?.ledger) throw new Error("Bootstrap migration did not create common.schema_migrations.");
    }
    await client.query(
      "INSERT INTO common.schema_migrations (migration_id, file_path, checksum_sha256) VALUES ($1, $2, $3)",
      [migration.id, migration.path, migration.checksum]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
};

const run = async () => {
  if (!databaseUrl) throw new Error("DATABASE_URL is required for explicit migration execution.");
  const migrations = await loadMigrations();
  const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000 });
  let connected = false;
  let locked = false;
  try {
    await client.connect();
    connected = true;
    await obtainAdvisoryLock(client);
    locked = true;
    const ledger = await readAppliedMigrations(client);
    const applied = ledger.records;
    assertHistoryIsUnambiguous(migrations, applied);

    let ledgerExists = ledger.exists;
    let appliedCount = 0;
    for (const migration of migrations) {
      const recorded = applied.get(migration.id);
      if (recorded) {
        if (recorded.file_path !== migration.path || recorded.checksum_sha256 !== migration.checksum) {
          throw new Error(`Migration checksum or path differs from the applied record: ${migration.id}.`);
        }
        continue;
      }
      await applyMigration(client, migration, ledgerExists);
      ledgerExists = true;
      appliedCount += 1;
    }
    process.stdout.write(`Migration verification complete: ${migrations.length} known, ${appliedCount} applied.\n`);
  } finally {
    if (connected && locked) {
      try {
        await client.query("SELECT pg_advisory_unlock($1::bigint)", [advisoryLockId]);
      } catch {
        // Connection cleanup below still releases a session-scoped lock.
      }
    }
    if (connected) await client.end();
  }
};

if (process.argv[1] && resolve(process.argv[1]) === modulePath) {
  try {
    await run();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown migration failure.";
    process.stderr.write(`Database migration failed: ${message}\n`);
    process.exitCode = 1;
  }
}
