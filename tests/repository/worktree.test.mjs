import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const script = resolve("scripts/worktree.mjs");
const run = (cwd, ...args) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" });
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

test("worktree helper refuses branch reuse and dirty cleanup in an isolated repository", async () => {
  const parent = await mkdtemp(join(tmpdir(), "platform-worktree-test-"));
  const control = join(parent, "control");
  const worktree = join(parent, "practice");
  try {
    execFileSync("git", ["init", "-b", "main", control]);
    git(control, "config", "user.name", "Test User"); git(control, "config", "user.email", "test@example.invalid");
    await writeFile(join(control, "README.md"), "baseline\n");
    git(control, "add", "README.md"); git(control, "commit", "-m", "baseline");
    assert.equal(run(control, "preflight", "--base", "main").status, 0);
    assert.equal(run(control, "create", "--base", "main", "--branch", "feature/practice/fixture", "--path", worktree).status, 0);
    const duplicate = run(control, "create", "--base", "main", "--branch", "feature/practice/fixture", "--path", join(parent, "duplicate"));
    assert.notEqual(duplicate.status, 0); assert.match(duplicate.stderr, /already checked out|already exists/i);
    await writeFile(join(worktree, "dirty.txt"), "uncommitted\n");
    const dirty = run(control, "remove", "--path", worktree);
    assert.notEqual(dirty.status, 0); assert.match(dirty.stderr, /dirty worktree/i);
    await unlink(join(worktree, "dirty.txt"));
    assert.equal(run(control, "remove", "--path", worktree).status, 0);
  } finally { await rm(parent, { recursive: true, force: true }); }
});
