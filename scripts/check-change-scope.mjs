import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { branchArea, readJson, validateScope } from "./lib/repository-policy.mjs";

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const root = option("--root") ?? process.cwd();
const base = option("--base") ?? "main";
const filesArgument = option("--files");
const git = (...command) => execFileSync("git", command, { cwd: root, encoding: "utf8" }).trim();
const policy = await readJson(join(root, "repository-policy.json"));
const branch = option("--branch") ?? git("branch", "--show-current");
const workingChanges = [...new Set([
  ...git("diff", "--name-only").split("\n"),
  ...git("diff", "--cached", "--name-only").split("\n"),
  ...git("ls-files", "--others", "--exclude-standard").split("\n")
].filter(Boolean))].sort();
const changed = branch === "main" ? [...new Set([
  ...workingChanges,
  ...(filesArgument ? filesArgument.split(",").filter(Boolean) : [])
])].sort() : filesArgument ? filesArgument.split(",").filter(Boolean) : [...new Set([
  ...git("diff", "--name-only", `${base}...HEAD`).split("\n"),
  ...workingChanges
].filter(Boolean))].sort();
const requested = option("--scope");
let scopePath = requested ? join(root, requested) : undefined;
if (!scopePath && branchArea(branch, policy)) {
  const directory = join(root, "changes/scopes");
  if (existsSync(directory)) for (const file of await readdir(directory)) {
    const candidate = join(directory, file);
    if (file.endsWith(".json") && (await readJson(candidate)).branch === branch) { scopePath = candidate; break; }
  }
}
const result = validateScope({ branch, changedFiles: changed, policy, scope: scopePath ? await readJson(scopePath) : undefined });
if (result.errors.length) throw new Error(`Change-scope validation failed:\n- ${result.errors.join("\n- ")}`);
console.log(`Change-scope validation passed for ${branch}; ${changed.length} changed file(s), area ${result.area}.`);
