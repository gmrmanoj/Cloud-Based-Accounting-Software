import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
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

test("approved architecture source remains present", async () => {
  const architecture = await readFile("Day_01_Integrated_Platform_Architecture.md", "utf8");
  assert.match(architecture, /Accounting owns voucher validation, numbering, posting, ledger effects/i);
});
