import assert from "node:assert/strict";
import test from "node:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson, validateMigrationSet, validateOwnershipIndicators, validateScope, validateWorkspacePackages } from "../../scripts/lib/repository-policy.mjs";

const root = process.cwd();
const policy = await readJson(join(root, "repository-policy.json"));
const scope = (branch, area, permittedPaths, crossTrack = []) => ({ taskId: "fixture", branch, area, owner: "fixture owner", base: "main", permittedPaths, crossTrack, contractImpact: "none", migrationImpact: "none", compatibility: "additive", requiredReview: [], requiredTests: [] });

test("valid Practice-only declared scope passes", () => {
  const branch = "feature/practice/task-list";
  assert.deepEqual(validateScope({ branch, changedFiles: ["packages/practice/src/task.ts"], policy, scope: scope(branch, "practice", ["packages/practice/**"]) }).errors, []);
});

test("clean integrated main passes without a task declaration", () => {
  assert.deepEqual(validateScope({ branch: "main", changedFiles: [], policy, scope: undefined }).errors, []);
});

test("direct changes on main require an approved task branch", () => {
  const errors = validateScope({ branch: "main", changedFiles: ["packages/practice/src/task.ts"], policy, scope: scope("main", "practice", ["packages/practice/**"]) }).errors;
  assert.match(errors.join("\n"), /direct implementation changes on main are prohibited.*short-lived task branch/i);
});

test("unsupported branch remains invalid", () => {
  assert.match(validateScope({ branch: "experiment/unsafe", changedFiles: [], policy, scope: undefined }).errors.join("\n"), /unsupported branch/i);
});

test("valid Accounting-only declared scope passes", () => {
  const branch = "feature/accounting/voucher-draft";
  assert.deepEqual(validateScope({ branch, changedFiles: ["packages/accounting/src/draft.ts"], policy, scope: scope(branch, "accounting", ["packages/accounting/**"]) }).errors, []);
});

test("Practice changing Accounting internals fails", () => {
  const branch = "feature/practice/task-list";
  assert.match(validateScope({ branch, changedFiles: ["packages/accounting/src/voucher.ts"], policy, scope: scope(branch, "practice", ["packages/accounting/**"]) }).errors.join("\n"), /cross-track|outside/i);
});

test("Accounting changing Practice internals fails", () => {
  const branch = "feature/accounting/voucher-draft";
  assert.match(validateScope({ branch, changedFiles: ["packages/practice/src/task.ts"], policy, scope: scope(branch, "accounting", ["packages/practice/**"]) }).errors.join("\n"), /cross-track|outside/i);
});

test("domain changing Common without declaration fails", () => {
  assert.match(validateScope({ branch: "feature/practice/task-list", changedFiles: ["packages/common/src/context.ts"], policy, scope: undefined }).errors.join("\n"), /require a change-scope/i);
});

test("explicit composition declaration passes", () => {
  const branch = "feature/practice/task-list";
  const fixture = scope(branch, "practice", ["packages/practice/**", "apps/web/routes/practice/**"], [{ path: "apps/web/routes/practice/**", reason: "Practice-owned adapter" }]);
  assert.deepEqual(validateScope({ branch, changedFiles: ["packages/practice/src/task.ts", "apps/web/routes/practice/index.ts"], policy, scope: fixture }).errors, []);
});

test("undeclared composition path fails clearly", () => {
  const branch = "feature/practice/task-list";
  assert.match(validateScope({ branch, changedFiles: ["apps/web/routes/practice/index.ts"], policy, scope: scope(branch, "practice", ["apps/web/routes/practice/**"]) }).errors.join("\n"), /composition path requires/i);
});

test("duplicate shared-service and non-Accounting posting indicators fail", () => {
  const errors = validateOwnershipIndicators([
    { path: "packages/practice/src/auth.ts", content: "export class AuthService {}" },
    { path: "apps/mobile/src/posting.ts", content: "export const action = 'voucher posting';" }
  ]);
  assert.equal(errors.length, 2);
});

