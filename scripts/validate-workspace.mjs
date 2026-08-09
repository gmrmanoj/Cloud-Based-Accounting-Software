import { join } from "node:path";
import { readJson, validateWorkspacePackages, workspacePackages } from "./lib/repository-policy.mjs";

const root = process.cwd();
const packages = await workspacePackages(root);
const errors = validateWorkspacePackages(packages);
if (errors.length) throw new Error(`Workspace-policy validation failed:\n- ${errors.join("\n- ")}`);
const policy = await readJson(join(root, "repository-policy.json"));
if (!policy.ownedPaths.common.includes("packages/contracts/**")) throw new Error("Common ownership must include the shared contracts source.");
console.log(`Workspace-policy validation passed; ${packages.length} unique workspace package(s).`);
