import { argon2, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  AuthenticatedPrincipal,
  SecurityAuditSource,
  SignInRequest
} from "../../contracts/src/common-api.ts";
import { pseudonymizeThrottleKey } from "./csrf.ts";
import {
  CommonAuthenticationError,
  digestSessionToken,
  listEligibleMemberships,
  persistSecurityAuditEvent,
  resolveSessionContext,
  type CommonDatabase,
  type CommonDatabaseTransaction,
  type RequestEvidence,
  type ResolvedSessionContext,
  type TenantContext
} from "./tenant-context.ts";

export const ARGON2ID_MINIMUM_MEMORY_KIB = 19_456;
export const ARGON2ID_MINIMUM_PASSES = 2;
export const ARGON2ID_PARALLELISM = 1;
export const ARGON2_VERSION = 19;
export const PASSWORD_MINIMUM_CODE_POINTS = 15;
export const PASSWORD_MAXIMUM_CODE_POINTS = 1_024;
export const SESSION_IDLE_MILLISECONDS = 30 * 60 * 1_000;
export const SESSION_ABSOLUTE_MILLISECONDS = 8 * 60 * 60 * 1_000;
export const MAXIMUM_ACTIVE_WEB_SESSIONS = 5;

export interface Argon2idPolicy {
  memoryKiB: number;
  passes: number;
  parallelism: 1;
  tagLength: number;
}

export const DEFAULT_ARGON2ID_POLICY: Argon2idPolicy = {
  memoryKiB: ARGON2ID_MINIMUM_MEMORY_KIB,
  passes: ARGON2ID_MINIMUM_PASSES,
  parallelism: ARGON2ID_PARALLELISM,
  tagLength: 32
};

export interface StoredPasswordHash {
  algorithm: "ARGON2ID";
  version: 19;
  salt: Uint8Array;
  tag: Uint8Array;
  memoryKiB: number;
  passes: number;
  parallelism: 1;
  tagLength: number;
}

export interface PasswordBlocklistProvider {
  isBlocked(normalizedPassword: string): Promise<boolean>;
}

export interface PasswordEstablishmentResult {
  normalizedPassword: string;
  hash: StoredPasswordHash;
}

export class PasswordPolicyError extends Error {
  readonly code:
    | "PASSWORD_TOO_SHORT"
    | "PASSWORD_TOO_LONG"
    | "PASSWORD_INVALID_UNICODE"
    | "PASSWORD_BLOCKED"
    | "PASSWORD_BLOCKLIST_UNAVAILABLE";