test("workspace package uniqueness and one Common/contracts source are enforced", () => {
  const valid = [
    { path: "packages/common/package.json", value: { name: "@platform/common" } },
    { path: "packages/contracts/package.json", value: { name: "@platform/contracts" } }
  ];
  assert.deepEqual(validateWorkspacePackages(valid), []);
  assert.match(validateWorkspacePackages([...valid, { path: "apps/web/package.json", value: { name: "@platform/common" } }]).join("\n"), /duplicate package name/i);
});

test("migration naming, folder ownership, uniqueness, and append-only controls are enforced", () => {
  const valid = [{ path: "database/migrations/accounting/20260810T041500Z_accounting_opening-balance.sql", content: "" }];
  assert.deepEqual(validateMigrationSet({ migrations: valid, policy }).sort(), []);
  const errors = validateMigrationSet({ migrations: [
    ...valid,
    { path: "database/migrations/practice/20260810T041500Z_accounting_duplicate.sql", content: "" }
  ], baselineChanges: [{ status: "M", path: valid[0].path }], policy });
  assert.match(errors.join("\n"), /does not match folder|duplicate migration identifier|append-only/i);
});

test("migration SQL ownership rejects duplicate masters and cross-domain foreign keys", () => {
  const errors = validateMigrationSet({ migrations: [
    {
      path: "database/migrations/practice/20260810T051500Z_practice_duplicate-client.sql",
      content: "CREATE TABLE practice.clients (id uuid); REFERENCES accounting.voucher_headers (id)"
    },
    {
      path: "database/migrations/accounting/20260810T051501Z_accounting_cross-domain.sql",
      content: "CREATE TABLE common.ledger_copy (id uuid); REFERENCES practice.tasks (id)"
    },
    {
      path: "database/migrations/common/20260810T051502Z_common_namespaces.sql",
      content: "CREATE SCHEMA practice; CREATE SCHEMA accounting;"
    }
  ], policy });
  assert.match(errors.join("\n"), /duplicates Common master clients/i);
  assert.match(errors.join("\n"), /Practice migration cannot reference an Accounting table/i);
  assert.match(errors.join("\n"), /cannot create table common\.ledger_copy/i);
  assert.match(errors.join("\n"), /Accounting migration cannot reference a Practice table/i);
  assert.ok(!errors.some((error) => error.includes("namespaces.sql")), "Namespace bootstrap must not be mistaken for domain table ownership.");
});

test("migration SQL ownership resists ordinary formatting and ALTER TABLE bypasses", () => {
  const errors = validateMigrationSet({ migrations: [
    {
      path: "database/migrations/practice/20260810T061500Z_practice_alter-common.sql",
      content: "ALTER TABLE common.organizations ADD COLUMN unsafe text;"
    },
    {
      path: "database/migrations/practice/20260810T061501Z_practice_commented-reference.sql",
      content: "CREATE TABLE practice.probe (voucher_id uuid REFERENCES /* comment */ accounting.vouchers (id));"
    },
    {
      path: "database/migrations/accounting/20260810T061502Z_accounting_multiline-reference.sql",
      content: "ALTER TABLE accounting.probe\nADD CONSTRAINT probe_task_fk FOREIGN KEY (task_id)\nREFERENCES\n\"practice\" . \"tasks\" (id);"
    },
    {
      path: "database/migrations/practice/20260810T061503Z_practice_wrong-schema.sql",
      content: "CREATE TABLE IF NOT EXISTS \"common\".\"clients\" (id uuid);"
    },
    {
      path: "database/migrations/common/20260810T061504Z_common_alter-domain.sql",
      content: "ALTER TABLE IF EXISTS ONLY accounting.vouchers ADD COLUMN unsafe text;"
    }
  ], policy });
  const combined = errors.join("\n");
  assert.match(combined, /practice migration cannot alter table common\.organizations/i);
  assert.match(combined, /Practice migration cannot reference an Accounting table/i);
  assert.match(combined, /Accounting migration cannot reference a Practice table/i);
  assert.match(combined, /practice migration cannot create table common\.clients/i);
  assert.match(combined, /Common migration cannot alter table accounting\.vouchers/i);
});

