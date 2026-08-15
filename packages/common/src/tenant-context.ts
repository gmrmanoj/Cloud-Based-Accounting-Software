import { createHash } from "node:crypto";
import type {
  AuthenticatedPrincipal,
  CorrelationId,
  RequestId,
  SecurityAuditEventName,
  SecurityAuditOutcome,
  SecurityAuditSource
} from "../../contracts/src/common-api.ts";

export interface DatabaseQueryResult<Row extends Record<string, unknown>> {
  rows: Row[];
  rowCount: number;
}

export interface CommonDatabaseTransaction {
  query<Row extends Record<string, unknown>>(
    statement: string,
    parameters?: readonly unknown[]
  ): Promise<DatabaseQueryResult<Row>>;
}

export interface CommonDatabase extends CommonDatabaseTransaction {
  transaction<Result>(operation: (transaction: CommonDatabaseTransaction) => Promise<Result>): Promise<Result>;
}

export interface RequestEvidence {
  requestId: RequestId;
  correlationId: CorrelationId;
  referenceTime: Date;
  source: SecurityAuditSource;
}

export interface TenantContext {
  authenticatedUserId: string;
  sessionId: string;
  activeOrganizationId: string;
  actingMembershipId: string;
  requestId: RequestId;
  correlationId: CorrelationId;
  referenceTime: Date;
}

export interface ResolvedSessionContext {
  sessionId: string;
  userId: string;
  userDisplayName: string;
  userStatus: string;
  authenticatedAt: Date;
  issuedAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
  activeOrganizationId: string | null;
  activeMembershipId: string | null;
  activeOrganizationSelectedAt: Date | null;
  activeOrganizationStatus: string | null;
  activeMembershipStatus: string | null;
}

export type CommonAuthenticationErrorCode =
  | "AUTHENTICATION_REQUIRED"
  | "INVALID_CREDENTIALS"
  | "SESSION_EXPIRED"
  | "SESSION_REVOKED"
  | "USER_INACTIVE"
  | "ACTIVE_ORGANIZATION_REQUIRED"
  | "ORGANIZATION_INACTIVE"
  | "MEMBERSHIP_INACTIVE"
  | "RESOURCE_NOT_FOUND"
  | "STATE_CONFLICT"
  | "RATE_LIMITED";

export class CommonAuthenticationError extends Error {
  readonly status: 401 | 403 | 404 | 409 | 429;
  readonly code: CommonAuthenticationErrorCode;
  readonly retryAfterSeconds?: number;