  constructor(code: PasswordPolicyError["code"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PasswordPolicyError";
    this.code = code;
  }
}

export interface AuthenticationServiceOptions {
  database: CommonDatabase;
  throttleHmacKey: Uint8Array;
  passwordPolicy?: Argon2idPolicy;
  identifierFailureLimit?: number;
  sourceFailureLimit?: number;
  randomSource?: (size: number) => Uint8Array;
  createUuid?: () => string;
  dummyPasswordHash?: StoredPasswordHash;
}

export interface AuthenticationAttempt {
  credentials: SignInRequest;
  sourceAddress: string;
  evidence: RequestEvidence;
}

export interface AuthenticationResult {
  principal: AuthenticatedPrincipal;
  sessionToken: string;
}

export interface SessionResult {
  principal: AuthenticatedPrincipal;
  sessionToken?: string;
}

interface CredentialRow extends Record<string, unknown> {
  credentialId: string;
  userId: string;
  credentialStatus: string;
  userStatus: string;
  userDisplayName: string;
  passwordAlgorithm: string;
  passwordAlgorithmVersion: number;
  passwordSalt: Buffer;
  passwordTag: Buffer;
  passwordMemoryKiB: number;
  passwordPasses: number;
  passwordParallelism: number;
  passwordTagLength: number;
}

interface ThrottleStateRow extends Record<string, unknown> {
  retryAfterSeconds: number;
}

interface RegisterFailureRow extends Record<string, unknown> {
  limited: boolean;
  retryAfterSeconds: number;
}

interface ActiveSessionRow extends Record<string, unknown> {
  sessionId: string;
  organizationId: string | null;
}

interface OrganizationSelectionRow extends Record<string, unknown> {
  organizationId: string;
  organizationStatus: string;
  membershipId: string | null;
  membershipStatus: string | null;
}

const countCodePoints = (value: string): number => [...value].length;

export const normalizePassword = (password: string): string => {
  if (typeof password !== "string") throw new TypeError("Password input must be a string.");
  const normalized = password.normalize("NFC");
  if (/\p{Cs}/u.test(normalized)) {
    throw new PasswordPolicyError("PASSWORD_INVALID_UNICODE", "Password input is not valid Unicode.");
  }
  return normalized;
};

export const normalizeLoginIdentifier = (identifier: string): string => {
  if (typeof identifier !== "string") throw new TypeError("Login identifier input must be a string.");
  const normalized = identifier.trim().normalize("NFKC").toLocaleLowerCase("en-US");
  if (
    countCodePoints(identifier) === 0 ||
    countCodePoints(identifier) > 320 ||
    !/\S/u.test(identifier) ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(identifier) ||
    countCodePoints(normalized) > 320 ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(normalized)
  ) {
    throw new TypeError("The login identifier violates the frozen normalization boundary.");
  }
  return normalized;
};

const assertArgon2idPolicy = (policy: Argon2idPolicy): void => {
  if (
    !Number.isInteger(policy.memoryKiB) ||
    policy.memoryKiB < ARGON2ID_MINIMUM_MEMORY_KIB ||
    !Number.isInteger(policy.passes) ||
    policy.passes < ARGON2ID_MINIMUM_PASSES ||
    policy.parallelism !== ARGON2ID_PARALLELISM ||
    !Number.isInteger(policy.tagLength) ||
    policy.tagLength < 32
  ) {
    throw new TypeError("Argon2id policy is below the approved security minimum.");
  }
};

const deriveArgon2id = async (
  password: string,
  salt: Uint8Array,
  policy: Argon2idPolicy
): Promise<Buffer> => {
  assertArgon2idPolicy(policy);
  return new Promise((resolve, reject) => {
    argon2("argon2id", {
      message: Buffer.from(password, "utf8"),
      nonce: Buffer.from(salt),
      parallelism: policy.parallelism,
      tagLength: policy.tagLength,
      memory: policy.memoryKiB,
      passes: policy.passes
    }, (error, tag) => {
      if (error) reject(error);
      else resolve(tag);
    });
  });
};

export const hashPassword = async (
  password: string,
  policy: Argon2idPolicy = DEFAULT_ARGON2ID_POLICY,
  randomSource: (size: number) => Uint8Array = randomBytes
): Promise<StoredPasswordHash> => {
  const normalized = normalizePassword(password);
  if (countCodePoints(normalized) > PASSWORD_MAXIMUM_CODE_POINTS) {
    throw new PasswordPolicyError("PASSWORD_TOO_LONG", "Password input exceeds the transport maximum.");
  }
  assertArgon2idPolicy(policy);
  const salt = Buffer.from(randomSource(16));
  if (salt.length !== 16) throw new TypeError("The password salt source must return exactly 128 bits.");
  const tag = await deriveArgon2id(normalized, salt, policy);
  return {
    algorithm: "ARGON2ID",
    version: ARGON2_VERSION,
    salt,
    tag,
    memoryKiB: policy.memoryKiB,
    passes: policy.passes,
    parallelism: ARGON2ID_PARALLELISM,
    tagLength: policy.tagLength
  };
};

export const establishPassword = async (
  password: string,
  blocklist: PasswordBlocklistProvider,
  policy: Argon2idPolicy = DEFAULT_ARGON2ID_POLICY,
  randomSource: (size: number) => Uint8Array = randomBytes
): Promise<PasswordEstablishmentResult> => {
  const normalizedPassword = normalizePassword(password);
  const length = countCodePoints(normalizedPassword);
  if (length < PASSWORD_MINIMUM_CODE_POINTS) {
    throw new PasswordPolicyError("PASSWORD_TOO_SHORT", "Established passwords require at least 15 Unicode code points.");
  }
  if (length > PASSWORD_MAXIMUM_CODE_POINTS) {
    throw new PasswordPolicyError("PASSWORD_TOO_LONG", "Password input exceeds the transport maximum.");
  }
  let blocked: boolean;
  try {
    blocked = await blocklist.isBlocked(normalizedPassword);
  } catch (error) {
    throw new PasswordPolicyError(
      "PASSWORD_BLOCKLIST_UNAVAILABLE",
      "Password establishment is unavailable while the approved blocklist cannot be checked.",
      { cause: error }
    );
  }
  if (blocked) throw new PasswordPolicyError("PASSWORD_BLOCKED", "The password is present in the approved blocklist.");
  return {
    normalizedPassword,
    hash: await hashPassword(normalizedPassword, policy, randomSource)
  };
};

const assertStoredPasswordHash = (hash: StoredPasswordHash): void => {
  if (
    hash.algorithm !== "ARGON2ID" ||
    hash.version !== ARGON2_VERSION ||
    hash.memoryKiB < ARGON2ID_MINIMUM_MEMORY_KIB ||
    hash.passes < ARGON2ID_MINIMUM_PASSES ||
    hash.parallelism !== ARGON2ID_PARALLELISM ||
    hash.salt.byteLength < 16 ||
    hash.tagLength < 32 ||
    hash.tag.byteLength !== hash.tagLength
  ) {
    throw new TypeError("Stored password metadata does not satisfy the approved Argon2id format.");
  }
};

export const verifyPassword = async (password: string, stored: StoredPasswordHash): Promise<boolean> => {
  assertStoredPasswordHash(stored);
  const normalized = normalizePassword(password);
  if (countCodePoints(normalized) > PASSWORD_MAXIMUM_CODE_POINTS) return false;
  const derived = await deriveArgon2id(normalized, stored.salt, {
    memoryKiB: stored.memoryKiB,
    passes: stored.passes,
    parallelism: stored.parallelism,
    tagLength: stored.tagLength
  });
  return timingSafeEqual(derived, Buffer.from(stored.tag));
};

export const passwordHashNeedsRehash = (
  stored: StoredPasswordHash,
  target: Argon2idPolicy = DEFAULT_ARGON2ID_POLICY
): boolean => {
  assertStoredPasswordHash(stored);
  assertArgon2idPolicy(target);
  return stored.memoryKiB < target.memoryKiB || stored.passes < target.passes || stored.tagLength < target.tagLength;
};

export const issueSessionToken = (
  randomSource: (size: number) => Uint8Array = randomBytes
): { token: string; digest: Buffer } => {
  const value = Buffer.from(randomSource(32));
  if (value.length !== 32) throw new TypeError("The session token source must return exactly 256 bits.");
  const token = value.toString("base64url");
  return { token, digest: digestSessionToken(token) };
};

const storedHashFromRow = (row: CredentialRow): StoredPasswordHash => {
  if (
    row.passwordAlgorithm !== "ARGON2ID" ||
    Number(row.passwordAlgorithmVersion) !== ARGON2_VERSION ||
    Number(row.passwordParallelism) !== ARGON2ID_PARALLELISM
  ) {
    throw new TypeError("Stored password metadata uses an unsupported algorithm version.");
  }
  return {
    algorithm: "ARGON2ID",
    version: ARGON2_VERSION,
    salt: Buffer.from(row.passwordSalt),
    tag: Buffer.from(row.passwordTag),
    memoryKiB: Number(row.passwordMemoryKiB),
    passes: Number(row.passwordPasses),
    parallelism: ARGON2ID_PARALLELISM,
    tagLength: Number(row.passwordTagLength)
  };
};

const iso = (value: Date): string => value.toISOString();

const createPrincipal = async (
  transaction: CommonDatabaseTransaction,
  session: ResolvedSessionContext,
  evidence: RequestEvidence
): Promise<AuthenticatedPrincipal> => {
  const eligibleMemberships = await listEligibleMemberships(transaction, session.userId);
  const activeOrganization = session.activeOrganizationId === null || session.activeMembershipId === null
    ? null
    : {
        organizationId: session.activeOrganizationId,
        membershipId: session.activeMembershipId,
        selectedAt: iso(session.activeOrganizationSelectedAt ?? session.issuedAt)
      };
  return {
    user: { id: session.userId, displayName: session.userDisplayName, status: "ACTIVE" },
    session: {
      status: "ACTIVE",
      issuedAt: iso(session.issuedAt),
      expiresAt: iso(session.idleExpiresAt)
    },
    eligibleMemberships,
    activeOrganization,
    correlation: { requestId: evidence.requestId, correlationId: evidence.correlationId }
  };
};

export class CommonAuthenticationService {
  readonly database: CommonDatabase;
  readonly passwordPolicy: Argon2idPolicy;
  readonly identifierFailureLimit: number;
  readonly sourceFailureLimit: number;
  readonly throttleHmacKey: Buffer;
  readonly randomSource: (size: number) => Uint8Array;
  readonly createUuid: () => string;
  readonly dummyPasswordHash: StoredPasswordHash;

