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

const standardConformingStringsLiteralToken = "\u0000string:standard_conforming_strings";

function tokenizeSql(sql) {
  const tokens = [];
  let index = 0;
  const fail = (message) => {
    throw new Error(`${message} at character ${index + 1}`);
  };
  const atTokenBoundary = () => index === 0 || !/[A-Za-z0-9_$]/.test(sql[index - 1]);
  while (index < sql.length) {
    const character = sql[index];
    const next = sql[index + 1];
    if (/\s/.test(character)) { index += 1; continue; }
    if (character === "-" && next === "-") {
      index = sql.indexOf("\n", index + 2);
      if (index === -1) break;
      continue;
    }
    if (character === "/" && next === "*") {
      let depth = 1;
      index += 2;
      while (index < sql.length && depth > 0) {
        if (sql[index] === "/" && sql[index + 1] === "*") { depth += 1; index += 2; }
        else if (sql[index] === "*" && sql[index + 1] === "/") { depth -= 1; index += 2; }
        else index += 1;
      }
      if (depth > 0) fail("Unterminated block comment");
      continue;
    }
    if ((character === "E" || character === "e") && next === "'" && atTokenBoundary()) {
      index += 2;
      let terminated = false;
      let value = "";
      while (index < sql.length) {
        if (sql[index] === "\\") {
          if (index + 1 >= sql.length) fail("Unterminated PostgreSQL escape string");
          value += sql[index + 1];
          index += 2;
        } else if (sql[index] === "'" && sql[index + 1] === "'") { value += "'"; index += 2; }
        else if (sql[index] === "'") { index += 1; terminated = true; break; }
        else { value += sql[index]; index += 1; }
      }
      if (!terminated) fail("Unterminated PostgreSQL escape string");
      if (value.toLowerCase() === "standard_conforming_strings") tokens.push(standardConformingStringsLiteralToken);
      continue;
    }
    if (
      atTokenBoundary()
      && (
        (["B", "b", "N", "n", "X", "x"].includes(character) && next === "'")
        || ((character === "U" || character === "u") && next === "&" && sql[index + 2] === "'")
      )
    ) fail("Unsupported PostgreSQL prefixed string literal");
    if (character === "'") {
      index += 1;
      let terminated = false;
      let value = "";
      while (index < sql.length) {
        if (sql[index] === "\\") {
          fail("Backslashes are prohibited in ordinary SQL strings because their meaning depends on standard_conforming_strings; use E'...' for explicit escape semantics");
        }
        if (sql[index] === "'" && sql[index + 1] === "'") { value += "'"; index += 2; }
        else if (sql[index] === "'") { index += 1; terminated = true; break; }
        else { value += sql[index]; index += 1; }
      }
      if (!terminated) fail("Unterminated single-quoted string");
      if (value.toLowerCase() === "standard_conforming_strings") tokens.push(standardConformingStringsLiteralToken);
      continue;
    }
    if (character === "$") {
      const delimiter = sql.slice(index).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/)?.[0];
      if (delimiter) {
        const contentStart = index + delimiter.length;
        const closing = sql.indexOf(delimiter, contentStart);
        if (closing === -1) fail(`Unterminated dollar-quoted body ${delimiter}`);
        const value = sql.slice(contentStart, closing);
        index = closing + delimiter.length;
        if (value.toLowerCase() === "standard_conforming_strings") tokens.push(standardConformingStringsLiteralToken);
        continue;
      }
    }
    if (character === '"') {
      let identifier = "";
      index += 1;
      let terminated = false;
      while (index < sql.length) {
        if (sql[index] === '"' && sql[index + 1] === '"') { identifier += '"'; index += 2; }
        else if (sql[index] === '"') { index += 1; terminated = true; break; }
        else { identifier += sql[index]; index += 1; }
      }
      if (!terminated) fail("Unterminated quoted identifier");
      tokens.push(identifier.toLowerCase());
      continue;
    }
    const identifier = sql.slice(index).match(/^[A-Za-z_][A-Za-z0-9_$]*/)?.[0];
    if (identifier) {
      tokens.push(identifier.toLowerCase());
      index += identifier.length;
      continue;
    }
    if (".();,".includes(character)) tokens.push(character);
    index += 1;
  }
  return tokens;
}

function qualifiedIdentifier(tokens, index) {
  const first = tokens[index];
  if (!first || [".", "(", ")", ";", ","].includes(first)) return undefined;
  if (tokens[index + 1] === "." && tokens[index + 2] && ![".", "(", ")", ";", ","].includes(tokens[index + 2])) {
    return { schema: first, name: tokens[index + 2] };
  }
  return { schema: undefined, name: first };
}

