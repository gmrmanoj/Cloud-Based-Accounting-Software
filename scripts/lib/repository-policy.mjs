import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";

export async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export function normalize(path) {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function matches(pattern, file) {
  const normalized = normalize(file);
  if (pattern.endsWith("/**")) return normalized.startsWith(pattern.slice(0, -2));
  if (pattern.startsWith("*.")) return normalized.endsWith(pattern.slice(1));
  return normalized === pattern;
}

export function branchArea(branch, policy) {
  return Object.entries(policy.branchPatterns).find(([, pattern]) => new RegExp(pattern).test(branch))?.[0];
}

export function validateScope({ branch, changedFiles, policy, scope }) {
  const errors = [];
  if (branch === "main") {
    if (changedFiles.length) errors.push("Direct implementation changes on main are prohibited; create an approved short-lived task branch before changing files.");
    return { errors, area: "integration" };
  }
  const area = branchArea(branch, policy);
  if (!area) return { errors: [`Unsupported branch name: ${branch}`], area: undefined };
  if (changedFiles.length === 0) return { errors, area };
  if (!scope) return { errors: [`Changed files require a change-scope declaration for ${branch}.`], area };
  if (scope.branch !== branch) errors.push(`Scope branch ${scope.branch} does not match current branch ${branch}.`);
  if (scope.area !== area) errors.push(`Scope area ${scope.area} does not match branch area ${area}.`);
  if (!policy.compatibility.includes(scope.compatibility)) errors.push(`Unsupported compatibility classification: ${scope.compatibility}.`);
  for (const file of changedFiles.map(normalize)) {
    const owned = (policy.ownedPaths[area] ?? []).some((path) => matches(path, file));
    const declared = (scope.permittedPaths ?? []).some((path) => matches(path, file));
    const composition = policy.compositionPaths.some((path) => matches(path, file));
    const crossTrack = (scope.crossTrack ?? []).find((entry) => matches(entry.path, file) && entry.reason?.trim());
    if (!owned && !declared) errors.push(`${file}: outside ${area} ownership and not declared.`);
    if (composition && !crossTrack) errors.push(`${file}: composition path requires declared crossTrack reason.`);
    if (!owned && declared && !crossTrack) errors.push(`${file}: cross-track path requires declared crossTrack reason.`);
  }
  return { errors, area };
}

export function validateMigrationSet({ migrations, baselineChanges = [], policy }) {
  const errors = [];
  const seen = new Set();
  const pattern = new RegExp(policy.migration.filenamePattern);
  const ordered = [...migrations].sort((a, b) => a.path.localeCompare(b.path));
  for (const migration of ordered) {
    const path = normalize(migration.path);
    const match = path.match(/^database\/migrations\/(common|practice|accounting)\/([^/]+)$/);
    if (!match) { errors.push(`${path}: migration is outside an owned migration folder.`); continue; }
    const [, folder, filename] = match;
    const name = filename.match(pattern);
    if (!name) errors.push(`${path}: filename must use UTC_domain_description.sql.`);
    else if (name[1] !== folder) errors.push(`${path}: filename domain ${name[1]} does not match folder ${folder}.`);
    const identifier = filename.split("_")[0];
    if (seen.has(identifier)) errors.push(`${path}: duplicate migration identifier ${identifier}.`);
    seen.add(identifier);
  }
  for (const change of baselineChanges) if (/^database\/migrations\//.test(normalize(change.path)) && ["M", "D", "R"].includes(change.status)) errors.push(`${change.path}: integrated migrations are append-only; add a forward migration instead.`);
  return errors;
}

export function validateOwnershipIndicators(files) {
  const errors = [];
  for (const { path, content } of files) {
    const normalized = normalize(path);
    const accounting = normalized.startsWith("packages/accounting/");
    const domainTrack = /^(packages\/(practice|accounting)|apps\/mobile)\//.test(normalized);
    if (domainTrack && !accounting && /\b(?:class|interface|type)\s+(?:Auth|Authentication|Organization|Client|Document|Audit)(?:Service|Repository|Store)?\b/.test(content)) errors.push(`${normalized}: duplicate Common shared-service indicator.`);
    if (!accounting && /\b(?:postVoucher|postLedger|voucher posting|ledger effects)\b/i.test(content)) errors.push(`${normalized}: only Accounting may claim voucher posting or ledger effects.`);
  }
  return errors;
}

export async function walk(root, predicate = () => true) {
  const entries = await readdir(root, { withFileTypes: true });
  const result = [];
  for (const entry of entries) {
    if ([".git", "node_modules", ".pnpm-store", ".turbo"].includes(entry.name)) continue;
    const path = join(root, entry.name);
    if (entry.isDirectory()) result.push(...await walk(path, predicate));
    else if (predicate(path)) result.push(path);
  }
  return result;
}

export async function workspacePackages(root) {
  const files = (await walk(root, (path) => /(?:apps|packages)\/[^/]+\/package\.json$/.test(normalize(relative(root, path)))));
  return Promise.all(files.map(async (path) => ({ path: normalize(relative(root, path)), value: await readJson(path) })));
}

export function validateWorkspacePackages(packages) {
  const errors = [];
  const names = new Map();
  for (const item of packages) {
    if (!item.value.name) errors.push(`${item.path}: package name is required.`);
    else if (names.has(item.value.name)) errors.push(`${item.path}: duplicate package name ${item.value.name} also in ${names.get(item.value.name)}.`);
    else names.set(item.value.name, item.path);
    for (const section of ["dependencies", "devDependencies", "peerDependencies"]) for (const [name, version] of Object.entries(item.value[section] ?? {})) {
      if (["@platform/common", "@platform/contracts"].includes(name) && version !== "workspace:*") errors.push(`${item.path}: ${name} must use workspace:*.`);
    }
  }
  for (const required of ["@platform/common", "@platform/contracts"]) if (!names.has(required)) errors.push(`Missing single shared package ${required}.`);
  return errors;
}