  private constructor(options: Required<AuthenticationServiceOptions>) {
    this.database = options.database;
    this.passwordPolicy = options.passwordPolicy;
    this.identifierFailureLimit = options.identifierFailureLimit;
    this.sourceFailureLimit = options.sourceFailureLimit;
    this.throttleHmacKey = Buffer.from(options.throttleHmacKey);
    this.randomSource = options.randomSource;
    this.createUuid = options.createUuid;
    this.dummyPasswordHash = options.dummyPasswordHash;
  }

  static async create(options: AuthenticationServiceOptions): Promise<CommonAuthenticationService> {
    const passwordPolicy = options.passwordPolicy ?? DEFAULT_ARGON2ID_POLICY;
    assertArgon2idPolicy(passwordPolicy);
    const throttleHmacKey = Buffer.from(options.throttleHmacKey);
    if (throttleHmacKey.length < 32) throw new TypeError("The throttle HMAC key must contain at least 256 bits.");
    const identifierFailureLimit = options.identifierFailureLimit ?? 10;
    const sourceFailureLimit = options.sourceFailureLimit ?? 50;
    if (!Number.isInteger(identifierFailureLimit) || identifierFailureLimit <= 0) {
      throw new TypeError("Identifier throttling cannot be disabled.");
    }
    if (!Number.isInteger(sourceFailureLimit) || sourceFailureLimit <= 0) {
      throw new TypeError("Source throttling cannot be disabled.");
    }
    const randomSource = options.randomSource ?? randomBytes;
    const dummyPasswordHash = options.dummyPasswordHash ?? await hashPassword(
      "non-account timing-equivalence value",
      passwordPolicy,
      randomSource
    );
    return new CommonAuthenticationService({
      database: options.database,
      throttleHmacKey,
      passwordPolicy,
      identifierFailureLimit,
      sourceFailureLimit,
      randomSource,
      createUuid: options.createUuid ?? randomUUID,
      dummyPasswordHash
    });
  }

  private async readThrottle(
    transaction: CommonDatabaseTransaction,
    identifierDigest: Buffer,
    sourceDigest: Buffer
  ): Promise<number> {
    await transaction.query(
      "DELETE FROM common.authentication_throttles WHERE expires_at <= CURRENT_TIMESTAMP"
    );
    const result = await transaction.query<ThrottleStateRow>(
      `SELECT CEIL(EXTRACT(EPOCH FROM MAX(cooldown_until) - CURRENT_TIMESTAMP))::integer AS "retryAfterSeconds"
       FROM common.authentication_throttles
       WHERE cooldown_until > CURRENT_TIMESTAMP
         AND (
           (throttle_scope = 'IDENTIFIER' AND key_digest = $1::bytea)
           OR (throttle_scope = 'SOURCE' AND key_digest = $2::bytea)
         )`,
      [identifierDigest, sourceDigest]
    );
    return Math.max(0, Number(result.rows[0]?.retryAfterSeconds ?? 0));
  }

  private async acquireThrottleLocks(
    transaction: CommonDatabaseTransaction,
    identifierDigest: Buffer,
    sourceDigest: Buffer
  ): Promise<void> {
    const lockKeys = [identifierDigest, sourceDigest]
      .map((digest) => digest.readBigInt64BE(0))
      .sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
      .filter((key, index, values) => index === 0 || key !== values[index - 1]);
    for (const lockKey of lockKeys) {
      await transaction.query("SELECT pg_advisory_xact_lock($1::bigint)", [lockKey.toString()]);
    }
  }

