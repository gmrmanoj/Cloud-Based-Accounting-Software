import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

async function scan(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  return (await Promise.all(entries.map((entry) => entry.isDirectory() ? scan(join(directory, entry.name)) : [join(directory, entry.name)]))).flat();
}
const failures = [];
for (const root of ["apps/web/src", "apps/mobile/src"]) for (const file of await scan(root)) {
  const content = await readFile(file, "utf8");
  if (/\b(?:postgres|postgresql|pg|prisma|drizzle)\b/i.test(content)) failures.push(`${file}: client database access marker`);
}
if (failures.length) throw new Error(failures.join("\n"));