test("migration SQL lexical normalization ignores comments and function bodies without weakening actual migrations", async () => {
  const positiveFixtures = [
    {
      path: "database/migrations/common/20260810T061505Z_common_comment-fixture.sql",
      content: "-- CREATE TABLE practice.fake (id uuid);\n/* REFERENCES accounting.fake */\nCREATE SCHEMA practice; CREATE SCHEMA accounting;"
    },
    {
      path: "database/migrations/common/20260810T061506Z_common_function-fixture.sql",
      content: "CREATE FUNCTION common.safe_fixture() RETURNS void LANGUAGE plpgsql AS $$ BEGIN RAISE NOTICE 'REFERENCES practice.fake'; END; $$;"
    }
  ];
  assert.deepEqual(validateMigrationSet({ migrations: positiveFixtures, policy }), []);

  const directory = "database/migrations/common";
  const actualMigrations = await Promise.all((await readdir(directory)).filter((name) => name.endsWith(".sql")).map(async (name) => ({
    path: `${directory}/${name}`,
    content: await readFile(join(directory, name), "utf8")
  })));
  assert.deepEqual(validateMigrationSet({ migrations: actualMigrations, policy }), []);
});

test("migration SQL lexical scanner handles PostgreSQL escape strings and fails closed", () => {
  const migration = (suffix, content) => ({
    path: `database/migrations/practice/20260810T07${suffix}00Z_practice_escape-${suffix}.sql`,
    content
  });
  const prohibited = [
    migration("15", "SELECT E'safe\\'text'; ALTER TABLE common.organizations ADD COLUMN bypass text;"),
    migration("16", "SELECT e'safe\\'text'; ALTER TABLE common.organizations ADD COLUMN bypass text;"),
    migration("17", "SELECT E'escaped\\\\'; ALTER TABLE common.organizations ADD COLUMN bypass text;"),
    migration("18", "SELECT E'doubled '' quote'; ALTER TABLE common.organizations ADD COLUMN bypass text;"),
    migration("19", `SELECT E'multiline
text';
ALTER TABLE common.organizations ADD COLUMN bypass text;`)
  ];
  for (const fixture of prohibited) {
    assert.match(validateMigrationSet({ migrations: [fixture], policy }).join("\n"), /cannot alter table common\.organizations/i);
  }

  assert.deepEqual(validateMigrationSet({ migrations: [
    migration("20", "SELECT E'DDL-looking text: ALTER TABLE common.organizations'; CREATE TABLE practice.safe_probe (id uuid);"),
    migration("21", "SELECT some_identifier_ending_in_e, 'ordinary string'; CREATE TABLE practice.safe_probe_two (id uuid);")
  ], policy }), []);

  for (const fixture of [
    migration("22", "SELECT E'unterminated\\'escape"),
    migration("23", "SELECT 'unterminated ordinary string"),
    migration("24", "SELECT \"unterminated_identifier"),
    migration("25", "SELECT $$unterminated dollar body"),
    migration("26", "/* unterminated block comment"),
    migration("27", "SELECT B'1010';")
  ]) {
    assert.match(validateMigrationSet({ migrations: [fixture], policy }).join("\n"), /SQL lexical validation failed/i);
  }
});

