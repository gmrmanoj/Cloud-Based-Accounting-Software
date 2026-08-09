import assert from "node:assert/strict";
import test from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

async function source(root) {
  const entries = await readdir(root, { withFileTypes: true });
  return (await Promise.all(entries.map(async (entry) => entry.isDirectory() ? source(join(root, entry.name)) : entry.name.endsWith(".ts") ? [join(root, entry.name)] : []))).flat();
}
async function contents(root) { return Promise.all((await source(root)).map(async (file) => [file, await readFile(file, "utf8")])); }

test("Common never imports a bounded domain", async () => {
  for (const [file, text] of await contents("packages/common/src")) assert.doesNotMatch(text, /(?:from\s+["'][^"']*(?:practice|accounting)|import\(["'][^"']*(?:practice|accounting))/i, file);
});

test("bounded domains do not import one another", async () => {
  for (const [file, text] of await contents("packages/practice/src")) assert.doesNotMatch(text, /from\s+["'][^"']*accounting/i, file);
  for (const [file, text] of await contents("packages/accounting/src")) assert.doesNotMatch(text, /from\s+["'][^"']*practice/i, file);
});

test("contracts remain transport-only", async () => {
  for (const [file, text] of await contents("packages/contracts/src")) assert.doesNotMatch(text, /(?:from\s+["'][^"']*(?:practice|accounting)|class\s+|function\s+)/i, file);
});

test("web and mobile source declare no database access", async () => {
  for (const root of ["apps/web/src", "apps/mobile/src"]) for (const [file, text] of await contents(root)) assert.doesNotMatch(text, /\b(?:postgres|postgresql|prisma|drizzle)\b/i, file);
});

test("only Accounting declares posting and ledger-effect ownership", async () => {
  for (const root of ["packages/common/src", "packages/practice/src", "apps/web/src", "apps/mobile/src"]) for (const [file, text] of await contents(root)) assert.doesNotMatch(text, /\b(?:voucher posting|ledger effects)\b/i, file);
  const accounting = (await contents("packages/accounting/src")).map(([, text]) => text).join("\n");
  assert.match(accounting, /voucher posting and ledger effects/i);
});

