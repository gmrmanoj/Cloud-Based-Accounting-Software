import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const projectRoot = process.cwd();
const node = process.execPath;
const checkScript = join(projectRoot, "scripts/check-change-scope.mjs");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const validate = (cwd) => spawnSync(node, [checkScript, "--base", "main"], { cwd, encoding: "utf8" });

test("CLI accepts clean main and rejects unstaged, staged, and untracked changes in an isolated repository", async () => {
  const root = await mkdtemp(join(tmpdir(), "platform-main-scope-test-"));
  try {
    await mkdir(join(root, "scripts/lib"), { recursive: true });
    await copyFile(join(projectRoot, "repository-policy.json"), join(root, "repository-policy.json"));
    await copyFile(join(projectRoot, "scripts/lib/repository-policy.mjs"), join(root, "scripts/lib/repository-policy.mjs"));
    await writeFile(join(root, "tracked.txt"), "baseline\n");
    execFileSync("git", ["init", "-b", "main", root]);
    git(root, "config", "user.name", "Test User"); git(root, "config", "user.email", "test@example.invalid");
    git(root, "add", "."); git(root, "commit", "-m", "baseline");
    assert.equal(validate(root).status, 0);
    await writeFile(join(root, "tracked.txt"), "unstaged\n");
    let result = validate(root);
    assert.notEqual(result.status, 0); assert.match(result.stderr, /direct implementation changes on main.*short-lived task branch/i);
    git(root, "restore", "tracked.txt");
    await writeFile(join(root, "tracked.txt"), "staged\n"); git(root, "add", "tracked.txt");
    result = validate(root);
    assert.notEqual(result.status, 0); assert.match(result.stderr, /direct implementation changes on main.*short-lived task branch/i);
    git(root, "restore", "--staged", "tracked.txt"); git(root, "restore", "tracked.txt");
    await writeFile(join(root, "untracked.txt"), "untracked\n");
    result = validate(root);
    assert.notEqual(result.status, 0); assert.match(result.stderr, /direct implementation changes on main.*short-lived task branch/i);
  } finally { await rm(root, { recursive: true, force: true }); }
});