  constructor(
    status: 401 | 403 | 404 | 409 | 429,
    code: CommonAuthenticationErrorCode,
    message: string,
    retryAfterSeconds?: number
  ) {
    super(message);
    this.name = "CommonAuthenticationError";
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface PersistedSecurityAuditEvent {
  id: string;
  organizationId: string | null;
  actorUserId: string | null;
  actorMembershipOrganizationId?: string | null;
  actorMembershipId?: string | null;
  eventName: SecurityAuditEventName;
  outcome: SecurityAuditOutcome;
  reasonCode: string;
  requestId: RequestId;
  correlationId: CorrelationId;
  source: SecurityAuditSource;
  targetType: "USER" | "SESSION" | "ORGANIZATION" | "MEMBERSHIP";
  targetId: string | null;
  occurredAt: Date;
}

interface SessionContextRow extends Record<string, unknown> {
  sessionId: string;
  userId: string;
  sessionStatus: string;
  authenticatedAt: Date;
  issuedAt: Date;
  lastSeenAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
  activeOrganizationId: string | null;
  activeMembershipId: string | null;
  activeOrganizationSelectedAt: Date | null;
  userDisplayName: string;
  userStatus: string;
  organizationStatus: string | null;
  membershipStatus: string | null;
}

interface MembershipRow extends Record<string, unknown> {
  membershipId: string;
  organizationId: string;
  organizationCode: string;
  organizationDisplayName: string;
  joinedOn: string;
}

const asDate = (value: unknown, field: string): Date => {
  const date = value instanceof Date ? value : new Date(String(value));
  if (!Number.isFinite(date.getTime())) throw new Error(`Database returned an invalid ${field} timestamp.`);
  return date;
};

const asNullableDate = (value: unknown, field: string): Date | null =>
  value === null || value === undefined ? null : asDate(value, field);

const mapSessionRow = (row: SessionContextRow): ResolvedSessionContext => ({
  sessionId: String(row.sessionId),
  userId: String(row.userId),
  userDisplayName: String(row.userDisplayName),
  userStatus: String(row.userStatus),
  authenticatedAt: asDate(row.authenticatedAt, "authenticatedAt"),
  issuedAt: asDate(row.issuedAt, "issuedAt"),
  idleExpiresAt: asDate(row.idleExpiresAt, "idleExpiresAt"),
  absoluteExpiresAt: asDate(row.absoluteExpiresAt, "absoluteExpiresAt"),
  activeOrganizationId: row.activeOrganizationId === null ? null : String(row.activeOrganizationId),
  activeMembershipId: row.activeMembershipId === null ? null : String(row.activeMembershipId),
  activeOrganizationSelectedAt: asNullableDate(
    row.activeOrganizationSelectedAt,
    "activeOrganizationSelectedAt"
  ),
  activeOrganizationStatus: row.organizationStatus === null ? null : String(row.organizationStatus),
  activeMembershipStatus: row.membershipStatus === null ? null : String(row.membershipStatus)
});

export const digestSessionToken = (token: Uint8Array | string): Buffer =>
  createHash("sha256").update(token).digest();

export const persistSecurityAuditEvent = async (
  transaction: CommonDatabaseTransaction,
  event: PersistedSecurityAuditEvent
): Promise<void> => {
  const databaseOutcome = event.outcome === "SUCCEEDED"
    ? "SUCCESS"
    : event.outcome === "FAILED"
      ? "FAILURE"
      : "DENIED";
  await transaction.query(
    `INSERT INTO common.audit_events (
       id,
       organization_id,
       actor_user_id,
       actor_membership_organization_id,
       actor_membership_id,
       action,
       outcome,
       correlation_id,
       request_id,
       reason_code,
       source,
       target_domain,
       target_type,
       target_id,
       change_summary,
       source_metadata,
       occurred_at
     ) VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::uuid,
       $5::uuid,
       $6,
       $7,
       $8,
       $9,
       $10,
       $11,
       'COMMON',
       $12,
       $13::uuid,
       '{}'::jsonb,
       '{}'::jsonb,
       $14::timestamptz
     )`,
    [
      event.id,
      event.organizationId,
      event.actorUserId,
      event.actorMembershipOrganizationId ?? null,
      event.actorMembershipId ?? null,
      event.eventName,
      databaseOutcome,
      event.correlationId,
      event.requestId,
      event.reasonCode,
      event.source,
      event.targetType.toLowerCase(),
      event.targetId,
      event.occurredAt.toISOString()
    ]
  );
};

export const resolveSessionContext = async (
  transaction: CommonDatabaseTransaction,
  tokenDigest: Uint8Array,
  evidence: RequestEvidence,
  createUuid: () => string,
  requireActiveOrganization: boolean,
  auditInactiveOrganizationSelection = false
): Promise<ResolvedSessionContext> => {
  if (!(evidence.referenceTime instanceof Date) || !Number.isFinite(evidence.referenceTime.getTime())) {
    throw new TypeError("An explicit valid server reference time is required.");
  }
  const result = await transaction.query<SessionContextRow>(
    `SELECT
       session_record.id::text AS "sessionId",
       session_record.user_id::text AS "userId",
       session_record.status AS "sessionStatus",
       session_record.authenticated_at AS "authenticatedAt",
       session_record.issued_at AS "issuedAt",
       session_record.last_seen_at AS "lastSeenAt",
       session_record.idle_expires_at AS "idleExpiresAt",
       session_record.absolute_expires_at AS "absoluteExpiresAt",
       session_record.active_organization_id::text AS "activeOrganizationId",
       session_record.active_membership_id::text AS "activeMembershipId",
       session_record.active_organization_selected_at AS "activeOrganizationSelectedAt",
       user_record.display_name AS "userDisplayName",
       user_record.status AS "userStatus",
       NULL::text AS "organizationStatus",
       NULL::text AS "membershipStatus"
     FROM common.sessions AS session_record
     JOIN common.users AS user_record
       ON user_record.id = session_record.user_id
     WHERE session_record.token_digest = $1::bytea
     FOR UPDATE OF session_record`,
    [Buffer.from(tokenDigest)]
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new CommonAuthenticationError(401, "AUTHENTICATION_REQUIRED", "Authentication is required.");
  }
  const session = mapSessionRow(row);
  if (row.sessionStatus === "REVOKED") {
    throw new CommonAuthenticationError(401, "SESSION_REVOKED", "The session is no longer active.");
  }
  if (row.sessionStatus === "EXPIRED") {
    throw new CommonAuthenticationError(401, "SESSION_EXPIRED", "The session has expired.");
  }
  if (row.sessionStatus !== "ACTIVE") {
    throw new CommonAuthenticationError(401, "AUTHENTICATION_REQUIRED", "Authentication is required.");
  }

  if (
    evidence.referenceTime.getTime() >= session.idleExpiresAt.getTime() ||
    evidence.referenceTime.getTime() >= session.absoluteExpiresAt.getTime()
  ) {
    const expired = await transaction.query(
      `UPDATE common.sessions
       SET status = 'EXPIRED', updated_at = $2::timestamptz
       WHERE id = $1::uuid AND status = 'ACTIVE'`,
      [session.sessionId, evidence.referenceTime.toISOString()]
    );
    if (expired.rowCount === 1) {
      await persistSecurityAuditEvent(transaction, {
        id: createUuid(),
        organizationId: session.activeOrganizationId,
        actorUserId: session.userId,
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
    throw new CommonAuthenticationError(401, "SESSION_EXPIRED", "The session has expired.");
  }

  if (session.userStatus !== "ACTIVE") {
    if (auditInactiveOrganizationSelection) {
      await persistSecurityAuditEvent(transaction, {
        id: createUuid(),
        organizationId: null,
        actorUserId: session.userId,
        eventName: "organization.context.selection_denied",
        outcome: "DENIED",
        reasonCode: "USER_INACTIVE",
        requestId: evidence.requestId,
        correlationId: evidence.correlationId,
        source: evidence.source,
        targetType: "ORGANIZATION",
        targetId: null,
        occurredAt: evidence.referenceTime
      });
    }
    throw new CommonAuthenticationError(403, "USER_INACTIVE", "The authenticated user is inactive.");
  }
  if (session.activeOrganizationId !== null) {
    const activeContext = await transaction.query<{
      organizationStatus: string;
      membershipStatus: string | null;
    } & Record<string, unknown>>(
      `SELECT
         organization_record.status AS "organizationStatus",
         membership_record.status AS "membershipStatus"
       FROM common.organizations AS organization_record
       LEFT JOIN common.memberships AS membership_record
         ON membership_record.organization_id = organization_record.id
        AND membership_record.id = $2::uuid
        AND membership_record.user_id = $3::uuid
       WHERE organization_record.id = $1::uuid`,
      [session.activeOrganizationId, session.activeMembershipId, session.userId]
    );
    session.activeOrganizationStatus = activeContext.rows[0]?.organizationStatus ?? null;
    session.activeMembershipStatus = activeContext.rows[0]?.membershipStatus ?? null;
    if (session.activeOrganizationStatus !== "ACTIVE") {
      throw new CommonAuthenticationError(403, "ORGANIZATION_INACTIVE", "The active organization is inactive.");
    }
    if (session.activeMembershipStatus !== "ACTIVE") {
      await persistSecurityAuditEvent(transaction, {
        id: createUuid(),
        organizationId: session.activeOrganizationId,
        actorUserId: session.userId,
        actorMembershipOrganizationId: session.activeOrganizationId,
        actorMembershipId: session.activeMembershipId,
        eventName: "organization.membership.access_denied",
        outcome: "DENIED",
        reasonCode: "MEMBERSHIP_INACTIVE",
        requestId: evidence.requestId,
        correlationId: evidence.correlationId,
        source: evidence.source,
        targetType: "MEMBERSHIP",
        targetId: session.activeMembershipId,
        occurredAt: evidence.referenceTime
      });
      throw new CommonAuthenticationError(403, "MEMBERSHIP_INACTIVE", "The active membership is inactive.");
    }
  } else if (requireActiveOrganization) {
    await persistSecurityAuditEvent(transaction, {
      id: createUuid(),
      organizationId: null,
      actorUserId: session.userId,
      eventName: "organization.membership.access_denied",
      outcome: "DENIED",
      reasonCode: "ACTIVE_ORGANIZATION_REQUIRED",
      requestId: evidence.requestId,
      correlationId: evidence.correlationId,
      source: evidence.source,
      targetType: "MEMBERSHIP",
      targetId: null,
      occurredAt: evidence.referenceTime
    });
    throw new CommonAuthenticationError(
      403,
      "ACTIVE_ORGANIZATION_REQUIRED",
      "An active organization must be selected."
    );
  }

  const nextIdleExpiry = new Date(Math.min(
    evidence.referenceTime.getTime() + 30 * 60 * 1_000,
    session.absoluteExpiresAt.getTime()
  ));
  await transaction.query(
    `UPDATE common.sessions
     SET last_seen_at = GREATEST(last_seen_at, $2::timestamptz),
         idle_expires_at = GREATEST(
           last_seen_at + INTERVAL '1 microsecond',
           LEAST($3::timestamptz, absolute_expires_at)
         ),
         updated_at = GREATEST(updated_at, $2::timestamptz)
     WHERE id = $1::uuid AND status = 'ACTIVE'`,
    [session.sessionId, evidence.referenceTime.toISOString(), nextIdleExpiry.toISOString()]
  );
  session.idleExpiresAt = nextIdleExpiry;
  return session;
};

export const listEligibleMemberships = async (
  transaction: CommonDatabaseTransaction,
  userId: string
): Promise<AuthenticatedPrincipal["eligibleMemberships"]> => {
  const result = await transaction.query<MembershipRow>(
    `SELECT
       membership_record.id::text AS "membershipId",
       organization_record.id::text AS "organizationId",
       organization_record.code AS "organizationCode",
       organization_record.display_name AS "organizationDisplayName",
       membership_record.joined_on::text AS "joinedOn"
     FROM common.memberships AS membership_record
     JOIN common.organizations AS organization_record
       ON organization_record.id = membership_record.organization_id
     JOIN common.users AS user_record
       ON user_record.id = membership_record.user_id
     WHERE membership_record.user_id = $1::uuid
       AND membership_record.status = 'ACTIVE'
       AND membership_record.ended_on IS NULL
       AND organization_record.status = 'ACTIVE'
       AND user_record.status = 'ACTIVE'
     ORDER BY organization_record.code, membership_record.id`,
    [userId]
  );
  return result.rows.map((row) => ({
    id: String(row.membershipId),
    organization: {
      id: String(row.organizationId),
      code: String(row.organizationCode),
      displayName: String(row.organizationDisplayName),
      status: "ACTIVE"
    },
    status: "ACTIVE",
    joinedOn: String(row.joinedOn)
  }));
};

export const toTenantContext = (
  session: ResolvedSessionContext,
  evidence: RequestEvidence
): TenantContext => {
  if (session.activeOrganizationId === null || session.activeMembershipId === null) {
    throw new CommonAuthenticationError(
      403,
      "ACTIVE_ORGANIZATION_REQUIRED",
      "An active organization must be selected."
    );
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
};

export const requireTenantResource = async <Row extends Record<string, unknown>>(
  transaction: CommonDatabaseTransaction,
  context: TenantContext,
  statement: string,
  parameters: readonly unknown[] = []
): Promise<Row> => {
  const result = await transaction.query<Row>(statement, [context.activeOrganizationId, ...parameters]);
  const row = result.rows[0];
  if (row === undefined) {
    throw new CommonAuthenticationError(404, "RESOURCE_NOT_FOUND", "The resource was not found.");
  }
  return row;
};
