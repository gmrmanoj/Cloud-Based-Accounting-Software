import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import { validateOwnershipIndicators, walk } from "./lib/repository-policy.mjs";

for (const script of ["check-change-scope.mjs", "validate-workspace.mjs", "validate-migrations.mjs"]) execFileSync(process.execPath, [`scripts/${script}`], { stdio: "inherit" });
const source = await walk(process.cwd(), (path) => path.endsWith(".ts"));
const indicatorErrors = validateOwnershipIndicators(await Promise.all(source.map(async (path) => ({ path: relative(process.cwd(), path), content: await readFile(path, "utf8") }))));
if (indicatorErrors.length) throw new Error(`Repository ownership validation failed:\n- ${indicatorErrors.join("\n- ")}`);
console.log("Repository-policy validation passed.");
