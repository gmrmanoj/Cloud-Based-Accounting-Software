import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { readJson, validateMigrationSet, walk } from "./lib/repository-policy.mjs";

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const root = option("--root") ?? process.cwd();
const base = option("--base") ?? "main";
const policy = await readJson(join(root, "repository-policy.json"));
const paths = await walk(join(root, "database/migrations"), (path) => path.endsWith(".sql"));
const migrations = await Promise.all(paths.map(async (path) => ({ path: relative(root, path), content: await readFile(path, "utf8") })));
let baselineChanges = [];
try {
  const changes = [
    ["diff", "--name-status", `${base}...HEAD`, "--", "database/migrations"],
    ["diff", "--name-status", "--", "database/migrations"],
    ["diff", "--cached", "--name-status", "--", "database/migrations"]
  ];
  baselineChanges = changes.flatMap((command) => execFileSync("git", command, { cwd: root, encoding: "utf8" }).trim().split("\n").filter(Boolean).map((line) => {
    const [status, path] = line.split("\t"); return { status: status[0], path };
  }));
} catch { /* Fixture roots may not be Git repositories. */ }
const errors = validateMigrationSet({ migrations, baselineChanges, policy });
if (errors.length) throw new Error(`Migration-policy validation failed:\n- ${errors.join("\n- ")}`);
console.log(`Migration-policy validation passed; ${migrations.length} migration file(s).`);
