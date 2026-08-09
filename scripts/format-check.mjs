import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

async function files(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  return (await Promise.all(entries.map((entry) => entry.isDirectory() && ![".git", ".turbo", "node_modules"].includes(entry.name)
    ? files(join(directory, entry.name)) : entry.isFile() ? [join(directory, entry.name)] : []))).flat();
}
const invalid = [];
for (const file of await files(".")) {
  if (file === "Day_01_Integrated_Platform_Architecture.md") continue;
  if (!/\.(?:md|json|mjs|ts|ya?ml)$/.test(file)) continue;
  const content = await readFile(file, "utf8");
  if (/\t|[ \t]+$/m.test(content) || !content.endsWith("\n")) invalid.push(file);
}
if (invalid.length) throw new Error(`Formatting check failed: ${invalid.join(", ")}`);