function migrationSqlReferences(content) {
  const tokens = tokenizeSql(content);
  const tables = [];
  const references = [];
  const configurationChanges = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index] === "set") {
      let cursor = index + 1;
      if (["session", "local"].includes(tokens[cursor])) cursor += 1;
      if (tokens[cursor] === "standard_conforming_strings") configurationChanges.push("SET standard_conforming_strings");
    }
    if (tokens[index] === "reset" && ["standard_conforming_strings", "all"].includes(tokens[index + 1])) {
      configurationChanges.push(`RESET ${tokens[index + 1]}`);
    }
    if (tokens[index] === "discard" && tokens[index + 1] === "all") {
      configurationChanges.push("DISCARD ALL");
    }
    if (
      tokens[index] === "set_config"
      && tokens[index + 1] === "("
      && tokens[index + 2] === standardConformingStringsLiteralToken
    ) {
      configurationChanges.push("set_config standard_conforming_strings");
    }
    if (tokens[index] === "references") {
      const reference = qualifiedIdentifier(tokens, index + 1);
      if (reference) references.push(reference);
      continue;
    }
    const operation = tokens[index];
    if (!["create", "alter"].includes(operation)) continue;
    let cursor = index + 1;
    if (operation === "create" && ["global", "local"].includes(tokens[cursor])) cursor += 1;
    if (operation === "create" && ["temporary", "temp", "unlogged"].includes(tokens[cursor])) cursor += 1;
    if (tokens[cursor] !== "table") continue;
    cursor += 1;
    if (operation === "create" && tokens[cursor] === "if" && tokens[cursor + 1] === "not" && tokens[cursor + 2] === "exists") cursor += 3;
    if (operation === "alter" && tokens[cursor] === "if" && tokens[cursor + 1] === "exists") cursor += 2;
    if (operation === "alter" && tokens[cursor] === "only") cursor += 1;
    const table = qualifiedIdentifier(tokens, cursor);
    if (table) tables.push({ ...table, operation });
  }
  return { tables, references, configurationChanges };
}

export function validateMigrationSet({ migrations, baselineChanges = [], policy }) {
  const errors = [];
  const seen = new Set();
  const pattern = new RegExp(policy.migration.filenamePattern);
  const commonMasters = new Set([
    "organizations", "organization_relationships", "users", "memberships", "staff_profiles", "clients", "client_profiles",
    "permission_catalog", "roles", "role_permissions", "membership_roles", "access_grants", "branches", "fiscal_years",
    "documents", "document_versions", "document_access_rules", "document_releases", "notifications",
    "notification_preferences", "notification_recipients", "notification_deliveries", "activity_events", "audit_events",
    "outbox_events", "inbox_receipts"
  ]);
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
    let parsed;
    try {
      parsed = migrationSqlReferences(migration.content ?? "");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unsupported SQL lexical input";
      errors.push(`${path}: SQL lexical validation failed: ${message}.`);
      continue;
    }
    const { tables, references, configurationChanges } = parsed;
    for (const change of configurationChanges) {
      errors.push(`${path}: standard_conforming_strings configuration changes are prohibited (${change}).`);
    }
    for (const table of tables) {
      if (!table.schema) errors.push(`${path}: ${table.operation.toUpperCase()} TABLE must use an owned schema-qualified name.`);
      else if (table.schema !== folder) errors.push(`${path}: ${folder} migration cannot ${table.operation} table ${table.schema}.${table.name}.`);
      if (table.operation === "create" && folder !== "common" && commonMasters.has(table.name)) {
        errors.push(`${path}: domain migration duplicates Common master ${table.name}.`);
      }
    }
    for (const reference of references) {
      if (!reference.schema) {
        errors.push(`${path}: REFERENCES must use a schema-qualified table name.`);
        continue;
      }
      if (folder === "common" && ["practice", "accounting"].includes(reference.schema)) {
        errors.push(`${path}: Common migration cannot reference a bounded-domain table.`);
      }
      if (folder === "practice" && reference.schema === "accounting") {
        errors.push(`${path}: Practice migration cannot reference an Accounting table.`);
      }
      if (folder === "accounting" && reference.schema === "practice") {
        errors.push(`${path}: Accounting migration cannot reference a Practice table.`);
      }
    }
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