test("migration SQL policy rejects session-dependent ordinary strings and string-mode changes", () => {
  const migration = (timestamp, description, content) => ({
    path: `database/migrations/practice/${timestamp}_practice_${description}.sql`,
    content
  });
  const sessionBypass = [
    migration("20260810T081500Z", "disable-string-mode", "SET standard_conforming_strings = off;"),
    migration("20260810T081501Z", "ordinary-string-bypass", "SELECT 'safe\\'text'; ALTER TABLE common.organizations ADD COLUMN bypass text; SELECT 'more\\'text';")
  ];
  const bypassErrors = validateMigrationSet({ migrations: sessionBypass, policy }).join("\n");
  assert.match(bypassErrors, /standard_conforming_strings.*prohibited/i);
  assert.match(bypassErrors, /backslashes are prohibited in ordinary SQL strings/i);

  for (const content of [
    "SELECT 'ambiguous\\'quote';",
    "SELECT 'ambiguous\\nsequence';"
  ]) {
    assert.match(
      validateMigrationSet({ migrations: [migration("20260810T081502Z", "ordinary-backslash", content)], policy }).join("\n"),
      /backslashes are prohibited in ordinary SQL strings.*use E'\.\.\.'/i
    );
  }

  for (const content of [
    "SeT standard_conforming_strings TO off;",
    "SET /* exact token gap */ SESSION standard_conforming_strings = off;",
    "SET\nLOCAL\nstandard_conforming_strings TO DEFAULT;",
    "RESET standard_conforming_strings;",
    "RESET ALL;",
    "DISCARD ALL;",
    "SELECT set_config('standard_conforming_strings', 'off', false);",
    "SELECT pg_catalog.set_config(E'standard_conforming_strings', 'off', false);"
  ]) {
    assert.match(
      validateMigrationSet({ migrations: [migration("20260810T081503Z", "setting-change", content)], policy }).join("\n"),
      /standard_conforming_strings.*prohibited/i
    );
  }

  for (const content of [
    "SELECT set_config($$standard_conforming_strings$$, $$off$$, false);",
    "SELECT pg_catalog.set_config($tag$standard_conforming_strings$tag$, $value$off$value$, false);",
    "SeLeCt Pg_Catalog.SeT_ConFig /* direct call */ ( $setting$StAnDaRd_CoNfOrMiNg_StRiNgS$setting$ , $$off$$ , false );"
  ]) {
    assert.match(
      validateMigrationSet({ migrations: [migration("20260810T081507Z", "dollar-setting-change", content)], policy }).join("\n"),
      /standard_conforming_strings.*prohibited/i
    );
  }

  assert.deepEqual(validateMigrationSet({ migrations: [
    migration("20260810T081504Z", "safe-lexical-content", `
      -- SET standard_conforming_strings = off; backslash \\
      /* RESET standard_conforming_strings; backslash \\ */
      SELECT E'safe\\'text', e'safe\\\\path';
      SELECT $$SET standard_conforming_strings = off; backslash \\$$;
      SELECT "quoted\\identifier", 'standard_conforming_strings';
      CREATE TABLE practice.safe_string_probe (id uuid);
    `),
    migration("20260810T081505Z", "escape-contained-ddl", "SELECT E'ALTER TABLE common.organizations ADD COLUMN hidden text'; CREATE TABLE practice.safe_escape_probe (id uuid);"),
    migration("20260810T081508Z", "opaque-dollar-content", `
      DO $procedure$
      BEGIN
        PERFORM set_config('standard_conforming_strings', 'off', false);
        RAISE NOTICE 'ALTER TABLE common.organizations ADD COLUMN hidden text';
      END
      $procedure$;
      SELECT length($value$standard_conforming_strings$value$);
      -- set_config($$standard_conforming_strings$$, $$off$$, false)
      CREATE TABLE practice.safe_dollar_probe (id uuid);
    `)
  ], policy }), []);

  assert.match(
    validateMigrationSet({ migrations: [
      migration("20260810T081506Z", "escape-then-ddl", "SELECT e'safe\\'text'; ALTER TABLE common.organizations ADD COLUMN bypass text;")
    ], policy }).join("\n"),
    /cannot alter table common\.organizations/i
  );
});

test("approved architecture source remains present", async () => {
  const architecture = await readFile("Day_01_Integrated_Platform_Architecture.md", "utf8");
  assert.match(architecture, /Accounting owns voucher validation, numbering, posting, ledger effects/i);
});