  private async registerFailure(
    transaction: CommonDatabaseTransaction,
    scope: "IDENTIFIER" | "SOURCE",
    digest: Buffer,
    limit: number
  ): Promise<RegisterFailureRow> {
    const result = await transaction.query<RegisterFailureRow>(
      `SELECT limited, retry_after_seconds AS "retryAfterSeconds"
       FROM common.register_authentication_failure($1::uuid, $2, $3::bytea, $4::integer)`,
      [this.createUuid(), scope, digest, limit]
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("Authentication throttle update returned no result.");
    return { limited: row.limited === true, retryAfterSeconds: Number(row.retryAfterSeconds) };
  }

  private async expireAndBoundSessions(
    transaction: CommonDatabaseTransaction,
    userId: string,
    evidence: RequestEvidence
  ): Promise<void> {
    const expired = await transaction.query<ActiveSessionRow>(
      `UPDATE common.sessions
       SET status = 'EXPIRED', updated_at = $2::timestamptz
       WHERE user_id = $1::uuid
         AND status = 'ACTIVE'
         AND (idle_expires_at <= $2::timestamptz OR absolute_expires_at <= $2::timestamptz)
       RETURNING id::text AS "sessionId", active_organization_id::text AS "organizationId"`,
      [userId, evidence.referenceTime.toISOString()]
    );
    for (const session of expired.rows) {
      await persistSecurityAuditEvent(transaction, {
        id: this.createUuid(),
        organizationId: session.organizationId,
        actorUserId: userId,
        eventName: "auth.session.expired",
        outcome: "FAILED",
        reasonCode: "SESSION_EXPIRED",
        requestId: evidence.requestId,
        correlationId: evidence.correlationId,
        source: evidence.source,
        targetType: "SESSION",
        targetId: session.sessionId,
        occurredAt: evidence.referenceTime
      });
    }

    const active = await transaction.query<ActiveSessionRow>(
      `SELECT id::text AS "sessionId", active_organization_id::text AS "organizationId"
       FROM common.sessions
       WHERE user_id = $1::uuid AND status = 'ACTIVE'
       ORDER BY issued_at, id
       FOR UPDATE`,
      [userId]
    );
    const evict = active.rows.slice(0, Math.max(0, active.rows.length - (MAXIMUM_ACTIVE_WEB_SESSIONS - 1)));
    for (const session of evict) {
      const revoked = await transaction.query(
        `UPDATE common.sessions
         SET status = 'REVOKED',
             revoked_at = $2::timestamptz,
             revocation_reason = 'SESSION_REVOKED',
             updated_at = $2::timestamptz
         WHERE id = $1::uuid AND status = 'ACTIVE'`,
        [session.sessionId, evidence.referenceTime.toISOString()]
      );
      if (revoked.rowCount === 1) {
        await persistSecurityAuditEvent(transaction, {
          id: this.createUuid(),
          organizationId: session.organizationId,
          actorUserId: userId,
          eventName: "auth.session.revoked",
          outcome: "FAILED",
          reasonCode: "SESSION_REVOKED",
          requestId: evidence.requestId,
          correlationId: evidence.correlationId,
          source: evidence.source,
          targetType: "SESSION",
          targetId: session.sessionId,
          occurredAt: evidence.referenceTime
        });
      }
    }
  }

  private async insertSession(
    transaction: CommonDatabaseTransaction,
    userId: string,
    evidence: RequestEvidence,
    context?: {
      authenticatedAt: Date;
      absoluteExpiresAt: Date;
      activeOrganizationId: string | null;
      activeMembershipId: string | null;
      activeOrganizationSelectedAt: Date | null;
      rotatedFromSessionId: string;
    }
  ): Promise<{ session: ResolvedSessionContext; token: string }> {
    const issued = issueSessionToken(this.randomSource);
    const sessionId = this.createUuid();
    const authenticatedAt = context?.authenticatedAt ?? evidence.referenceTime;
    const absoluteExpiresAt = context?.absoluteExpiresAt ?? new Date(
      evidence.referenceTime.getTime() + SESSION_ABSOLUTE_MILLISECONDS
    );
    const idleExpiresAt = new Date(Math.min(
      evidence.referenceTime.getTime() + SESSION_IDLE_MILLISECONDS,
      absoluteExpiresAt.getTime()
    ));
    if (idleExpiresAt.getTime() <= evidence.referenceTime.getTime()) {
      throw new CommonAuthenticationError(401, "SESSION_EXPIRED", "The session has expired.");
    }
    await transaction.query(
      `INSERT INTO common.sessions (
         id,
         user_id,
         token_digest,
         authenticated_at,
         issued_at,
         last_seen_at,
         idle_expires_at,
         absolute_expires_at,
         active_organization_id,
         active_membership_id,
         active_organization_selected_at,
         rotated_from_session_id
       ) VALUES (
         $1::uuid,
         $2::uuid,
         $3::bytea,
         $4::timestamptz,
         $5::timestamptz,
         $5::timestamptz,
         $6::timestamptz,
         $7::timestamptz,
         $8::uuid,
         $9::uuid,
         $10::timestamptz,
         $11::uuid
       )`,
      [
        sessionId,
        userId,
        issued.digest,
        authenticatedAt.toISOString(),
        evidence.referenceTime.toISOString(),
        idleExpiresAt.toISOString(),
        absoluteExpiresAt.toISOString(),
        context?.activeOrganizationId ?? null,
        context?.activeMembershipId ?? null,
        context?.activeOrganizationSelectedAt?.toISOString() ?? null,
        context?.rotatedFromSessionId ?? null
      ]
    );
    const user = await transaction.query<{ userDisplayName: string } & Record<string, unknown>>(
      "SELECT display_name AS \"userDisplayName\" FROM common.users WHERE id = $1::uuid",
      [userId]
    );
    const userDisplayName = user.rows[0]?.userDisplayName;
    if (typeof userDisplayName !== "string") throw new Error("Session user disappeared during authentication.");
    return {
      token: issued.token,
      session: {
        sessionId,
        userId,
        userDisplayName,
        userStatus: "ACTIVE",
        authenticatedAt,
        issuedAt: evidence.referenceTime,
        idleExpiresAt,
        absoluteExpiresAt,
        activeOrganizationId: context?.activeOrganizationId ?? null,
        activeMembershipId: context?.activeMembershipId ?? null,
        activeOrganizationSelectedAt: context?.activeOrganizationSelectedAt ?? null,
        activeOrganizationStatus: context?.activeOrganizationId ? "ACTIVE" : null,
        activeMembershipStatus: context?.activeMembershipId ? "ACTIVE" : null
      }
    };
  }

  private async withResolvedSession<Result>(
    sessionToken: string,
    evidence: RequestEvidence,
    requireActiveOrganization: boolean,
    operation: (
      transaction: CommonDatabaseTransaction,
      session: ResolvedSessionContext
    ) => Promise<Result>,
    auditInactiveOrganizationSelection = false
  ): Promise<Result> {
    const outcome = await this.database.transaction(async (transaction) => {
      try {
        const session = await resolveSessionContext(
          transaction,
          digestSessionToken(sessionToken),
          evidence,
          this.createUuid,
          requireActiveOrganization,
          auditInactiveOrganizationSelection
        );
        return { succeeded: true as const, value: await operation(transaction, session) };
      } catch (error) {
        if (error instanceof CommonAuthenticationError) {
          return { succeeded: false as const, error };
        }
        throw error;
      }
    });
    if (!outcome.succeeded) throw outcome.error;
    return outcome.value;
  }

  async signIn(attempt: AuthenticationAttempt): Promise<AuthenticationResult> {
    const normalizedIdentifier = normalizeLoginIdentifier(attempt.credentials.loginIdentifier);
    const identifierDigest = pseudonymizeThrottleKey(
      this.throttleHmacKey,
      "IDENTIFIER",
      normalizedIdentifier
    );
    const sourceDigest = pseudonymizeThrottleKey(this.throttleHmacKey, "SOURCE", attempt.sourceAddress);
    const outcome = await this.database.transaction(async (transaction) => {
      await this.acquireThrottleLocks(transaction, identifierDigest, sourceDigest);
      const existingRetryAfter = await this.readThrottle(transaction, identifierDigest, sourceDigest);
      const credential = await transaction.query<CredentialRow>(
        `SELECT
           credential_record.id::text AS "credentialId",
           credential_record.user_id::text AS "userId",
           credential_record.status AS "credentialStatus",
           user_record.status AS "userStatus",
           user_record.display_name AS "userDisplayName",
           credential_record.password_algorithm AS "passwordAlgorithm",
           credential_record.password_algorithm_version AS "passwordAlgorithmVersion",
           credential_record.password_salt AS "passwordSalt",
           credential_record.password_tag AS "passwordTag",
           credential_record.password_memory_kib AS "passwordMemoryKiB",
           credential_record.password_passes AS "passwordPasses",
           credential_record.password_parallelism AS "passwordParallelism",
           credential_record.password_tag_length AS "passwordTagLength"
         FROM common.user_credentials AS credential_record
         JOIN common.users AS user_record ON user_record.id = credential_record.user_id
         WHERE credential_record.normalized_login_identifier = $1
         FOR UPDATE OF credential_record, user_record`,
        [normalizedIdentifier]
      );
      const row = credential.rows[0];
      const stored = row === undefined ? this.dummyPasswordHash : storedHashFromRow(row);
      let verified = false;
      try {
        verified = await verifyPassword(attempt.credentials.password, stored);
      } catch {
        verified = false;
      }
      const allowed =
        existingRetryAfter === 0 &&
        verified &&
        row !== undefined &&
        row.credentialStatus === "ACTIVE" &&
        row.userStatus === "ACTIVE";
      if (!allowed) {
        const identifierFailure = await this.registerFailure(
          transaction,
          "IDENTIFIER",
          identifierDigest,
          this.identifierFailureLimit
        );
        const sourceFailure = await this.registerFailure(
          transaction,
          "SOURCE",
          sourceDigest,
          this.sourceFailureLimit
        );
        const retryAfterSeconds = Math.max(
          existingRetryAfter,
          identifierFailure.retryAfterSeconds,
          sourceFailure.retryAfterSeconds
        );
        const limited = existingRetryAfter > 0 || identifierFailure.limited || sourceFailure.limited;
        await persistSecurityAuditEvent(transaction, {
          id: this.createUuid(),
          organizationId: null,
          actorUserId: null,
          eventName: "auth.sign_in.failed",
          outcome: "FAILED",
          reasonCode: limited ? "RATE_LIMITED" : "INVALID_CREDENTIALS",
          requestId: attempt.evidence.requestId,
          correlationId: attempt.evidence.correlationId,
          source: attempt.evidence.source,
          targetType: "USER",
          targetId: null,
          occurredAt: attempt.evidence.referenceTime
        });
        return { authenticated: false as const, limited, retryAfterSeconds };
      }

      if (row === undefined) throw new Error("Credential verification reached an impossible success state.");

      await transaction.query("DELETE FROM common.authentication_throttles WHERE throttle_scope = 'IDENTIFIER' AND key_digest = $1::bytea", [identifierDigest]);
      if (passwordHashNeedsRehash(stored, this.passwordPolicy)) {
        const replacement = await hashPassword(attempt.credentials.password, this.passwordPolicy, this.randomSource);
        await transaction.query(
          `UPDATE common.user_credentials
           SET password_algorithm = $2,
               password_algorithm_version = $3,
               password_salt = $4::bytea,
               password_tag = $5::bytea,
               password_memory_kib = $6,
               password_passes = $7,
               password_parallelism = $8,
               password_tag_length = $9,
               password_changed_at = $10::timestamptz,
               version = version + 1,
               updated_at = $10::timestamptz
           WHERE id = $1::uuid`,
          [
            row.credentialId,
            replacement.algorithm,
            replacement.version,
            Buffer.from(replacement.salt),
            Buffer.from(replacement.tag),
            replacement.memoryKiB,
            replacement.passes,
            replacement.parallelism,
            replacement.tagLength,
            attempt.evidence.referenceTime.toISOString()
          ]
        );
      }

      await transaction.query("SELECT id FROM common.users WHERE id = $1::uuid FOR UPDATE", [row.userId]);
      await this.expireAndBoundSessions(transaction, row.userId, attempt.evidence);
      const created = await this.insertSession(transaction, row.userId, attempt.evidence);
      await persistSecurityAuditEvent(transaction, {
        id: this.createUuid(),
        organizationId: null,
        actorUserId: row.userId,
        eventName: "auth.sign_in.succeeded",
        outcome: "SUCCEEDED",
        reasonCode: "AUTHENTICATED",
        requestId: attempt.evidence.requestId,
        correlationId: attempt.evidence.correlationId,
        source: attempt.evidence.source,
        targetType: "USER",
        targetId: row.userId,
        occurredAt: attempt.evidence.referenceTime
      });
      return {
        authenticated: true as const,
        principal: await createPrincipal(transaction, created.session, attempt.evidence),
        sessionToken: created.token
      };
    });

    if (!outcome.authenticated) {
      if (outcome.limited) {
        throw new CommonAuthenticationError(
          429,
          "RATE_LIMITED",
          "Authentication is temporarily rate limited.",
          Math.max(1, outcome.retryAfterSeconds)
        );
      }
      throw new CommonAuthenticationError(401, "INVALID_CREDENTIALS", "The credentials are invalid.");
    }
    return { principal: outcome.principal, sessionToken: outcome.sessionToken };
  }

  async currentPrincipal(
    sessionToken: string,
    evidence: RequestEvidence,
    requireActiveOrganization = false
  ): Promise<AuthenticatedPrincipal> {
    return this.withResolvedSession(
      sessionToken,
      evidence,
      requireActiveOrganization,
      (transaction, session) => createPrincipal(transaction, session, evidence)
    );
  }

  async tenantContext(sessionToken: string, evidence: RequestEvidence): Promise<TenantContext> {
    return this.withResolvedSession(sessionToken, evidence, true, async (_transaction, session) => {
      if (session.activeOrganizationId === null || session.activeMembershipId === null) {
        throw new CommonAuthenticationError(403, "ACTIVE_ORGANIZATION_REQUIRED", "An active organization is required.");
      }
      return {
        authenticatedUserId: session.userId,
        sessionId: session.sessionId,
        activeOrganizationId: session.activeOrganizationId,
        actingMembershipId: session.activeMembershipId,
        requestId: evidence.requestId,
        correlationId: evidence.correlationId,
        referenceTime: evidence.referenceTime
      };
    });
  }

  private async rotateSession(
    transaction: CommonDatabaseTransaction,
    session: ResolvedSessionContext,
    evidence: RequestEvidence,
    selected?: { organizationId: string; membershipId: string }
  ): Promise<SessionResult> {
    const revoked = await transaction.query(
      `UPDATE common.sessions
       SET status = 'REVOKED',
           revoked_at = $2::timestamptz,
           revocation_reason = 'SESSION_ROTATED',
           updated_at = $2::timestamptz
       WHERE id = $1::uuid AND status = 'ACTIVE'`,
      [session.sessionId, evidence.referenceTime.toISOString()]
    );
    if (revoked.rowCount !== 1) {
      throw new CommonAuthenticationError(409, "STATE_CONFLICT", "The session changed concurrently.");
    }
    const activeOrganizationId = selected?.organizationId ?? session.activeOrganizationId;
    const activeMembershipId = selected?.membershipId ?? session.activeMembershipId;
    const activeOrganizationSelectedAt = selected
      ? evidence.referenceTime
      : session.activeOrganizationSelectedAt;
    const created = await this.insertSession(transaction, session.userId, evidence, {
      authenticatedAt: session.authenticatedAt,
      absoluteExpiresAt: session.absoluteExpiresAt,
      activeOrganizationId,
      activeMembershipId,
      activeOrganizationSelectedAt,
      rotatedFromSessionId: session.sessionId
    });
    if (selected) {
      await persistSecurityAuditEvent(transaction, {
        id: this.createUuid(),
        organizationId: selected.organizationId,
        actorUserId: session.userId,
        actorMembershipOrganizationId: selected.organizationId,
        actorMembershipId: selected.membershipId,
        eventName: "organization.context.selected",
        outcome: "SUCCEEDED",
        reasonCode: "CONTEXT_SELECTED",
        requestId: evidence.requestId,
        correlationId: evidence.correlationId,
        source: evidence.source,
        targetType: "ORGANIZATION",
        targetId: selected.organizationId,
        occurredAt: evidence.referenceTime
      });
    } else {
      await persistSecurityAuditEvent(transaction, {
        id: this.createUuid(),
        organizationId: session.activeOrganizationId,
        actorUserId: session.userId,
        eventName: "auth.session.renewed",
        outcome: "SUCCEEDED",
        reasonCode: "SESSION_RENEWED",
        requestId: evidence.requestId,
        correlationId: evidence.correlationId,
        source: evidence.source,
        targetType: "SESSION",
        targetId: created.session.sessionId,
        occurredAt: evidence.referenceTime
      });
    }
    return {
      principal: await createPrincipal(transaction, created.session, evidence),
      sessionToken: created.token
    };
  }

  async renewSession(sessionToken: string, evidence: RequestEvidence): Promise<SessionResult> {
    return this.withResolvedSession(
      sessionToken,
      evidence,
      false,
      (transaction, session) => this.rotateSession(transaction, session, evidence)
    );
  }

  async selectActiveOrganization(
    sessionToken: string,
    organizationId: string,
    evidence: RequestEvidence
  ): Promise<SessionResult> {
    return this.withResolvedSession(sessionToken, evidence, false, async (transaction, session) => {
      const selected = await transaction.query<OrganizationSelectionRow>(
        `SELECT
           organization_record.id::text AS "organizationId",
           organization_record.status AS "organizationStatus",
           membership_record.id::text AS "membershipId",
           membership_record.status AS "membershipStatus"
         FROM common.organizations AS organization_record
         JOIN common.memberships AS membership_record
           ON membership_record.organization_id = organization_record.id
          AND membership_record.user_id = $1::uuid
         WHERE organization_record.id = $2::uuid
         FOR UPDATE OF organization_record, membership_record`,
        [session.userId, organizationId]
      );
      const row = selected.rows[0];
      let failure: CommonAuthenticationError | undefined;
      if (row === undefined || row.membershipId === null) {
        failure = new CommonAuthenticationError(404, "RESOURCE_NOT_FOUND", "The organization was not found.");
      } else if (row.organizationStatus !== "ACTIVE") {
        failure = new CommonAuthenticationError(403, "ORGANIZATION_INACTIVE", "The organization is inactive.");
      } else if (row.membershipStatus !== "ACTIVE") {
        failure = new CommonAuthenticationError(403, "MEMBERSHIP_INACTIVE", "The membership is inactive.");
      }
      if (failure) {
        await persistSecurityAuditEvent(transaction, {
          id: this.createUuid(),
          organizationId: row === undefined ? null : row.organizationId,
          actorUserId: session.userId,
          eventName: "organization.context.selection_denied",
          outcome: "DENIED",
          reasonCode: failure.code,
          requestId: evidence.requestId,
          correlationId: evidence.correlationId,
          source: evidence.source,
          targetType: "ORGANIZATION",
          targetId: row === undefined ? null : row.organizationId,
          occurredAt: evidence.referenceTime
        });
        throw failure;
      }
      return this.rotateSession(transaction, session, evidence, {
        organizationId: row.organizationId,
        membershipId: String(row.membershipId)
      });
    }, true);
  }

  async signOut(sessionToken: string | undefined, evidence: RequestEvidence): Promise<void> {
    await this.database.transaction(async (transaction) => {
      if (!sessionToken) {
        await persistSecurityAuditEvent(transaction, {
          id: this.createUuid(),
          organizationId: null,
          actorUserId: null,
          eventName: "auth.sign_out.succeeded",
          outcome: "SUCCEEDED",
          reasonCode: "SESSION_ABSENT",
          requestId: evidence.requestId,
          correlationId: evidence.correlationId,
          source: evidence.source,
          targetType: "SESSION",
          targetId: null,
          occurredAt: evidence.referenceTime
        });
        return;
      }
      const session = await transaction.query<ActiveSessionRow & { userId: string }>(
        `SELECT
           id::text AS "sessionId",
           user_id::text AS "userId",
           active_organization_id::text AS "organizationId"
         FROM common.sessions
         WHERE token_digest = $1::bytea
           AND status = 'ACTIVE'
           AND idle_expires_at > $2::timestamptz
           AND absolute_expires_at > $2::timestamptz
         FOR UPDATE`,
        [digestSessionToken(sessionToken), evidence.referenceTime.toISOString()]
      );
      const row = session.rows[0];
      if (row === undefined) {
        await persistSecurityAuditEvent(transaction, {
          id: this.createUuid(),
          organizationId: null,
          actorUserId: null,
          eventName: "auth.sign_out.succeeded",
          outcome: "SUCCEEDED",
          reasonCode: "SESSION_ABSENT",
          requestId: evidence.requestId,
          correlationId: evidence.correlationId,
          source: evidence.source,
          targetType: "SESSION",
          targetId: null,
          occurredAt: evidence.referenceTime
        });
        return;
      }
      const revoked = await transaction.query(
        `UPDATE common.sessions
         SET status = 'REVOKED',
             revoked_at = $2::timestamptz,
             revocation_reason = 'SESSION_REVOKED',
             updated_at = $2::timestamptz
         WHERE id = $1::uuid AND status = 'ACTIVE'`,
        [row.sessionId, evidence.referenceTime.toISOString()]
      );
      if (revoked.rowCount === 1) {
        await persistSecurityAuditEvent(transaction, {
          id: this.createUuid(),
          organizationId: row.organizationId,
          actorUserId: row.userId,
          eventName: "auth.sign_out.succeeded",
          outcome: "SUCCEEDED",
          reasonCode: "SESSION_REVOKED",
          requestId: evidence.requestId,
          correlationId: evidence.correlationId,
          source: evidence.source,
          targetType: "SESSION",
          targetId: row.sessionId,
          occurredAt: evidence.referenceTime
        });
      }
    });
  }

  async revokeAllUserSessions(
    userId: string,
    lifecycleReason: "USER_DISABLED" | "USER_ARCHIVED" | "PASSWORD_CHANGED" | "CREDENTIAL_COMPROMISED",
    evidence: RequestEvidence
  ): Promise<number> {
    return this.database.transaction((transaction) =>
      this.revokeAllUserSessionsInTransaction(transaction, userId, lifecycleReason, evidence)
    );
  }

  private async revokeAllUserSessionsInTransaction(
    transaction: CommonDatabaseTransaction,
    userId: string,
    lifecycleReason: "USER_DISABLED" | "USER_ARCHIVED" | "PASSWORD_CHANGED" | "CREDENTIAL_COMPROMISED",
    evidence: RequestEvidence
  ): Promise<number> {
    await transaction.query("SELECT id FROM common.users WHERE id = $1::uuid FOR UPDATE", [userId]);
    const revoked = await transaction.query<ActiveSessionRow>(
      `UPDATE common.sessions
       SET status = 'REVOKED',
           revoked_at = $2::timestamptz,
           revocation_reason = $3,
           updated_at = $2::timestamptz
       WHERE user_id = $1::uuid AND status = 'ACTIVE'
       RETURNING id::text AS "sessionId", active_organization_id::text AS "organizationId"`,
      [userId, evidence.referenceTime.toISOString(), lifecycleReason]
    );
    for (const session of revoked.rows) {
      await persistSecurityAuditEvent(transaction, {
        id: this.createUuid(),
        organizationId: session.organizationId,
        actorUserId: userId,
        eventName: "auth.session.revoked",
        outcome: "FAILED",
        reasonCode: "SESSION_REVOKED",
        requestId: evidence.requestId,
        correlationId: evidence.correlationId,
        source: evidence.source,
        targetType: "SESSION",
        targetId: session.sessionId,
        occurredAt: evidence.referenceTime
      });
    }
    return revoked.rowCount;
  }

  async establishLocalCredential(
    userId: string,
    loginIdentifier: string,
    password: string,
    blocklist: PasswordBlocklistProvider,
    evidence: RequestEvidence
  ): Promise<string> {
    const normalizedIdentifier = normalizeLoginIdentifier(loginIdentifier);
    if (normalizedIdentifier.length === 0 || countCodePoints(normalizedIdentifier) > 320) {
      throw new TypeError("The normalized login identifier is invalid.");
    }
    const established = await establishPassword(password, blocklist, this.passwordPolicy, this.randomSource);
    const credentialId = this.createUuid();
    await this.database.transaction(async (transaction) => {
      await transaction.query(
        `INSERT INTO common.user_credentials (
           id,
           user_id,
           normalized_login_identifier,
           password_algorithm,
           password_algorithm_version,
           password_salt,
           password_tag,
           password_memory_kib,
           password_passes,
           password_parallelism,
           password_tag_length,
           password_changed_at,
           created_at,
           updated_at
         ) VALUES (
           $1::uuid,
           $2::uuid,
           $3,
           $4,
           $5,
           $6::bytea,
           $7::bytea,
           $8,
           $9,
           $10,
           $11,
           $12::timestamptz,
           $12::timestamptz,
           $12::timestamptz
         )`,
        [
          credentialId,
          userId,
          normalizedIdentifier,
          established.hash.algorithm,
          established.hash.version,
          Buffer.from(established.hash.salt),
          Buffer.from(established.hash.tag),
          established.hash.memoryKiB,
          established.hash.passes,
          established.hash.parallelism,
          established.hash.tagLength,
          evidence.referenceTime.toISOString()
        ]
      );
    });
    return credentialId;
  }

  async changePassword(
    userId: string,
    password: string,
    blocklist: PasswordBlocklistProvider,
    evidence: RequestEvidence
  ): Promise<void> {
    const established = await establishPassword(password, blocklist, this.passwordPolicy, this.randomSource);
    await this.database.transaction(async (transaction) => {
      const updated = await transaction.query(
        `UPDATE common.user_credentials
         SET password_algorithm = $2,
             password_algorithm_version = $3,
             password_salt = $4::bytea,
             password_tag = $5::bytea,
             password_memory_kib = $6,
             password_passes = $7,
             password_parallelism = $8,
             password_tag_length = $9,
             password_changed_at = $10::timestamptz,
             version = version + 1,
             updated_at = $10::timestamptz
         WHERE user_id = $1::uuid
         RETURNING id`,
        [
          userId,
          established.hash.algorithm,
          established.hash.version,
          Buffer.from(established.hash.salt),
          Buffer.from(established.hash.tag),
          established.hash.memoryKiB,
          established.hash.passes,
          established.hash.parallelism,
          established.hash.tagLength,
          evidence.referenceTime.toISOString()
        ]
      );
      if (updated.rowCount !== 1) throw new CommonAuthenticationError(404, "RESOURCE_NOT_FOUND", "The credential was not found.");
      await this.revokeAllUserSessionsInTransaction(transaction, userId, "PASSWORD_CHANGED", evidence);
    });
  }
}

export const sourceForChannel = (channel: "WEB" | "MOBILE" | "API" | "SYSTEM"): SecurityAuditSource => channel;
