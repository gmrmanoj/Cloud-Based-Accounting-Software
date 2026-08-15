import assert from "node:assert/strict";
import test from "node:test";

import {
  ARGON2ID_MINIMUM_MEMORY_KIB,
  ARGON2ID_MINIMUM_PASSES,
  ARGON2ID_PARALLELISM,
  DEFAULT_ARGON2ID_POLICY,
  PASSWORD_MAXIMUM_CODE_POINTS,
  PASSWORD_MINIMUM_CODE_POINTS,
  SESSION_ABSOLUTE_MILLISECONDS,
  SESSION_IDLE_MILLISECONDS,
  establishPassword,
  hashPassword,
  issueCsrfProof,
  issueSessionToken,
  normalizeLoginIdentifier,
  parseAllowedOrigins,
  parseTrustedProxyAddresses,
  pseudonymizeThrottleKey,
  requireTenantResource,
  resolveAuthenticationSource,
  validateBrowserRequestEvidence,
  validateCsrfProof,
  verifyPassword
} from "../../packages/common/src/index.ts";

const referenceTime = new Date("2026-08-15T04:15:00.000Z");
const csrfKey = Buffer.alloc(32, 0x31);
const throttleKey = Buffer.alloc(32, 0x32);

test("WP-001 freezes the approved Argon2id, password and session boundaries", () => {
  assert.equal(ARGON2ID_MINIMUM_MEMORY_KIB, 19_456);
  assert.equal(ARGON2ID_MINIMUM_PASSES, 2);
  assert.equal(ARGON2ID_PARALLELISM, 1);
  assert.equal(PASSWORD_MINIMUM_CODE_POINTS, 15);
  assert.equal(PASSWORD_MAXIMUM_CODE_POINTS, 1_024);
  assert.equal(SESSION_IDLE_MILLISECONDS, 30 * 60 * 1_000);
  assert.equal(SESSION_ABSOLUTE_MILLISECONDS, 8 * 60 * 60 * 1_000);
});

test("internal credential services enforce the same login-identifier boundary as the public contract", () => {
  assert.equal(normalizeLoginIdentifier("  USER@EXAMPLE.TEST  "), "user@example.test");
  assert.equal(normalizeLoginIdentifier("ＵＳＥＲ"), "user");
  for (const invalid of ["", "   ", "user\nname", "user\u200bname", "a".repeat(321)]) {
    assert.throws(() => normalizeLoginIdentifier(invalid), /normalization boundary/);
  }
});

test("password establishment applies NFC, blocklist availability and Unicode code-point limits", async () => {
  const seen = [];
  const accepted = await establishPassword(
    "Cafe\u0301 passphrase with spaces",
    { async isBlocked(value) { seen.push(value); return false; } },
    DEFAULT_ARGON2ID_POLICY,
    () => Buffer.alloc(16, 0x41)
  );
  assert.equal(accepted.normalizedPassword, "Café passphrase with spaces");
  assert.deepEqual(seen, ["Café passphrase with spaces"]);
  assert.equal(await verifyPassword("Cafe\u0301 passphrase with spaces", accepted.hash), true);
  assert.equal(await verifyPassword("Cafe\u0301 passphrase with spaceX", accepted.hash), false);
  await assert.rejects(
    establishPassword("short password", { async isBlocked() { return false; } }),
    { code: "PASSWORD_TOO_SHORT" }
  );
  await assert.rejects(
    establishPassword("A".repeat(1_025), { async isBlocked() { return false; } }),
    { code: "PASSWORD_TOO_LONG" }
  );
  await assert.rejects(
    establishPassword("blocked passphrase value", { async isBlocked() { return true; } }),
    { code: "PASSWORD_BLOCKED" }
  );
  await assert.rejects(
    establishPassword("unavailable blocklist value", { async isBlocked() { throw new Error("offline"); } }),
    { code: "PASSWORD_BLOCKLIST_UNAVAILABLE" }
  );
});

