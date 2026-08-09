import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { resolve, relative } from "node:path";

const args = process.argv.slice(2);
const command = args[0];
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const root = process.cwd();
const git = (...commandArgs) => execFileSync("git", commandArgs, { cwd: root, encoding: "utf8" }).trim();
const fail = (message) => { throw new Error(`Worktree safety check failed: ${message}`); };
const status = (path = root) => execFileSync("git", ["status", "--porcelain"], { cwd: path, encoding: "utf8" }).trim();
const canonicalPath = (path) => existsSync(path) ? realpathSync(path) : resolve(path);
const worktrees = () => {
  const records = [];
  let current;
  for (const line of git("worktree", "list", "--porcelain").split("\n")) {
    if (!line) continue;
    const [key, ...value] = line.split(" ");
    if (key === "worktree") { current = { worktree: value.join(" ") }; records.push(current); }
    else if (current) current[key] = value.join(" ");
  }
  return records;
};
const ensureBase = (base) => {
  if (status()) fail("control checkout is dirty.");
  try { git("rev-parse", "--verify", `${base}^{commit}`); } catch { fail(`base reference does not exist: ${base}.`); }
};
const ensureBranchFree = (branch) => {
  if (worktrees().some((item) => item.branch === `refs/heads/${branch}`)) fail(`branch is already checked out: ${branch}.`);
  try {
    execFileSync("git", ["show-ref", "--verify", `refs/heads/${branch}`], { cwd: root, stdio: "ignore" });
  } catch {
    return;
  }
  fail(`branch name already exists: ${branch}.`);
};

if (command === "preflight") {
  const base = option("--base") ?? "main";
  ensureBase(base);
  console.log(`Preflight passed: clean control checkout at ${git("rev-parse", "--short", base)}.`);
} else if (command === "create") {
  const branch = option("--branch");
  const path = option("--path");
  const base = option("--base") ?? "main";
  if (!branch || !path) fail("create requires --branch and --path.");
  ensureBase(base); ensureBranchFree(branch);
  const target = resolve(path);
  if (target === root || !relative(root, target).startsWith("..")) fail("worktree path must be outside the repository root.");
  if (existsSync(target)) fail(`target path already exists: ${target}.`);
  execFileSync("git", ["worktree", "add", "-b", branch, target, base], { cwd: root, stdio: "inherit" });
  console.log(`Created ${branch} at ${target}. No secrets or environment files were copied.`);
} else if (command === "setup") {
  const path = resolve(option("--path") ?? "");
  if (!path || !worktrees().some((item) => canonicalPath(item.worktree) === canonicalPath(path))) fail("setup path is not a registered worktree.");
  execFileSync("pnpm", ["install", "--ignore-scripts"], { cwd: path, stdio: "inherit" });
} else if (command === "verify") {
  const path = resolve(option("--path") ?? "");
  const base = option("--base") ?? "main";
  if (!path || !worktrees().some((item) => canonicalPath(item.worktree) === canonicalPath(path))) fail("verify path is not a registered worktree.");
  if (status(path)) fail("worktree is dirty.");
  execFileSync("git", ["merge-base", "--is-ancestor", base, "HEAD"], { cwd: path, stdio: "inherit" });
  execFileSync("pnpm", ["verify"], { cwd: path, stdio: "inherit" });
} else if (command === "remove") {
  const path = resolve(option("--path") ?? "");
  const item = worktrees().find((candidate) => canonicalPath(candidate.worktree) === canonicalPath(path));
  if (!item || path === root) fail("remove path is not a removable worktree.");
  if (status(path)) fail("refusing to remove dirty worktree.");
  if (item.branch) {
    const branch = item.branch.replace("refs/heads/", "");
    if (Number(git("rev-list", "--count", `main..${branch}`)) !== 0) fail("refusing to remove worktree with unmerged commits.");
  }
  execFileSync("git", ["worktree", "remove", path], { cwd: root, stdio: "inherit" });
  if (item.branch) execFileSync("git", ["branch", "-d", item.branch.replace("refs/heads/", "")], { cwd: root, stdio: "inherit" });
} else {
  throw new Error("Usage: worktree.mjs <preflight|create|setup|verify|remove> [--base main] [--branch name] [--path directory]");
}