test("password establishment accepts and verifies the exact fixed Unicode boundaries without trimming or case folding", async () => {
  const blocklist = { async isBlocked() { return false; } };
  const exactlyFifteen = "🔐".repeat(15);
  const fifteen = await establishPassword(exactlyFifteen, blocklist);
  assert.equal(fifteen.normalizedPassword, exactlyFifteen);
  assert.equal(await verifyPassword(exactlyFifteen, fifteen.hash), true);

  const exactlyOneThousandTwentyFour = "界".repeat(1_024);
  const maximum = await establishPassword(exactlyOneThousandTwentyFour, blocklist);
  assert.equal(maximum.normalizedPassword, exactlyOneThousandTwentyFour);
  assert.equal(await verifyPassword(exactlyOneThousandTwentyFour, maximum.hash), true);
  assert.equal(await verifyPassword(`${exactlyOneThousandTwentyFour.slice(0, -1)}異`, maximum.hash), false);

  await assert.rejects(establishPassword("🔐".repeat(14), blocklist), { code: "PASSWORD_TOO_SHORT" });
  await assert.rejects(establishPassword("界".repeat(1_025), blocklist), { code: "PASSWORD_TOO_LONG" });

  const spaced = "  Mixed Case Cafe\u0301 password  ";
  const normalizedSpaced = "  Mixed Case Café password  ";
  const spacing = await establishPassword(spaced, blocklist);
  assert.equal(spacing.normalizedPassword, normalizedSpaced);
  assert.equal(await verifyPassword(spaced, spacing.hash), true);
  assert.equal(await verifyPassword(normalizedSpaced, spacing.hash), true);
  assert.equal(await verifyPassword(normalizedSpaced.trim(), spacing.hash), false);
  assert.equal(await verifyPassword(normalizedSpaced.toLocaleLowerCase("en-US"), spacing.hash), false);
});

test("Argon2id rejects weaker configurations, creates unique salts and verifies the full input", async () => {
  await assert.rejects(hashPassword("a sufficiently long password", {
    ...DEFAULT_ARGON2ID_POLICY,
    memoryKiB: ARGON2ID_MINIMUM_MEMORY_KIB - 1
  }), /below the approved security minimum/);
  await assert.rejects(hashPassword("a sufficiently long password", {
    ...DEFAULT_ARGON2ID_POLICY,
    passes: ARGON2ID_MINIMUM_PASSES - 1
  }), /below the approved security minimum/);
  const first = await hashPassword("a sufficiently long password");
  const second = await hashPassword("a sufficiently long password");
  assert.equal(Buffer.from(first.salt).equals(Buffer.from(second.salt)), false);
  assert.equal(await verifyPassword("a sufficiently long password", first), true);
  assert.equal(await verifyPassword("a sufficiently long password!", first), false);
  assert.deepEqual({
    algorithm: first.algorithm,
    version: first.version,
    memoryKiB: first.memoryKiB,
    passes: first.passes,
    parallelism: first.parallelism,
    tagLength: first.tagLength
  }, {
    algorithm: "ARGON2ID",
    version: 19,
    memoryKiB: 19_456,
    passes: 2,
    parallelism: 1,
    tagLength: 32
  });
});

test("session tokens contain 256 random bits while the persistence value is digest-only", () => {
  const first = issueSessionToken(() => Buffer.alloc(32, 0x11));
  const second = issueSessionToken(() => Buffer.alloc(32, 0x12));
  assert.match(first.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(first.digest.byteLength, 32);
  assert.equal(first.digest.equals(Buffer.from(first.token)), false);
  assert.notEqual(first.token, second.token);
  assert.equal(first.digest.equals(second.digest), false);
  assert.throws(() => issueSessionToken(() => Buffer.alloc(31)), /exactly 256 bits/);
});

test("session-independent CSRF proofs are signed, random, bounded and expire deterministically", () => {
  const first = issueCsrfProof({
    signingKey: csrfKey,
    referenceTime,
    randomSource: () => Buffer.alloc(32, 0x21)
  });
  const second = issueCsrfProof({
    signingKey: csrfKey,
    referenceTime,
    randomSource: () => Buffer.alloc(32, 0x22)
  });
  assert.notEqual(first, second);
  assert.equal(validateCsrfProof(first, csrfKey, referenceTime), true);
  assert.equal(validateCsrfProof(first, csrfKey, new Date(referenceTime.getTime() + 899_000)), true);
  assert.equal(validateCsrfProof(first, csrfKey, new Date(referenceTime.getTime() + 900_000)), false);
  assert.equal(validateCsrfProof(`${first.slice(0, -1)}A`, csrfKey, referenceTime), false);
  assert.equal(validateCsrfProof(first, Buffer.alloc(32, 0x33), referenceTime), false);
  assert.throws(() => issueCsrfProof({ signingKey: csrfKey, referenceTime, lifetimeSeconds: 1_801 }), /1,800/);
});

test("browser evidence, CORS origins and trusted proxies fail closed", () => {
  const origins = parseAllowedOrigins("https://app.example.test,http://127.0.0.1:3000");
  assert.equal(validateBrowserRequestEvidence({
    origin: "https://app.example.test",
    referer: undefined,
    secFetchSite: "same-origin"
  }, origins), true);
  assert.equal(validateBrowserRequestEvidence({
    origin: undefined,
    referer: "https://app.example.test/accounting",
    secFetchSite: "same-origin"
  }, origins), true);
  for (const evidence of [
    { origin: "https://evil.example.test", referer: undefined, secFetchSite: "same-origin" },
    { origin: "https://app.example.test", referer: undefined, secFetchSite: "same-site" },
    { origin: "https://app.example.test", referer: undefined, secFetchSite: "cross-site" },
    { origin: undefined, referer: undefined, secFetchSite: "same-origin" }
  ]) assert.equal(validateBrowserRequestEvidence(evidence, origins), false);
  assert.throws(() => parseAllowedOrigins("*"), /Invalid exact authentication origin/);

  const trusted = parseTrustedProxyAddresses("127.0.0.1,::1");
  assert.equal(resolveAuthenticationSource("127.0.0.1", "198.51.100.25, 127.0.0.1", trusted), "198.51.100.25");
  assert.equal(resolveAuthenticationSource("203.0.113.9", "198.51.100.25", trusted), "203.0.113.9");
  assert.throws(() => resolveAuthenticationSource("127.0.0.1", "not-an-address", trusted), /invalid forwarded/);
  const identifier = pseudonymizeThrottleKey(throttleKey, "IDENTIFIER", "user@example.test");
  const source = pseudonymizeThrottleKey(throttleKey, "SOURCE", "198.51.100.25");
  assert.equal(identifier.byteLength, 32);
  assert.equal(identifier.equals(source), false);
  assert.equal(identifier.includes(Buffer.from("user@example.test")), false);
});

test("tenant repositories receive the trusted organization as the first mandatory filter", async () => {
  const calls = [];
  const transaction = {
    async query(statement, parameters) {
      calls.push({ statement, parameters });
      return { rows: [{ id: "resource-1" }], rowCount: 1 };
    }
  };
  const context = {
    authenticatedUserId: "018f47a2-9b31-7cc0-8c13-000000000001",
    sessionId: "018f47a2-9b31-7cc0-8c13-000000000002",
    activeOrganizationId: "018f47a2-9b31-7cc0-8c13-000000000003",
    actingMembershipId: "018f47a2-9b31-7cc0-8c13-000000000004",
    requestId: "request-wp-001",
    correlationId: "correlation-wp-001",
    referenceTime
  };
  assert.deepEqual(
    await requireTenantResource(transaction, context, "SELECT id FROM tenant_table WHERE organization_id = $1 AND id = $2", ["resource-1"]),
    { id: "resource-1" }
  );
  assert.deepEqual(calls[0].parameters, [context.activeOrganizationId, "resource-1"]);
  await assert.rejects(
    requireTenantResource({ async query() { return { rows: [], rowCount: 0 }; } }, context, "SELECT 1"),
    { status: 404, code: "RESOURCE_NOT_FOUND" }
  );
});
