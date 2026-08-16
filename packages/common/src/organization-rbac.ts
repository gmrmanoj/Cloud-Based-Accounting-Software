import { randomBytes, randomUUID } from "node:crypto";
import type {
  CommonPermissionKey,
  MembershipAdministrationView,
  MembershipPatchRequest,
  MembershipRoleMutationRequest,
  MembershipStatusRequest,
  OrganizationAdministrationView,
  OrganizationPatchRequest,
  OrganizationStatusRequest,
  OwnershipTransferRequest,
  PermissionCatalogueEntry,
  RoleAdministrationView,
  RoleCreateRequest,
  RolePatchRequest,
  RolePermissionMutationRequest,
  RoleStatusRequest,
  SafeAdministrationAuditMetadata,
  StaffAdministrationView,
  StaffCreateRequest,
  StaffPatchRequest,
  StaffStatusRequest
} from "../../contracts/src/common-api.ts";
import {
  COMMON_PERMISSION_CATALOGUE,
  PROTECTED_ROLE_KEYS,
  PROTECTED_ROLE_PERMISSION_MAPPINGS
} from "../../contracts/src/common-api.ts";
import { isPermissionKey, isUuid } from "../../contracts/src/common-api-validation.ts";
import {
  DEFAULT_ARGON2ID_POLICY,
  establishPassword,
  normalizeLoginIdentifier,
  type Argon2idPolicy,
  type PasswordBlocklistProvider
} from "./authentication.ts";
import {
  persistSecurityAuditEvent,
  type CommonDatabase,
  type CommonDatabaseTransaction,
  type RequestEvidence,
  type TenantContext
} from "./tenant-context.ts";

export type AuthorizationScopeCandidate =
  | { kind: "ORGANIZATION" }
  | { kind: "CLIENT"; clientOrganizationId: string }
  | { kind: "BRANCH"; clientOrganizationId: string; branchId: string };

export interface AuthorizationEvaluationRequest {
  context: TenantContext;
  permissionKey: string;
  referenceTime: Date;
  scope?: AuthorizationScopeCandidate;
  transaction?: CommonDatabaseTransaction;
}

export interface AuthorizationDecision {
  allowed: true;
  permissionKey: string;
  organizationId: string;
  membershipId: string;
}

export type CommonAdministrationErrorCode = "RESOURCE_NOT_FOUND" | "STATE_CONFLICT" | "VALIDATION_FAILED";

export class CommonAdministrationError extends Error {
  readonly status: 404 | 409 | 422;
  readonly code: CommonAdministrationErrorCode;
  readonly audited: boolean;

  constructor(
    status: 404 | 409 | 422,
    code: CommonAdministrationErrorCode,
    message: string,
    audited = false
  ) {
    super(message);
    this.name = "CommonAdministrationError";
    this.status = status;
    this.code = code;
    this.audited = audited;
  }
}

interface ServiceOptions {
  database: CommonDatabase;
  createUuid?: () => string;
  randomSource?: (size: number) => Uint8Array;
  passwordPolicy?: Argon2idPolicy;
}

interface VersionedRow extends Record<string, unknown> {
  id: string;
  version: string | number;
  createdAt: Date;
  updatedAt: Date;
}

interface OrganizationRow extends VersionedRow {
  code: string;
  legalName: string;
  displayName: string;
  timezone: string;
  defaultCurrency: string;
  status: string;
}

interface MembershipRow extends VersionedRow {
  organizationId: string;
  userId: string;
  status: string;
  joinedOn: string;
  endedOn: string | null;
  administrativeReference: string | null;
}

interface StaffRow extends VersionedRow {
  organizationId: string;
  membershipId: string;
  staffCode: string;
  jobTitle: string | null;
  status: string;
}

interface RoleRow extends VersionedRow {
  organizationId: string;
  roleKey: string;
  displayName: string;
  status: string;
  isBuiltin: boolean;
}

interface SessionRevocationRow extends Record<string, unknown> {
  sessionId: string;
  userId: string;
  organizationId: string | null;
}

interface BootstrapIdentifiers {
  ownerRoleId: string;
  administratorRoleId: string;
}

export interface TrustedGlobalUserCreateRequest {
  identityProvider: string;
  identitySubject: string;
  displayName: string;
  evidence: RequestEvidence;
}

export interface TrustedCredentialEstablishmentRequest {
  userId: string;
  expectedUserVersion: number;
  loginIdentifier: string;
  password: string;
  blocklist: PasswordBlocklistProvider;
  evidence: RequestEvidence;
}

export interface TrustedGlobalUserStatusRequest {
  userId: string;
  expectedVersion: number;
  status: "ACTIVE" | "DISABLED" | "ARCHIVED";
  evidence: RequestEvidence;
}

export interface TrustedOrganizationCreateRequest {
  code: string;
  legalName: string;
  displayName: string;
  timezone: string;
  defaultCurrency: string;
  firstOwnerUserId: string;
  expectedFirstOwnerUserVersion: number;
  staffCode: string;
  jobTitle?: string;
  joinedOn: string;
  evidence: RequestEvidence;
}

export interface TrustedMembershipProvisionRequest {
  organizationId: string;
  userId: string;
  expectedOrganizationVersion: number;
  expectedUserVersion: number;
  joinedOn: string;
  administrativeReference?: string;
  evidence: RequestEvidence;
}

export interface TrustedOrganizationBootstrapRequest {
  organizationId: string;
  expectedOrganizationVersion: number;
  firstOwnerMembershipId: string;
  expectedMembershipVersion: number;
  evidence: RequestEvidence;
}

export interface TrustedOrganizationReactivationRequest {
  organizationId: string;
  expectedOrganizationVersion: number;
  actorUserId: string;
  evidence: RequestEvidence;
}

const ADMINISTRATION_EVENT_NAMES = new Set([
  "user.created",
  "user.credential.established",
  "user.status.changed",
  "organization.created",
  "organization.updated",
  "organization.status.changed",
  "organization.reactivated",
  "membership.provisioned",
  "membership.updated",
  "membership.status.changed",
  "staff.created",
  "staff.updated",
  "staff.status.changed",
  "role.created",
  "role.updated",
  "role.status.changed",
  "role.permission.assigned",
  "role.permission.removed",
  "role.assignment.assigned",
  "role.assignment.removed",
  "organization.owner.bootstrapped",
  "organization.owner.transferred",
  "organization.owner.protection_denied",
  "authorization.permission.denied",
  "administration.mutation.denied"
]);
const STATUS_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const CHANGED_FIELD_PATTERN = /^[a-z][A-Za-z0-9]{0,63}$/;
const ROLE_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const STAFF_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ORGANIZATION_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/;

const date = (value: unknown, field: string): Date => {
  const result = value instanceof Date ? value : new Date(String(value));
  if (!Number.isFinite(result.getTime())) throw new Error(`Database returned an invalid ${field}.`);
  return result;
};

const version = (value: unknown): number => {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 1) throw new Error("Database returned an invalid version.");
  return result;
};

const explicitReferenceTime = (value: Date): Date => {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError("An explicit valid reference time is required.");
  }
  return value;
};

const positiveVersion = (value: number, field: string): number => {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${field} must be a positive integer.`);
  return value;
};

const opaqueId = (value: string, field: string): string => {
  if (!isUuid(value)) throw new TypeError(`${field} must be a canonical opaque UUID.`);
  return value;
};

const boundedText = (value: string, field: string, maximum: number): string => {
  if (typeof value !== "string" || value.trim() !== value || value.length === 0 || [...value].length > maximum) {
    throw new TypeError(`${field} must be trimmed, non-empty and at most ${maximum} characters.`);
  }
  return value;
};

const invalidAdministrativeReference = (): CommonAdministrationError =>
  new CommonAdministrationError(
    422,
    "VALIDATION_FAILED",
    "administrativeReference must be null or an unpadded non-empty string of at most 128 characters."
  );

const canonicalAdministrativeReference = (value: string | null): string | null => {
  if (
    value !== null &&
    (
      typeof value !== "string" ||
      value.trim() !== value ||
      value.length === 0 ||
      [...value].length > 128
    )
  ) throw invalidAdministrativeReference();
  return value;
};

const optionalCanonicalAdministrativeReference = (value: string | undefined): string | undefined => {
  if (value !== undefined) canonicalAdministrativeReference(value);
  return value;
};

type KnownWp002UniqueConstraint = "staff_profiles_code_key" | "roles_business_key";

const isKnownUniqueConflict = (error: unknown, constraint: KnownWp002UniqueConstraint): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  error.code === "23505" &&
  "constraint" in error &&
  error.constraint === constraint;

const mapOrganization = (row: OrganizationRow): OrganizationAdministrationView => ({
  id: String(row.id),
  code: String(row.code),
  legalName: String(row.legalName),
  displayName: String(row.displayName),
  timezone: String(row.timezone),
  defaultCurrency: String(row.defaultCurrency),
  status: row.status as OrganizationAdministrationView["status"],
  version: version(row.version),
  createdAt: date(row.createdAt, "organization createdAt").toISOString(),
  updatedAt: date(row.updatedAt, "organization updatedAt").toISOString()
});

const mapMembership = (row: MembershipRow): MembershipAdministrationView => ({
  id: String(row.id),
  organizationId: String(row.organizationId),
  userId: String(row.userId),
  status: row.status as MembershipAdministrationView["status"],
  joinedOn: String(row.joinedOn),
  endedOn: row.endedOn === null ? null : String(row.endedOn),
  administrativeReference: row.administrativeReference === null ? null : String(row.administrativeReference),
  version: version(row.version),
  createdAt: date(row.createdAt, "membership createdAt").toISOString(),
  updatedAt: date(row.updatedAt, "membership updatedAt").toISOString()
});

const mapStaff = (row: StaffRow): StaffAdministrationView => ({
  id: String(row.id),
  organizationId: String(row.organizationId),
  membershipId: String(row.membershipId),
  staffCode: String(row.staffCode),
  jobTitle: row.jobTitle === null ? null : String(row.jobTitle),
  status: row.status as StaffAdministrationView["status"],
  version: version(row.version),
  createdAt: date(row.createdAt, "staff createdAt").toISOString(),
  updatedAt: date(row.updatedAt, "staff updatedAt").toISOString()
});

const mapRole = (row: RoleRow, permissionKeys: CommonPermissionKey[]): RoleAdministrationView => ({
  id: String(row.id),
  organizationId: String(row.organizationId),
  roleKey: String(row.roleKey),
  displayName: String(row.displayName),
  status: row.status as RoleAdministrationView["status"],
  protected: Boolean(row.isBuiltin),
  permissionKeys,
  version: version(row.version),
  createdAt: date(row.createdAt, "role createdAt").toISOString(),
  updatedAt: date(row.updatedAt, "role updatedAt").toISOString()
});

const organizationColumns = `
  organization_record.id::text AS id,
  organization_record.code,
  organization_record.legal_name AS "legalName",
  organization_record.display_name AS "displayName",
  organization_record.timezone,
  organization_record.default_currency AS "defaultCurrency",
  organization_record.status,
  organization_record.version,
  organization_record.created_at AS "createdAt",
  organization_record.updated_at AS "updatedAt"`;

const membershipColumns = `
  membership_record.id::text AS id,
  membership_record.organization_id::text AS "organizationId",
  membership_record.user_id::text AS "userId",
  membership_record.status,
  membership_record.joined_on::text AS "joinedOn",
  membership_record.ended_on::text AS "endedOn",
  membership_record.administrative_reference AS "administrativeReference",
  membership_record.version,
  membership_record.created_at AS "createdAt",
  membership_record.updated_at AS "updatedAt"`;

const staffColumns = `
  staff_record.id::text AS id,
  staff_record.organization_id::text AS "organizationId",
  staff_record.membership_id::text AS "membershipId",
  staff_record.staff_code AS "staffCode",
  staff_record.job_title AS "jobTitle",
  staff_record.employment_status AS status,
  staff_record.version,
  staff_record.created_at AS "createdAt",
  staff_record.updated_at AS "updatedAt"`;

const roleColumns = `
  role_record.id::text AS id,
  role_record.organization_id::text AS "organizationId",
  role_record.role_key AS "roleKey",
  role_record.display_name AS "displayName",
  role_record.status,
  role_record.is_builtin AS "isBuiltin",
  role_record.version,
  role_record.created_at AS "createdAt",
  role_record.updated_at AS "updatedAt"`;

export class CommonOrganizationRbacService {
  private readonly database: CommonDatabase;
  private readonly createUuid: () => string;
  private readonly randomSource: (size: number) => Uint8Array;
  private readonly passwordPolicy: Argon2idPolicy;

  constructor(options: ServiceOptions) {
    this.database = options.database;
    this.createUuid = options.createUuid ?? randomUUID;
    this.randomSource = options.randomSource ?? randomBytes;
    this.passwordPolicy = options.passwordPolicy ?? DEFAULT_ARGON2ID_POLICY;
  }

  private async execute<Result>(
    operation: (transaction: CommonDatabaseTransaction) => Promise<Result>
  ): Promise<Result> {
    const outcome = await this.database.transaction(async (transaction) => {
      try {
        return { succeeded: true as const, value: await operation(transaction) };
      } catch (error) {
        if (error instanceof CommonAdministrationError && error.audited) {
          return { succeeded: false as const, error };
        }
        throw error;
      }
    });
    if (!outcome.succeeded) throw outcome.error;
    return outcome.value;
  }

  private async lockOrganization(
    transaction: CommonDatabaseTransaction,
    organizationId: string,
    shared = false
  ): Promise<void> {
    await transaction.query(
      `SELECT ${shared ? "pg_advisory_xact_lock_shared" : "pg_advisory_xact_lock"}(
         hashtextextended('wp002:organization:' || $1::text, 0)
       )`,
      [organizationId]
    );
  }

  private async lockOrganizationCode(
    transaction: CommonDatabaseTransaction,
    organizationCode: string
  ): Promise<void> {
    await transaction.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('wp002:organization-code:' || $1::text, 0))",
      [organizationCode]
    );
  }

  private async translateKnownUniqueConflict<Result>(
    transaction: CommonDatabaseTransaction,
    constraint: KnownWp002UniqueConstraint,
    operation: () => Promise<Result>,
    conflict: () => Promise<never>
  ): Promise<Result> {
    await transaction.query("SAVEPOINT wp002_known_unique_conflict");
    try {
      const result = await operation();
      await transaction.query("RELEASE SAVEPOINT wp002_known_unique_conflict");
      return result;
    } catch (error) {
      if (!isKnownUniqueConflict(error, constraint)) throw error;
      await transaction.query("ROLLBACK TO SAVEPOINT wp002_known_unique_conflict");
      await transaction.query("RELEASE SAVEPOINT wp002_known_unique_conflict");
      return conflict();
    }
  }

  private safeMetadata(metadata: SafeAdministrationAuditMetadata = {}): SafeAdministrationAuditMetadata {
    const allowed = new Set(["changedFields", "fromStatus", "toStatus", "expectedVersion", "newVersion", "relatedIds"]);
    if (Object.keys(metadata).some((key) => !allowed.has(key))) throw new TypeError("Unsafe administration audit metadata key.");
    if (metadata.changedFields?.some((field) => !CHANGED_FIELD_PATTERN.test(field))) throw new TypeError("Unsafe changed field name.");
    if (metadata.fromStatus !== undefined && !STATUS_PATTERN.test(metadata.fromStatus)) throw new TypeError("Unsafe source status.");
    if (metadata.toStatus !== undefined && !STATUS_PATTERN.test(metadata.toStatus)) throw new TypeError("Unsafe target status.");
    if (metadata.expectedVersion !== undefined) positiveVersion(metadata.expectedVersion, "expectedVersion");
    if (metadata.newVersion !== undefined) positiveVersion(metadata.newVersion, "newVersion");
    metadata.relatedIds?.forEach((id) => opaqueId(id, "relatedId"));
    return metadata;
  }

  private async audit(
    transaction: CommonDatabaseTransaction,
    context: TenantContext | null,
    evidence: RequestEvidence,
    event: {
      eventName: string;
      organizationId: string | null;
      actorUserId?: string | null;
      actorMembershipId?: string | null;
      outcome?: "SUCCESS" | "DENIED";
      reasonCode: string;
      targetType: "user" | "organization" | "membership" | "staff" | "role" | "authorization";
      targetId?: string | null;
      metadata?: SafeAdministrationAuditMetadata;
    }
  ): Promise<void> {
    if (!ADMINISTRATION_EVENT_NAMES.has(event.eventName)) throw new TypeError("Unknown administration audit event.");
    const actorUserId = event.actorUserId === undefined ? context?.authenticatedUserId ?? null : event.actorUserId;
    const actorMembershipId = event.actorMembershipId === undefined ? context?.actingMembershipId ?? null : event.actorMembershipId;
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
         $14::jsonb,
         '{}'::jsonb,
         $15::timestamptz
       )`,
      [
        this.createUuid(),
        event.organizationId,
        actorUserId,
        event.organizationId === null || actorMembershipId === null ? null : event.organizationId,
        actorMembershipId,
        event.eventName,
        event.outcome ?? "SUCCESS",
        evidence.correlationId,
        evidence.requestId,
        event.reasonCode,
        evidence.source,
        event.targetType,
        event.targetId ?? null,
        JSON.stringify(this.safeMetadata(event.metadata)),
        explicitReferenceTime(evidence.referenceTime).toISOString()
      ]
    );
  }

  private async deny(
    transaction: CommonDatabaseTransaction,
    context: TenantContext | null,
    evidence: RequestEvidence,
    error: CommonAdministrationError,
    eventName: "authorization.permission.denied" | "organization.owner.protection_denied" | "administration.mutation.denied",
    targetType: "user" | "organization" | "membership" | "staff" | "role" | "authorization",
    targetId?: string,
    organizationId = context?.activeOrganizationId ?? null,
    metadata: SafeAdministrationAuditMetadata = {}
  ): Promise<never> {
    await this.audit(transaction, context, evidence, {
      eventName,
      organizationId,
      outcome: "DENIED",
      reasonCode: error.code,
      targetType,
      targetId,
      metadata
    });
    throw new CommonAdministrationError(error.status, error.code, error.message, true);
  }

  private notFound(): CommonAdministrationError {
    return new CommonAdministrationError(404, "RESOURCE_NOT_FOUND", "The resource was not found.");
  }

  private conflict(message = "The requested state conflicts with the current state."): CommonAdministrationError {
    return new CommonAdministrationError(409, "STATE_CONFLICT", message);
  }

  private validateTenantCandidate(_context: TenantContext, organizationId: string): void {
    opaqueId(organizationId, "organizationId");
  }

  private async executeTenant<Result>(
    context: TenantContext,
    organizationId: string,
    operation: (transaction: CommonDatabaseTransaction) => Promise<Result>
  ): Promise<Result> {
    return this.execute(async (transaction) => {
      if (organizationId !== context.activeOrganizationId) {
        await this.deny(
          transaction,
          context,
          { ...context, source: "WEB" },
          this.notFound(),
          "authorization.permission.denied",
          "authorization"
        );
      }
      return operation(transaction);
    });
  }

  private async evaluateScope(
    transaction: CommonDatabaseTransaction,
    context: TenantContext,
    scope: AuthorizationScopeCandidate | undefined,
    referenceTime: Date
  ): Promise<boolean> {
    if (scope === undefined || scope.kind === "ORGANIZATION") return true;
    opaqueId(scope.clientOrganizationId, "clientOrganizationId");
    if (scope.kind === "BRANCH") opaqueId(scope.branchId, "branchId");
    const result = await transaction.query(
      `SELECT 1
       FROM common.access_grants AS grant_record
       JOIN common.organization_relationships AS relationship_record
         ON relationship_record.organization_id = grant_record.organization_id
        AND relationship_record.related_organization_id = grant_record.client_organization_id
        AND relationship_record.id = grant_record.organization_relationship_id
       JOIN common.organizations AS client_record
         ON client_record.id = grant_record.client_organization_id
       LEFT JOIN common.branches AS branch_record
         ON branch_record.organization_id = grant_record.client_organization_id
        AND branch_record.id = $4::uuid
       WHERE grant_record.organization_id = $1::uuid
         AND grant_record.membership_id = $2::uuid
         AND grant_record.client_organization_id = $3::uuid
         AND grant_record.status = 'ACTIVE'
         AND grant_record.domain_scope IN ('COMMON', 'ALL')
         AND relationship_record.status = 'ACTIVE'
         AND client_record.status = 'ACTIVE'
         AND grant_record.effective_from <= $5::date
         AND (grant_record.effective_to IS NULL OR grant_record.effective_to >= $5::date)
         AND relationship_record.effective_from <= $5::date
         AND (relationship_record.effective_to IS NULL OR relationship_record.effective_to >= $5::date)
         AND (
           ($6 = 'CLIENT' AND grant_record.scope_type = 'ORGANIZATION' AND $4::uuid IS NULL)
           OR (
             $6 = 'BRANCH'
             AND grant_record.scope_type = 'BRANCH'
             AND grant_record.branch_id = $4::uuid
             AND branch_record.status = 'ACTIVE'
           )
         )
       LIMIT 1`,
      [
        context.activeOrganizationId,
        context.actingMembershipId,
        scope.clientOrganizationId,
        scope.kind === "BRANCH" ? scope.branchId : null,
        referenceTime.toISOString().slice(0, 10),
        scope.kind
      ]
    );
    return result.rowCount === 1;
  }

  private async requirePermission(
    transaction: CommonDatabaseTransaction,
    context: TenantContext,
    permissionKey: string,
    referenceTime: Date,
    scope?: AuthorizationScopeCandidate
  ): Promise<AuthorizationDecision> {
    explicitReferenceTime(referenceTime);
    if (!isPermissionKey(permissionKey)) throw new TypeError("permissionKey must use the canonical three-part format.");
    await this.lockOrganization(transaction, context.activeOrganizationId, true);
    const authority = await transaction.query(
      `SELECT 1
       FROM common.sessions AS session_record
       JOIN common.users AS user_record
         ON user_record.id = session_record.user_id
       JOIN common.organizations AS organization_record
         ON organization_record.id = session_record.active_organization_id
       JOIN common.memberships AS membership_record
         ON membership_record.organization_id = organization_record.id
        AND membership_record.id = session_record.active_membership_id
        AND membership_record.user_id = session_record.user_id
       JOIN common.staff_profiles AS staff_record
         ON staff_record.organization_id = membership_record.organization_id
        AND staff_record.membership_id = membership_record.id
       JOIN common.membership_roles AS assignment_record
         ON assignment_record.organization_id = membership_record.organization_id
        AND assignment_record.membership_id = membership_record.id
       JOIN common.roles AS role_record
         ON role_record.organization_id = assignment_record.organization_id
        AND role_record.id = assignment_record.role_id
       JOIN common.role_permissions AS mapping_record
         ON mapping_record.organization_id = role_record.organization_id
        AND mapping_record.role_id = role_record.id
       JOIN common.permission_catalog AS permission_record
         ON permission_record.permission_key = mapping_record.permission_key
       WHERE session_record.id = $1::uuid
         AND session_record.user_id = $2::uuid
         AND session_record.active_organization_id = $3::uuid
         AND session_record.active_membership_id = $4::uuid
         AND session_record.status = 'ACTIVE'
         AND session_record.issued_at <= $5::timestamptz
         AND session_record.idle_expires_at > $5::timestamptz
         AND session_record.absolute_expires_at > $5::timestamptz
         AND user_record.status = 'ACTIVE'
         AND organization_record.status = 'ACTIVE'
         AND membership_record.status = 'ACTIVE'
         AND membership_record.ended_on IS NULL
         AND staff_record.employment_status = 'ACTIVE'
         AND role_record.status = 'ACTIVE'
         AND permission_record.status = 'ACTIVE'
         AND permission_record.permission_key = $6
       LIMIT 1`,
      [
        context.sessionId,
        context.authenticatedUserId,
        context.activeOrganizationId,
        context.actingMembershipId,
        referenceTime.toISOString(),
        permissionKey
      ]
    );
    const scopeAllowed = authority.rowCount === 1 && await this.evaluateScope(transaction, context, scope, referenceTime);
    if (!scopeAllowed) {
      await this.deny(
        transaction,
        context,
        {
          requestId: context.requestId,
          correlationId: context.correlationId,
          referenceTime,
          source: "WEB"
        },
        this.notFound(),
        "authorization.permission.denied",
        "authorization"
      );
    }
    return {
      allowed: true,
      permissionKey,
      organizationId: context.activeOrganizationId,
      membershipId: context.actingMembershipId
    };
  }

  async evaluateAuthorization(request: AuthorizationEvaluationRequest): Promise<AuthorizationDecision> {
    if (request.transaction) {
      return this.requirePermission(
        request.transaction,
        request.context,
        request.permissionKey,
        request.referenceTime,
        request.scope
      );
    }
    return this.execute((transaction) => this.requirePermission(
      transaction,
      request.context,
      request.permissionKey,
      request.referenceTime,
      request.scope
    ));
  }

  private async isActiveOwner(
    transaction: CommonDatabaseTransaction,
    organizationId: string,
    membershipId: string
  ): Promise<boolean> {
    const result = await transaction.query(
      `SELECT 1
       FROM common.memberships AS membership_record
       JOIN common.users AS user_record ON user_record.id = membership_record.user_id
       JOIN common.staff_profiles AS staff_record
         ON staff_record.organization_id = membership_record.organization_id
        AND staff_record.membership_id = membership_record.id
       JOIN common.membership_roles AS assignment_record
         ON assignment_record.organization_id = membership_record.organization_id
        AND assignment_record.membership_id = membership_record.id
       JOIN common.roles AS role_record
         ON role_record.organization_id = assignment_record.organization_id
        AND role_record.id = assignment_record.role_id
       WHERE membership_record.organization_id = $1::uuid
         AND membership_record.id = $2::uuid
         AND membership_record.status = 'ACTIVE'
         AND membership_record.ended_on IS NULL
         AND user_record.status = 'ACTIVE'
         AND staff_record.employment_status = 'ACTIVE'
         AND role_record.role_key = 'organization_owner'
         AND role_record.is_builtin = true
         AND role_record.status = 'ACTIVE'
       LIMIT 1`,
      [organizationId, membershipId]
    );
    return result.rowCount === 1;
  }

  private async requireActiveOwner(
    transaction: CommonDatabaseTransaction,
    context: TenantContext,
    evidence: RequestEvidence,
    targetType: "membership" | "role",
    targetId?: string
  ): Promise<void> {
    if (!await this.isActiveOwner(transaction, context.activeOrganizationId, context.actingMembershipId)) {
      await this.deny(transaction, context, evidence, this.notFound(), "administration.mutation.denied", targetType, targetId);
    }
  }

  private async denyMissingMutationTarget(
    transaction: CommonDatabaseTransaction,
    context: TenantContext,
    evidence: RequestEvidence,
    targetType: "membership" | "staff" | "role"
  ): Promise<never> {
    return this.deny(
      transaction,
      context,
      evidence,
      this.notFound(),
      "administration.mutation.denied",
      targetType
    );
  }

  private async requireAuthorityActivationAllowed(
    transaction: CommonDatabaseTransaction,
    context: TenantContext,
    evidence: RequestEvidence,
    membershipId: string
  ): Promise<void> {
    await this.assertProtectedRoleIntegrity(transaction, context.activeOrganizationId);
    const assignedRoles = await transaction.query<{
      isBuiltin: boolean;
      status: string;
    } & Record<string, unknown>>(
      `SELECT role_record.is_builtin AS "isBuiltin", role_record.status
       FROM common.membership_roles AS assignment_record
       JOIN common.roles AS role_record
         ON role_record.organization_id = assignment_record.organization_id
        AND role_record.id = assignment_record.role_id
       WHERE assignment_record.organization_id = $1::uuid
         AND assignment_record.membership_id = $2::uuid
       ORDER BY role_record.id
       FOR UPDATE OF assignment_record, role_record`,
      [context.activeOrganizationId, membershipId]
    );
    const activeAssignedRoles = assignedRoles.rows.filter((role) => role.status === "ACTIVE");
    if (activeAssignedRoles.length === 0) return;
    if (activeAssignedRoles.some((role) => role.isBuiltin)) {
      await this.requireActiveOwner(transaction, context, evidence, "membership", membershipId);
    }
    const actorPermissions = await this.effectivePermissions(
      transaction,
      context.activeOrganizationId,
      context.actingMembershipId
    );
    const targetPermissions = await this.effectivePermissions(
      transaction,
      context.activeOrganizationId,
      membershipId
    );
    if ([...targetPermissions].some((permission) => !actorPermissions.has(permission))) {
      await this.deny(
        transaction,
        context,
        evidence,
        this.notFound(),
        "administration.mutation.denied",
        "membership",
        membershipId
      );
    }
  }

  private async activeOwnerCount(
    transaction: CommonDatabaseTransaction,
    organizationId: string,
    excludedMembershipId?: string,
    excludedUserId?: string
  ): Promise<number> {
    const result = await transaction.query<{ count: string } & Record<string, unknown>>(
      `SELECT count(DISTINCT membership_record.id)::text AS count
       FROM common.memberships AS membership_record
       JOIN common.users AS user_record ON user_record.id = membership_record.user_id
       JOIN common.staff_profiles AS staff_record
         ON staff_record.organization_id = membership_record.organization_id
        AND staff_record.membership_id = membership_record.id
       JOIN common.membership_roles AS assignment_record
         ON assignment_record.organization_id = membership_record.organization_id
        AND assignment_record.membership_id = membership_record.id
       JOIN common.roles AS role_record
         ON role_record.organization_id = assignment_record.organization_id
        AND role_record.id = assignment_record.role_id
       WHERE membership_record.organization_id = $1::uuid
         AND membership_record.status = 'ACTIVE'
         AND membership_record.ended_on IS NULL
         AND user_record.status = 'ACTIVE'
         AND staff_record.employment_status = 'ACTIVE'
         AND role_record.role_key = 'organization_owner'
         AND role_record.is_builtin = true
         AND role_record.status = 'ACTIVE'
         AND ($2::uuid IS NULL OR membership_record.id <> $2::uuid)
         AND ($3::uuid IS NULL OR membership_record.user_id <> $3::uuid)`,
      [organizationId, excludedMembershipId ?? null, excludedUserId ?? null]
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  private async protectOwner(
    transaction: CommonDatabaseTransaction,
    context: TenantContext | null,
    evidence: RequestEvidence,
    organizationId: string,
    membershipId: string,
    targetType: "user" | "membership" | "staff" | "role",
    targetId: string,
    excludedUserId?: string
  ): Promise<void> {
    if (
      await this.isActiveOwner(transaction, organizationId, membershipId) &&
      await this.activeOwnerCount(transaction, organizationId, membershipId, excludedUserId) === 0
    ) {
      await this.deny(
        transaction,
        context,
        evidence,
        this.conflict("The active organization must retain a fully active owner."),
        "organization.owner.protection_denied",
        targetType,
        targetId,
        organizationId
      );
    }
  }

  private async effectivePermissions(
    transaction: CommonDatabaseTransaction,
    organizationId: string,
    membershipId: string
  ): Promise<Set<string>> {
    const result = await transaction.query<{ permissionKey: string } & Record<string, unknown>>(
      `SELECT DISTINCT mapping_record.permission_key AS "permissionKey"
       FROM common.membership_roles AS assignment_record
       JOIN common.roles AS role_record
         ON role_record.organization_id = assignment_record.organization_id
        AND role_record.id = assignment_record.role_id
       JOIN common.role_permissions AS mapping_record
         ON mapping_record.organization_id = role_record.organization_id
        AND mapping_record.role_id = role_record.id
       JOIN common.permission_catalog AS permission_record
         ON permission_record.permission_key = mapping_record.permission_key
       WHERE assignment_record.organization_id = $1::uuid
         AND assignment_record.membership_id = $2::uuid
         AND role_record.status = 'ACTIVE'
         AND permission_record.status = 'ACTIVE'`,
      [organizationId, membershipId]
    );
    return new Set(result.rows.map((row) => String(row.permissionKey)));
  }

  private async revokeSessions(
    transaction: CommonDatabaseTransaction,
    evidence: RequestEvidence,
    condition: { organizationId?: string; membershipId?: string; userId?: string; roleId?: string },
    lifecycleReason: "SESSION_REVOKED" | "USER_DISABLED" | "USER_ARCHIVED" = "SESSION_REVOKED"
  ): Promise<number> {
    const revoked = await transaction.query<SessionRevocationRow>(
      `UPDATE common.sessions AS session_record
       SET status = 'REVOKED',
           revoked_at = $5::timestamptz,
           revocation_reason = $6,
           updated_at = $5::timestamptz
       WHERE session_record.status = 'ACTIVE'
         AND ($1::uuid IS NULL OR session_record.active_organization_id = $1::uuid)
         AND ($2::uuid IS NULL OR session_record.active_membership_id = $2::uuid)
         AND ($3::uuid IS NULL OR session_record.user_id = $3::uuid)
         AND (
           $4::uuid IS NULL
           OR EXISTS (
             SELECT 1
             FROM common.membership_roles AS assignment_record
             WHERE assignment_record.organization_id = session_record.active_organization_id
               AND assignment_record.membership_id = session_record.active_membership_id
               AND assignment_record.role_id = $4::uuid
           )
         )
       RETURNING
         session_record.id::text AS "sessionId",
         session_record.user_id::text AS "userId",
         session_record.active_organization_id::text AS "organizationId"`,
      [
        condition.organizationId ?? null,
        condition.membershipId ?? null,
        condition.userId ?? null,
        condition.roleId ?? null,
        evidence.referenceTime.toISOString(),
        lifecycleReason
      ]
    );
    for (const session of revoked.rows) {
      await persistSecurityAuditEvent(transaction, {
        id: this.createUuid(),
        organizationId: session.organizationId,
        actorUserId: session.userId,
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

  private async readRolePermissions(
    transaction: CommonDatabaseTransaction,
    organizationId: string,
    roleId: string
  ): Promise<CommonPermissionKey[]> {
    const result = await transaction.query<{ permissionKey: CommonPermissionKey } & Record<string, unknown>>(
      `SELECT mapping_record.permission_key AS "permissionKey"
       FROM common.role_permissions AS mapping_record
       JOIN common.permission_catalog AS permission_record
         ON permission_record.permission_key = mapping_record.permission_key
       WHERE mapping_record.organization_id = $1::uuid
         AND mapping_record.role_id = $2::uuid
         AND permission_record.status = 'ACTIVE'
         AND permission_record.permission_key = ANY($3::text[])
       ORDER BY mapping_record.permission_key`,
      [organizationId, roleId, [...COMMON_PERMISSION_CATALOGUE]]
    );
    return result.rows.map((row) => row.permissionKey);
  }

  private async assertProtectedRoleIntegrity(
    transaction: CommonDatabaseTransaction,
    organizationId: string
  ): Promise<BootstrapIdentifiers> {
    const roles = await transaction.query<{ id: string; roleKey: string; status: string; isBuiltin: boolean } & Record<string, unknown>>(
      `SELECT id::text, role_key AS "roleKey", status, is_builtin AS "isBuiltin"
       FROM common.roles
       WHERE organization_id = $1::uuid
         AND role_key = ANY($2::text[])
       ORDER BY role_key
       FOR UPDATE`,
      [organizationId, [...PROTECTED_ROLE_KEYS]]
    );
    if (roles.rowCount !== 2) throw this.conflict("Protected built-in roles are incomplete.");
    const byKey = new Map(roles.rows.map((role) => [role.roleKey, role]));
    for (const roleKey of PROTECTED_ROLE_KEYS) {
      const role = byKey.get(roleKey);
      if (!role?.isBuiltin || role.status !== "ACTIVE") throw this.conflict("Protected built-in roles are invalid.");
      const actual = await this.readRolePermissions(transaction, organizationId, role.id);
      const expected = [...PROTECTED_ROLE_PERMISSION_MAPPINGS[roleKey]].sort();
      if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
        throw this.conflict("Protected built-in role authority is invalid.");
      }
    }
    return {
      ownerRoleId: String(byKey.get("organization_owner")?.id),
      administratorRoleId: String(byKey.get("organization_admin")?.id)
    };
  }

  private async createProtectedRoles(
    transaction: CommonDatabaseTransaction,
    organizationId: string,
    evidence: RequestEvidence,
    context: TenantContext | null
  ): Promise<BootstrapIdentifiers> {
    const identifiers = {
      ownerRoleId: this.createUuid(),
      administratorRoleId: this.createUuid()
    };
    const roles = [
      [identifiers.ownerRoleId, "organization_owner", "Organization Owner"],
      [identifiers.administratorRoleId, "organization_admin", "Organization Administrator"]
    ] as const;
    for (const [roleId, roleKey, displayName] of roles) {
      await transaction.query(
        `INSERT INTO common.roles (
           id, organization_id, role_key, display_name, status, is_builtin, created_at, updated_at
         ) VALUES ($1::uuid, $2::uuid, $3, $4, 'ACTIVE', true, $5::timestamptz, $5::timestamptz)`,
        [roleId, organizationId, roleKey, displayName, evidence.referenceTime.toISOString()]
      );
      for (const permissionKey of PROTECTED_ROLE_PERMISSION_MAPPINGS[roleKey]) {
        await transaction.query(
          `INSERT INTO common.role_permissions (organization_id, role_id, permission_key, created_at)
           VALUES ($1::uuid, $2::uuid, $3, $4::timestamptz)`,
          [organizationId, roleId, permissionKey, evidence.referenceTime.toISOString()]
        );
      }
      await this.audit(transaction, context, evidence, {
        eventName: "role.created",
        organizationId,
        reasonCode: "ROLE_CREATED",
        targetType: "role",
        targetId: roleId
      });
    }
    return identifiers;
  }

  async createGlobalUser(request: TrustedGlobalUserCreateRequest): Promise<{ id: string; version: number }> {
    const identityProvider = boundedText(request.identityProvider, "identityProvider", 100);
    const identitySubject = boundedText(request.identitySubject, "identitySubject", 320);
    const displayName = boundedText(request.displayName, "displayName", 200);
    explicitReferenceTime(request.evidence.referenceTime);
    return this.execute(async (transaction) => {
      const userId = this.createUuid();
      await transaction.query(
        `INSERT INTO common.users (
           id, identity_provider, identity_subject, display_name, status, created_at, updated_at
         ) VALUES ($1::uuid, $2, $3, $4, 'ACTIVE', $5::timestamptz, $5::timestamptz)`,
        [userId, identityProvider, identitySubject, displayName, request.evidence.referenceTime.toISOString()]
      );
      await this.audit(transaction, null, request.evidence, {
        eventName: "user.created",
        organizationId: null,
        actorUserId: null,
        actorMembershipId: null,
        reasonCode: "USER_CREATED",
        targetType: "user",
        targetId: userId,
        metadata: { newVersion: 1 }
      });
      return { id: userId, version: 1 };
    });
  }

  async establishCredential(request: TrustedCredentialEstablishmentRequest): Promise<{ id: string; version: number }> {
    opaqueId(request.userId, "userId");
    positiveVersion(request.expectedUserVersion, "expectedUserVersion");
    explicitReferenceTime(request.evidence.referenceTime);
    const normalizedIdentifier = normalizeLoginIdentifier(request.loginIdentifier);
    const established = await establishPassword(
      request.password,
      request.blocklist,
      this.passwordPolicy,
      this.randomSource
    );
    return this.execute(async (transaction) => {
      const user = await transaction.query(
        `SELECT 1 FROM common.users
         WHERE id = $1::uuid AND version = $2 AND status = 'ACTIVE'
         FOR UPDATE`,
        [request.userId, request.expectedUserVersion]
      );
      if (user.rowCount !== 1) await this.deny(transaction, null, request.evidence, this.conflict(), "administration.mutation.denied", "user", request.userId, null, { expectedVersion: request.expectedUserVersion });
      const credentialId = this.createUuid();
      await transaction.query(
        `INSERT INTO common.user_credentials (
           id, user_id, normalized_login_identifier, status,
           password_algorithm, password_algorithm_version, password_salt, password_tag,
           password_memory_kib, password_passes, password_parallelism, password_tag_length,
           password_changed_at, created_at, updated_at
         ) VALUES (
           $1::uuid, $2::uuid, $3, 'ACTIVE', $4, $5, $6::bytea, $7::bytea,
           $8, $9, $10, $11, $12::timestamptz, $12::timestamptz, $12::timestamptz
         )`,
        [
          credentialId,
          request.userId,
          normalizedIdentifier,
          established.hash.algorithm,
          established.hash.version,
          Buffer.from(established.hash.salt),
          Buffer.from(established.hash.tag),
          established.hash.memoryKiB,
          established.hash.passes,
          established.hash.parallelism,
          established.hash.tagLength,
          request.evidence.referenceTime.toISOString()
        ]
      );
      await this.audit(transaction, null, request.evidence, {
        eventName: "user.credential.established",
        organizationId: null,
        actorUserId: null,
        actorMembershipId: null,
        reasonCode: "CREDENTIAL_ESTABLISHED",
        targetType: "user",
        targetId: request.userId,
        metadata: { expectedVersion: request.expectedUserVersion }
      });
      return { id: credentialId, version: 1 };
    });
  }

  async changeGlobalUserStatus(request: TrustedGlobalUserStatusRequest): Promise<{ id: string; version: number; status: string }> {
    opaqueId(request.userId, "userId");
    positiveVersion(request.expectedVersion, "expectedVersion");
    explicitReferenceTime(request.evidence.referenceTime);
    if (!["ACTIVE", "DISABLED", "ARCHIVED"].includes(request.status)) throw new TypeError("Invalid user status.");
    return this.execute(async (transaction) => {
      const ownerOrganizations = await transaction.query<{ organizationId: string; membershipId: string } & Record<string, unknown>>(
        `SELECT DISTINCT
           membership_record.organization_id::text AS "organizationId",
           membership_record.id::text AS "membershipId"
         FROM common.memberships AS membership_record
         JOIN common.membership_roles AS assignment_record
           ON assignment_record.organization_id = membership_record.organization_id
          AND assignment_record.membership_id = membership_record.id
         JOIN common.roles AS role_record
           ON role_record.organization_id = assignment_record.organization_id
          AND role_record.id = assignment_record.role_id
         WHERE membership_record.user_id = $1::uuid
           AND role_record.role_key = 'organization_owner'
           AND role_record.is_builtin = true
         ORDER BY "organizationId"`,
        [request.userId]
      );
      for (const record of ownerOrganizations.rows) await this.lockOrganization(transaction, record.organizationId);
      const user = await transaction.query<{ status: string; version: string } & Record<string, unknown>>(
        `SELECT status, version FROM common.users
         WHERE id = $1::uuid
         FOR UPDATE`,
        [request.userId]
      );
      const current = user.rows[0];
      if (current === undefined || version(current.version) !== request.expectedVersion) await this.deny(transaction, null, request.evidence, this.conflict(), "administration.mutation.denied", "user", request.userId, null, { expectedVersion: request.expectedVersion });
      const allowed =
        (current.status === "ACTIVE" && ["DISABLED", "ARCHIVED"].includes(request.status)) ||
        (current.status === "DISABLED" && ["ACTIVE", "ARCHIVED"].includes(request.status));
      if (!allowed) await this.deny(transaction, null, request.evidence, this.conflict(), "administration.mutation.denied", "user", request.userId, null, { fromStatus: current.status, toStatus: request.status, expectedVersion: request.expectedVersion });
      if (request.status !== "ACTIVE") {
        for (const owner of ownerOrganizations.rows) {
          await this.protectOwner(transaction, null, request.evidence, owner.organizationId, owner.membershipId, "user", request.userId, request.userId);
        }
      }
      const nextVersion = request.expectedVersion + 1;
      await transaction.query(
        `UPDATE common.users
         SET status = $3,
             archived_at = CASE WHEN $3 = 'ARCHIVED' THEN $4::timestamptz ELSE NULL END,
             version = version + 1,
             updated_at = $4::timestamptz
         WHERE id = $1::uuid AND version = $2`,
        [request.userId, request.expectedVersion, request.status, request.evidence.referenceTime.toISOString()]
      );
      if (request.status !== "ACTIVE") {
        await this.revokeSessions(
          transaction,
          request.evidence,
          { userId: request.userId },
          request.status === "ARCHIVED" ? "USER_ARCHIVED" : "USER_DISABLED"
        );
      }
      await this.audit(transaction, null, request.evidence, {
        eventName: "user.status.changed",
        organizationId: null,
        actorUserId: null,
        actorMembershipId: null,
        reasonCode: "USER_STATUS_CHANGED",
        targetType: "user",
        targetId: request.userId,
        metadata: { fromStatus: current.status, toStatus: request.status, expectedVersion: request.expectedVersion, newVersion: nextVersion }
      });
      return { id: request.userId, status: request.status, version: nextVersion };
    });
  }

  async createOrganization(request: TrustedOrganizationCreateRequest): Promise<{
    organization: OrganizationAdministrationView;
    membership: MembershipAdministrationView;
    staff: StaffAdministrationView;
    protectedRoles: BootstrapIdentifiers;
  }> {
    if (!ORGANIZATION_CODE_PATTERN.test(request.code)) throw new TypeError("Invalid organization code.");
    boundedText(request.legalName, "legalName", 200);
    boundedText(request.displayName, "displayName", 200);
    boundedText(request.timezone, "timezone", 100);
    if (!/^[A-Z]{3}$/.test(request.defaultCurrency)) throw new TypeError("Invalid defaultCurrency.");
    opaqueId(request.firstOwnerUserId, "firstOwnerUserId");
    positiveVersion(request.expectedFirstOwnerUserVersion, "expectedFirstOwnerUserVersion");
    if (!STAFF_CODE_PATTERN.test(request.staffCode)) throw new TypeError("Invalid staffCode.");
    explicitReferenceTime(request.evidence.referenceTime);
    return this.execute(async (transaction) => {
      await this.lockOrganizationCode(transaction, request.code);
      const ownerUser = await transaction.query(
        `SELECT 1 FROM common.users
         WHERE id = $1::uuid AND status = 'ACTIVE' AND version = $2
         FOR UPDATE`,
        [request.firstOwnerUserId, request.expectedFirstOwnerUserVersion]
      );
      if (ownerUser.rowCount !== 1) await this.deny(transaction, null, request.evidence, this.conflict(), "administration.mutation.denied", "user", request.firstOwnerUserId, null, { expectedVersion: request.expectedFirstOwnerUserVersion });
      const organizationId = this.createUuid();
      const membershipId = this.createUuid();
      const staffId = this.createUuid();
      await this.lockOrganization(transaction, organizationId);
      const organization = await transaction.query<OrganizationRow>(
        `INSERT INTO common.organizations AS organization_record (
           id, code, legal_name, display_name, timezone, default_currency, status, created_at, updated_at
         ) VALUES (
           $1::uuid, $2, $3, $4, $5, $6, 'ACTIVE', $7::timestamptz, $7::timestamptz
         ) RETURNING ${organizationColumns}`,
        [organizationId, request.code, request.legalName, request.displayName, request.timezone, request.defaultCurrency, request.evidence.referenceTime.toISOString()]
      );
      const membership = await transaction.query<MembershipRow>(
        `INSERT INTO common.memberships AS membership_record (
           id, organization_id, user_id, status, joined_on, created_at, updated_at
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'ACTIVE', $4::date, $5::timestamptz, $5::timestamptz
         ) RETURNING ${membershipColumns}`,
        [membershipId, organizationId, request.firstOwnerUserId, request.joinedOn, request.evidence.referenceTime.toISOString()]
      );
      const staff = await transaction.query<StaffRow>(
        `INSERT INTO common.staff_profiles AS staff_record (
           id, organization_id, membership_id, staff_code, job_title, employment_status, created_at, updated_at
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4, $5, 'ACTIVE', $6::timestamptz, $6::timestamptz
         ) RETURNING ${staffColumns}`,
        [staffId, organizationId, membershipId, request.staffCode, request.jobTitle ?? null, request.evidence.referenceTime.toISOString()]
      );
      await this.audit(transaction, null, request.evidence, { eventName: "organization.created", organizationId, actorUserId: null, actorMembershipId: null, reasonCode: "ORGANIZATION_CREATED", targetType: "organization", targetId: organizationId, metadata: { newVersion: 1 } });
      await this.audit(transaction, null, request.evidence, { eventName: "membership.provisioned", organizationId, actorUserId: null, actorMembershipId: null, reasonCode: "MEMBERSHIP_PROVISIONED", targetType: "membership", targetId: membershipId, metadata: { newVersion: 1, relatedIds: [request.firstOwnerUserId] } });
      await this.audit(transaction, null, request.evidence, { eventName: "staff.created", organizationId, actorUserId: null, actorMembershipId: null, reasonCode: "STAFF_CREATED", targetType: "staff", targetId: staffId, metadata: { newVersion: 1, relatedIds: [membershipId] } });
      const protectedRoles = await this.createProtectedRoles(transaction, organizationId, request.evidence, null);
      await transaction.query(
        `INSERT INTO common.membership_roles (organization_id, membership_id, role_id, created_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::timestamptz)`,
        [organizationId, membershipId, protectedRoles.ownerRoleId, request.evidence.referenceTime.toISOString()]
      );
      await this.audit(transaction, null, request.evidence, { eventName: "organization.owner.bootstrapped", organizationId, actorUserId: null, actorMembershipId: null, reasonCode: "OWNER_BOOTSTRAPPED", targetType: "membership", targetId: membershipId, metadata: { relatedIds: [protectedRoles.ownerRoleId] } });
      return {
        organization: mapOrganization(organization.rows[0] as OrganizationRow),
        membership: mapMembership(membership.rows[0] as MembershipRow),
        staff: mapStaff(staff.rows[0] as StaffRow),
        protectedRoles
      };
    });
  }

  async provisionActiveMembership(request: TrustedMembershipProvisionRequest): Promise<MembershipAdministrationView> {
    opaqueId(request.organizationId, "organizationId");
    opaqueId(request.userId, "userId");
    positiveVersion(request.expectedOrganizationVersion, "expectedOrganizationVersion");
    positiveVersion(request.expectedUserVersion, "expectedUserVersion");
    explicitReferenceTime(request.evidence.referenceTime);
    const administrativeReference = optionalCanonicalAdministrativeReference(request.administrativeReference);
    return this.execute(async (transaction) => {
      await this.lockOrganization(transaction, request.organizationId);
      const prerequisites = await transaction.query(
        `SELECT 1
         FROM common.organizations AS organization_record
         JOIN common.users AS user_record ON user_record.id = $2::uuid
         WHERE organization_record.id = $1::uuid
           AND organization_record.status = 'ACTIVE'
           AND organization_record.version = $3
           AND user_record.status = 'ACTIVE'
           AND user_record.version = $4
         FOR UPDATE OF organization_record, user_record`,
        [request.organizationId, request.userId, request.expectedOrganizationVersion, request.expectedUserVersion]
      );
      if (prerequisites.rowCount !== 1) await this.deny(transaction, null, request.evidence, this.conflict(), "administration.mutation.denied", "membership", undefined, request.organizationId, { expectedVersion: request.expectedOrganizationVersion, relatedIds: [request.userId] });
      const membershipId = this.createUuid();
      const result = await transaction.query<MembershipRow>(
        `INSERT INTO common.memberships AS membership_record (
           id, organization_id, user_id, status, joined_on, administrative_reference, created_at, updated_at
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'ACTIVE', $4::date, $5, $6::timestamptz, $6::timestamptz
         ) RETURNING ${membershipColumns}`,
        [membershipId, request.organizationId, request.userId, request.joinedOn, administrativeReference ?? null, request.evidence.referenceTime.toISOString()]
      );
      await this.audit(transaction, null, request.evidence, { eventName: "membership.provisioned", organizationId: request.organizationId, actorUserId: null, actorMembershipId: null, reasonCode: "MEMBERSHIP_PROVISIONED", targetType: "membership", targetId: membershipId, metadata: { newVersion: 1, relatedIds: [request.userId] } });
      return mapMembership(result.rows[0] as MembershipRow);
    });
  }

  async bootstrapOrganization(request: TrustedOrganizationBootstrapRequest): Promise<BootstrapIdentifiers> {
    opaqueId(request.organizationId, "organizationId");
    opaqueId(request.firstOwnerMembershipId, "firstOwnerMembershipId");
    positiveVersion(request.expectedOrganizationVersion, "expectedOrganizationVersion");
    positiveVersion(request.expectedMembershipVersion, "expectedMembershipVersion");
    explicitReferenceTime(request.evidence.referenceTime);
    return this.execute(async (transaction) => {
      await this.lockOrganization(transaction, request.organizationId);
      const prerequisites = await transaction.query(
        `SELECT 1
         FROM common.organizations AS organization_record
         JOIN common.memberships AS membership_record
           ON membership_record.organization_id = organization_record.id
          AND membership_record.id = $2::uuid
         JOIN common.users AS user_record ON user_record.id = membership_record.user_id
         JOIN common.staff_profiles AS staff_record
           ON staff_record.organization_id = membership_record.organization_id
          AND staff_record.membership_id = membership_record.id
         WHERE organization_record.id = $1::uuid
           AND organization_record.status = 'ACTIVE'
           AND organization_record.version = $3
           AND membership_record.status = 'ACTIVE'
           AND membership_record.version = $4
           AND membership_record.ended_on IS NULL
           AND user_record.status = 'ACTIVE'
           AND staff_record.employment_status = 'ACTIVE'
         FOR UPDATE OF organization_record, membership_record, user_record, staff_record`,
        [request.organizationId, request.firstOwnerMembershipId, request.expectedOrganizationVersion, request.expectedMembershipVersion]
      );
      if (prerequisites.rowCount !== 1) await this.deny(transaction, null, request.evidence, this.conflict(), "administration.mutation.denied", "organization", request.organizationId, request.organizationId, { expectedVersion: request.expectedOrganizationVersion });
      const existing = await transaction.query(
        `SELECT 1 FROM common.roles
         WHERE organization_id = $1::uuid AND role_key = ANY($2::text[])
         LIMIT 1`,
        [request.organizationId, [...PROTECTED_ROLE_KEYS]]
      );
      if (existing.rowCount !== 0) await this.deny(transaction, null, request.evidence, this.conflict("Protected roles already exist."), "administration.mutation.denied", "organization", request.organizationId, request.organizationId);
      const roles = await this.createProtectedRoles(transaction, request.organizationId, request.evidence, null);
      await transaction.query(
        `INSERT INTO common.membership_roles (organization_id, membership_id, role_id, created_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::timestamptz)`,
        [request.organizationId, request.firstOwnerMembershipId, roles.ownerRoleId, request.evidence.referenceTime.toISOString()]
      );
      await this.revokeSessions(
        transaction,
        request.evidence,
        { organizationId: request.organizationId, membershipId: request.firstOwnerMembershipId }
      );
      await this.audit(transaction, null, request.evidence, { eventName: "organization.owner.bootstrapped", organizationId: request.organizationId, actorUserId: null, actorMembershipId: null, reasonCode: "OWNER_BOOTSTRAPPED", targetType: "membership", targetId: request.firstOwnerMembershipId, metadata: { relatedIds: [roles.ownerRoleId] } });
      return roles;
    });
  }

  async reactivateOrganization(request: TrustedOrganizationReactivationRequest): Promise<OrganizationAdministrationView> {
    opaqueId(request.organizationId, "organizationId");
    opaqueId(request.actorUserId, "actorUserId");
    positiveVersion(request.expectedOrganizationVersion, "expectedOrganizationVersion");
    explicitReferenceTime(request.evidence.referenceTime);
    return this.execute(async (transaction) => {
      await this.lockOrganization(transaction, request.organizationId);
      const organization = await transaction.query<{ status: string; version: string } & Record<string, unknown>>(
        `SELECT status, version FROM common.organizations
         WHERE id = $1::uuid
         FOR UPDATE`,
        [request.organizationId]
      );
      const current = organization.rows[0];
      if (current === undefined || version(current.version) !== request.expectedOrganizationVersion) await this.deny(transaction, null, request.evidence, this.conflict(), "administration.mutation.denied", "organization", request.organizationId, request.organizationId, { expectedVersion: request.expectedOrganizationVersion });
      if (current.status !== "INACTIVE") await this.deny(transaction, null, request.evidence, this.conflict("Only an inactive organization can reactivate."), "administration.mutation.denied", "organization", request.organizationId, request.organizationId, { fromStatus: current.status, toStatus: "ACTIVE", expectedVersion: request.expectedOrganizationVersion });
      await this.assertProtectedRoleIntegrity(transaction, request.organizationId);
      const activeOwner = await transaction.query<{ membershipId: string } & Record<string, unknown>>(
        `SELECT membership_record.id::text AS "membershipId"
         FROM common.memberships AS membership_record
         JOIN common.users AS user_record ON user_record.id = membership_record.user_id
         JOIN common.staff_profiles AS staff_record
           ON staff_record.organization_id = membership_record.organization_id
          AND staff_record.membership_id = membership_record.id
         JOIN common.membership_roles AS assignment_record
           ON assignment_record.organization_id = membership_record.organization_id
          AND assignment_record.membership_id = membership_record.id
         JOIN common.roles AS role_record
           ON role_record.organization_id = assignment_record.organization_id
          AND role_record.id = assignment_record.role_id
         WHERE membership_record.organization_id = $1::uuid
           AND membership_record.user_id = $2::uuid
           AND membership_record.status = 'ACTIVE'
           AND membership_record.ended_on IS NULL
           AND user_record.status = 'ACTIVE'
           AND staff_record.employment_status = 'ACTIVE'
           AND role_record.role_key = 'organization_owner'
           AND role_record.is_builtin = true
           AND role_record.status = 'ACTIVE'
         FOR UPDATE OF membership_record, user_record, staff_record, role_record`,
        [request.organizationId, request.actorUserId]
      );
      if (activeOwner.rowCount !== 1) await this.deny(transaction, null, request.evidence, this.conflict("Reactivation requires a fully active protected owner."), "organization.owner.protection_denied", "organization", request.organizationId, request.organizationId);
      const result = await transaction.query<OrganizationRow>(
        `UPDATE common.organizations AS organization_record
         SET status = 'ACTIVE', version = version + 1, updated_at = $3::timestamptz
         WHERE organization_record.id = $1::uuid AND organization_record.version = $2
         RETURNING ${organizationColumns}`,
        [request.organizationId, request.expectedOrganizationVersion, request.evidence.referenceTime.toISOString()]
      );
      await this.audit(transaction, null, request.evidence, { eventName: "organization.reactivated", organizationId: request.organizationId, actorUserId: request.actorUserId, actorMembershipId: null, reasonCode: "ORGANIZATION_REACTIVATED", targetType: "organization", targetId: request.organizationId, metadata: { fromStatus: "INACTIVE", toStatus: "ACTIVE", expectedVersion: request.expectedOrganizationVersion, newVersion: request.expectedOrganizationVersion + 1, relatedIds: [activeOwner.rows[0]?.membershipId as string] } });
      return mapOrganization(result.rows[0] as OrganizationRow);
    });
  }

  async getOrganization(context: TenantContext, organizationId: string): Promise<OrganizationAdministrationView> {
    this.validateTenantCandidate(context, organizationId);
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.requirePermission(transaction, context, "common.organization.read", context.referenceTime);
      const result = await transaction.query<OrganizationRow>(
        `SELECT ${organizationColumns}
         FROM common.organizations AS organization_record
         WHERE organization_record.id = $1::uuid AND organization_record.status = 'ACTIVE'`,
        [organizationId]
      );
      if (result.rows[0] === undefined) throw this.notFound();
      return mapOrganization(result.rows[0]);
    });
  }

  async patchOrganization(context: TenantContext, organizationId: string, request: OrganizationPatchRequest): Promise<OrganizationAdministrationView> {
    this.validateTenantCandidate(context, organizationId);
    positiveVersion(request.expectedVersion, "expectedVersion");
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.lockOrganization(transaction, organizationId);
      await this.requirePermission(transaction, context, "common.organization.edit", context.referenceTime);
      const changedFields = Object.keys(request).filter((key) => key !== "expectedVersion");
      const result = await transaction.query<OrganizationRow>(
        `UPDATE common.organizations AS organization_record
         SET legal_name = COALESCE($3, legal_name),
             display_name = COALESCE($4, display_name),
             timezone = COALESCE($5, timezone),
             default_currency = COALESCE($6, default_currency),
             version = version + 1,
             updated_at = $7::timestamptz
         WHERE organization_record.id = $1::uuid
           AND organization_record.version = $2
           AND organization_record.status = 'ACTIVE'
         RETURNING ${organizationColumns}`,
        [organizationId, request.expectedVersion, request.legalName ?? null, request.displayName ?? null, request.timezone ?? null, request.defaultCurrency ?? null, context.referenceTime.toISOString()]
      );
      if (result.rows[0] === undefined) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "organization", organizationId, organizationId, { expectedVersion: request.expectedVersion });
      await this.audit(transaction, context, { ...context, source: "WEB" }, { eventName: "organization.updated", organizationId, reasonCode: "ORGANIZATION_UPDATED", targetType: "organization", targetId: organizationId, metadata: { changedFields, expectedVersion: request.expectedVersion, newVersion: request.expectedVersion + 1 } });
      return mapOrganization(result.rows[0] as OrganizationRow);
    });
  }

  async changeOrganizationStatus(context: TenantContext, organizationId: string, request: OrganizationStatusRequest): Promise<OrganizationAdministrationView> {
    this.validateTenantCandidate(context, organizationId);
    positiveVersion(request.expectedVersion, "expectedVersion");
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.lockOrganization(transaction, organizationId);
      await this.requirePermission(transaction, context, "common.organization.admin", context.referenceTime);
      const current = await transaction.query<{ status: string; version: string } & Record<string, unknown>>(
        "SELECT status, version FROM common.organizations WHERE id = $1::uuid FOR UPDATE",
        [organizationId]
      );
      const row = current.rows[0];
      if (row === undefined || version(row.version) !== request.expectedVersion || row.status !== "ACTIVE") await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "organization", organizationId, organizationId, { expectedVersion: request.expectedVersion });
      const result = await transaction.query<OrganizationRow>(
        `UPDATE common.organizations AS organization_record
         SET status = $3,
             archived_at = CASE WHEN $3 = 'ARCHIVED' THEN $4::timestamptz ELSE NULL END,
             version = version + 1,
             updated_at = $4::timestamptz
         WHERE organization_record.id = $1::uuid AND organization_record.version = $2
         RETURNING ${organizationColumns}`,
        [organizationId, request.expectedVersion, request.status, context.referenceTime.toISOString()]
      );
      await this.revokeSessions(transaction, { ...context, source: "WEB" }, { organizationId });
      await this.audit(transaction, context, { ...context, source: "WEB" }, { eventName: "organization.status.changed", organizationId, reasonCode: "ORGANIZATION_STATUS_CHANGED", targetType: "organization", targetId: organizationId, metadata: { fromStatus: "ACTIVE", toStatus: request.status, expectedVersion: request.expectedVersion, newVersion: request.expectedVersion + 1 } });
      return mapOrganization(result.rows[0] as OrganizationRow);
    });
  }

  async listMemberships(context: TenantContext, organizationId: string): Promise<MembershipAdministrationView[]> {
    this.validateTenantCandidate(context, organizationId);
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.requirePermission(transaction, context, "common.membership.read", context.referenceTime);
      const result = await transaction.query<MembershipRow>(
        `SELECT ${membershipColumns}
         FROM common.memberships AS membership_record
         WHERE membership_record.organization_id = $1::uuid
         ORDER BY membership_record.created_at, membership_record.id`,
        [organizationId]
      );
      return result.rows.map(mapMembership);
    });
  }

  async getMembership(context: TenantContext, organizationId: string, membershipId: string): Promise<MembershipAdministrationView> {
    this.validateTenantCandidate(context, organizationId);
    opaqueId(membershipId, "membershipId");
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.requirePermission(transaction, context, "common.membership.read", context.referenceTime);
      const result = await transaction.query<MembershipRow>(
        `SELECT ${membershipColumns}
         FROM common.memberships AS membership_record
         WHERE membership_record.organization_id = $1::uuid AND membership_record.id = $2::uuid`,
        [organizationId, membershipId]
      );
      if (result.rows[0] === undefined) throw this.notFound();
      return mapMembership(result.rows[0]);
    });
  }

  async patchMembership(context: TenantContext, organizationId: string, membershipId: string, request: MembershipPatchRequest): Promise<MembershipAdministrationView> {
    this.validateTenantCandidate(context, organizationId);
    opaqueId(membershipId, "membershipId");
    positiveVersion(request.expectedVersion, "expectedVersion");
    const administrativeReference = canonicalAdministrativeReference(request.administrativeReference);
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.lockOrganization(transaction, organizationId);
      await this.requirePermission(transaction, context, "common.membership.edit", context.referenceTime);
      const current = await transaction.query<{ version: string } & Record<string, unknown>>(
        `SELECT version
         FROM common.memberships
         WHERE organization_id = $1::uuid AND id = $2::uuid
         FOR UPDATE`,
        [organizationId, membershipId]
      );
      const currentMembership = current.rows[0];
      if (currentMembership === undefined) {
        await this.denyMissingMutationTarget(transaction, context, { ...context, source: "WEB" }, "membership");
      }
      if (version(currentMembership.version) !== request.expectedVersion) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "membership", membershipId, organizationId, { expectedVersion: request.expectedVersion });
      const result = await transaction.query<MembershipRow>(
        `UPDATE common.memberships AS membership_record
         SET administrative_reference = $3,
             version = version + 1,
             updated_at = $4::timestamptz
         WHERE membership_record.organization_id = $1::uuid
           AND membership_record.id = $2::uuid
           AND membership_record.version = $5
         RETURNING ${membershipColumns}`,
        [organizationId, membershipId, administrativeReference, context.referenceTime.toISOString(), request.expectedVersion]
      );
      await this.audit(transaction, context, { ...context, source: "WEB" }, { eventName: "membership.updated", organizationId, reasonCode: "MEMBERSHIP_UPDATED", targetType: "membership", targetId: membershipId, metadata: { changedFields: ["administrativeReference"], expectedVersion: request.expectedVersion, newVersion: request.expectedVersion + 1 } });
      return mapMembership(result.rows[0] as MembershipRow);
    });
  }

  async changeMembershipStatus(context: TenantContext, organizationId: string, membershipId: string, request: MembershipStatusRequest): Promise<MembershipAdministrationView> {
    this.validateTenantCandidate(context, organizationId);
    opaqueId(membershipId, "membershipId");
    positiveVersion(request.expectedVersion, "expectedVersion");
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.lockOrganization(transaction, organizationId);
      await this.requirePermission(transaction, context, "common.membership.admin", context.referenceTime);
      const current = await transaction.query<MembershipRow>(
        `SELECT ${membershipColumns}
         FROM common.memberships AS membership_record
         WHERE membership_record.organization_id = $1::uuid AND membership_record.id = $2::uuid
         FOR UPDATE`,
        [organizationId, membershipId]
      );
      const row = current.rows[0];
      if (row === undefined) await this.denyMissingMutationTarget(transaction, context, { ...context, source: "WEB" }, "membership");
      if (version(row.version) !== request.expectedVersion) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "membership", membershipId, organizationId, { expectedVersion: request.expectedVersion });
      const allowed =
        (row.status === "ACTIVE" && ["SUSPENDED", "ENDED"].includes(request.status)) ||
        (row.status === "SUSPENDED" && ["ACTIVE", "ENDED"].includes(request.status));
      if (!allowed) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "membership", membershipId, organizationId, { fromStatus: row.status, toStatus: request.status, expectedVersion: request.expectedVersion });
      if (request.status === "ACTIVE") {
        const activationTarget = await transaction.query(
          `SELECT 1
           FROM common.memberships AS membership_record
           JOIN common.users AS user_record ON user_record.id = membership_record.user_id
           JOIN common.staff_profiles AS staff_record
             ON staff_record.organization_id = membership_record.organization_id
            AND staff_record.membership_id = membership_record.id
           WHERE membership_record.organization_id = $1::uuid
             AND membership_record.id = $2::uuid
             AND membership_record.version = $3
             AND membership_record.status = 'SUSPENDED'
             AND membership_record.ended_on IS NULL
             AND user_record.status = 'ACTIVE'
             AND staff_record.employment_status = 'ACTIVE'
           FOR UPDATE OF membership_record, user_record, staff_record`,
          [organizationId, membershipId, request.expectedVersion]
        );
        if (activationTarget.rowCount !== 1) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "membership", membershipId, organizationId, { fromStatus: row.status, toStatus: request.status, expectedVersion: request.expectedVersion });
        await this.requireAuthorityActivationAllowed(
          transaction,
          context,
          { ...context, source: "WEB" },
          membershipId
        );
      } else {
        await this.protectOwner(transaction, context, { ...context, source: "WEB" }, organizationId, membershipId, "membership", membershipId);
      }
      const result = await transaction.query<MembershipRow>(
        `UPDATE common.memberships AS membership_record
         SET status = $3,
             ended_on = CASE WHEN $3 = 'ENDED' THEN $4::date ELSE NULL END,
             version = version + 1,
             updated_at = $5::timestamptz
         WHERE membership_record.organization_id = $1::uuid
           AND membership_record.id = $2::uuid
           AND membership_record.version = $6
         RETURNING ${membershipColumns}`,
        [organizationId, membershipId, request.status, context.referenceTime.toISOString().slice(0, 10), context.referenceTime.toISOString(), request.expectedVersion]
      );
      await this.revokeSessions(transaction, { ...context, source: "WEB" }, { organizationId, membershipId });
      await this.audit(transaction, context, { ...context, source: "WEB" }, { eventName: "membership.status.changed", organizationId, reasonCode: "MEMBERSHIP_STATUS_CHANGED", targetType: "membership", targetId: membershipId, metadata: { fromStatus: row.status, toStatus: request.status, expectedVersion: request.expectedVersion, newVersion: request.expectedVersion + 1 } });
      return mapMembership(result.rows[0] as MembershipRow);
    });
  }

  async listStaff(context: TenantContext, organizationId: string): Promise<StaffAdministrationView[]> {
    this.validateTenantCandidate(context, organizationId);
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.requirePermission(transaction, context, "common.staff.read", context.referenceTime);
      const result = await transaction.query<StaffRow>(
        `SELECT ${staffColumns}
         FROM common.staff_profiles AS staff_record
         WHERE staff_record.organization_id = $1::uuid
         ORDER BY staff_record.staff_code, staff_record.id`,
        [organizationId]
      );
      return result.rows.map(mapStaff);
    });
  }

  async createStaff(context: TenantContext, organizationId: string, request: StaffCreateRequest): Promise<StaffAdministrationView> {
    this.validateTenantCandidate(context, organizationId);
    opaqueId(request.membershipId, "membershipId");
    positiveVersion(request.expectedMembershipVersion, "expectedMembershipVersion");
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.lockOrganization(transaction, organizationId);
      await this.requirePermission(transaction, context, "common.staff.create", context.referenceTime);
      const membership = await transaction.query<{
        status: string;
        endedOn: string | null;
        version: string;
        userStatus: string;
      } & Record<string, unknown>>(
        `SELECT
           membership_record.status,
           membership_record.ended_on::text AS "endedOn",
           membership_record.version,
           user_record.status AS "userStatus"
         FROM common.memberships AS membership_record
         JOIN common.users AS user_record ON user_record.id = membership_record.user_id
         WHERE membership_record.organization_id = $1::uuid
           AND membership_record.id = $2::uuid
         FOR UPDATE OF membership_record, user_record`,
        [organizationId, request.membershipId]
      );
      const targetMembership = membership.rows[0];
      if (targetMembership === undefined) {
        await this.denyMissingMutationTarget(transaction, context, { ...context, source: "WEB" }, "membership");
      }
      if (
        targetMembership.status !== "ACTIVE" ||
        targetMembership.endedOn !== null ||
        targetMembership.userStatus !== "ACTIVE" ||
        version(targetMembership.version) !== request.expectedMembershipVersion
      ) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "membership", request.membershipId, organizationId, { expectedVersion: request.expectedMembershipVersion });
      await this.requireAuthorityActivationAllowed(
        transaction,
        context,
        { ...context, source: "WEB" },
        request.membershipId
      );
      const staffId = this.createUuid();
      const result = await this.translateKnownUniqueConflict(
        transaction,
        "staff_profiles_code_key",
        () => transaction.query<StaffRow>(
          `INSERT INTO common.staff_profiles AS staff_record (
             id, organization_id, membership_id, staff_code, job_title, employment_status, created_at, updated_at
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'ACTIVE', $6::timestamptz, $6::timestamptz)
           RETURNING ${staffColumns}`,
          [staffId, organizationId, request.membershipId, request.staffCode, request.jobTitle ?? null, context.referenceTime.toISOString()]
        ),
        () => this.deny(
          transaction,
          context,
          { ...context, source: "WEB" },
          this.conflict(),
          "administration.mutation.denied",
          "staff",
          staffId,
          organizationId,
          { expectedVersion: request.expectedMembershipVersion }
        )
      );
      await this.revokeSessions(
        transaction,
        { ...context, source: "WEB" },
        { organizationId, membershipId: request.membershipId }
      );
      await this.audit(transaction, context, { ...context, source: "WEB" }, { eventName: "staff.created", organizationId, reasonCode: "STAFF_CREATED", targetType: "staff", targetId: staffId, metadata: { newVersion: 1, relatedIds: [request.membershipId] } });
      return mapStaff(result.rows[0] as StaffRow);
    });
  }

  async getStaff(context: TenantContext, organizationId: string, staffId: string): Promise<StaffAdministrationView> {
    this.validateTenantCandidate(context, organizationId);
    opaqueId(staffId, "staffProfileId");
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.requirePermission(transaction, context, "common.staff.read", context.referenceTime);
      const result = await transaction.query<StaffRow>(
        `SELECT ${staffColumns}
         FROM common.staff_profiles AS staff_record
         WHERE staff_record.organization_id = $1::uuid AND staff_record.id = $2::uuid`,
        [organizationId, staffId]
      );
      if (result.rows[0] === undefined) throw this.notFound();
      return mapStaff(result.rows[0]);
    });
  }

  async patchStaff(context: TenantContext, organizationId: string, staffId: string, request: StaffPatchRequest): Promise<StaffAdministrationView> {
    this.validateTenantCandidate(context, organizationId);
    opaqueId(staffId, "staffProfileId");
    positiveVersion(request.expectedVersion, "expectedVersion");
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.lockOrganization(transaction, organizationId);
      await this.requirePermission(transaction, context, "common.staff.edit", context.referenceTime);
      const changedFields = Object.keys(request).filter((key) => key !== "expectedVersion");
      const current = await transaction.query<{ version: string } & Record<string, unknown>>(
        `SELECT version
         FROM common.staff_profiles
         WHERE organization_id = $1::uuid AND id = $2::uuid
         FOR UPDATE`,
        [organizationId, staffId]
      );
      const currentStaff = current.rows[0];
      if (currentStaff === undefined) {
        await this.denyMissingMutationTarget(transaction, context, { ...context, source: "WEB" }, "staff");
      }
      if (version(currentStaff.version) !== request.expectedVersion) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "staff", staffId, organizationId, { expectedVersion: request.expectedVersion });
      const update = () => transaction.query<StaffRow>(
        `UPDATE common.staff_profiles AS staff_record
         SET staff_code = COALESCE($3, staff_code),
             job_title = CASE WHEN $4 THEN $5 ELSE job_title END,
             version = version + 1,
             updated_at = $6::timestamptz
         WHERE staff_record.organization_id = $1::uuid
           AND staff_record.id = $2::uuid
           AND staff_record.version = $7
         RETURNING ${staffColumns}`,
        [organizationId, staffId, request.staffCode ?? null, Object.hasOwn(request, "jobTitle"), request.jobTitle ?? null, context.referenceTime.toISOString(), request.expectedVersion]
      );
      const result = request.staffCode === undefined
        ? await update()
        : await this.translateKnownUniqueConflict(
          transaction,
          "staff_profiles_code_key",
          update,
          () => this.deny(
            transaction,
            context,
            { ...context, source: "WEB" },
            this.conflict(),
            "administration.mutation.denied",
            "staff",
            staffId,
            organizationId,
            { expectedVersion: request.expectedVersion }
          )
        );
      await this.audit(transaction, context, { ...context, source: "WEB" }, { eventName: "staff.updated", organizationId, reasonCode: "STAFF_UPDATED", targetType: "staff", targetId: staffId, metadata: { changedFields, expectedVersion: request.expectedVersion, newVersion: request.expectedVersion + 1 } });
      return mapStaff(result.rows[0] as StaffRow);
    });
  }

  async changeStaffStatus(context: TenantContext, organizationId: string, staffId: string, request: StaffStatusRequest): Promise<StaffAdministrationView> {
    this.validateTenantCandidate(context, organizationId);
    opaqueId(staffId, "staffProfileId");
    positiveVersion(request.expectedVersion, "expectedVersion");
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.lockOrganization(transaction, organizationId);
      await this.requirePermission(transaction, context, "common.staff.admin", context.referenceTime);
      const current = await transaction.query<StaffRow>(
        `SELECT ${staffColumns}
         FROM common.staff_profiles AS staff_record
         WHERE staff_record.organization_id = $1::uuid AND staff_record.id = $2::uuid
         FOR UPDATE`,
        [organizationId, staffId]
      );
      const row = current.rows[0];
      if (row === undefined) await this.denyMissingMutationTarget(transaction, context, { ...context, source: "WEB" }, "staff");
      if (version(row.version) !== request.expectedVersion) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "staff", staffId, organizationId, { expectedVersion: request.expectedVersion });
      const allowed =
        (row.status === "ACTIVE" && ["INACTIVE", "ARCHIVED"].includes(request.status)) ||
        (row.status === "INACTIVE" && ["ACTIVE", "ARCHIVED"].includes(request.status));
      if (!allowed) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "staff", staffId, organizationId, { fromStatus: row.status, toStatus: request.status, expectedVersion: request.expectedVersion });
      if (request.status === "ACTIVE") {
        const activationTarget = await transaction.query(
          `SELECT 1
           FROM common.staff_profiles AS staff_record
           JOIN common.memberships AS membership_record
             ON membership_record.organization_id = staff_record.organization_id
            AND membership_record.id = staff_record.membership_id
           JOIN common.users AS user_record ON user_record.id = membership_record.user_id
           WHERE staff_record.organization_id = $1::uuid
             AND staff_record.id = $2::uuid
             AND staff_record.version = $3
             AND staff_record.employment_status = 'INACTIVE'
             AND membership_record.status IN ('ACTIVE', 'SUSPENDED')
             AND membership_record.ended_on IS NULL
             AND user_record.status = 'ACTIVE'
           FOR UPDATE OF staff_record, membership_record, user_record`,
          [organizationId, staffId, request.expectedVersion]
        );
        if (activationTarget.rowCount !== 1) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "staff", staffId, organizationId, { fromStatus: row.status, toStatus: request.status, expectedVersion: request.expectedVersion });
        await this.requireAuthorityActivationAllowed(
          transaction,
          context,
          { ...context, source: "WEB" },
          row.membershipId
        );
      } else {
        await this.protectOwner(transaction, context, { ...context, source: "WEB" }, organizationId, row.membershipId, "staff", staffId);
      }
      const result = await transaction.query<StaffRow>(
        `UPDATE common.staff_profiles AS staff_record
         SET employment_status = $3,
             archived_at = CASE WHEN $3 = 'ARCHIVED' THEN $4::timestamptz ELSE NULL END,
             version = version + 1,
             updated_at = $4::timestamptz
         WHERE staff_record.organization_id = $1::uuid
           AND staff_record.id = $2::uuid
           AND staff_record.version = $5
         RETURNING ${staffColumns}`,
        [organizationId, staffId, request.status, context.referenceTime.toISOString(), request.expectedVersion]
      );
      await this.revokeSessions(transaction, { ...context, source: "WEB" }, { organizationId, membershipId: row.membershipId });
      await this.audit(transaction, context, { ...context, source: "WEB" }, { eventName: "staff.status.changed", organizationId, reasonCode: "STAFF_STATUS_CHANGED", targetType: "staff", targetId: staffId, metadata: { fromStatus: row.status, toStatus: request.status, expectedVersion: request.expectedVersion, newVersion: request.expectedVersion + 1 } });
      return mapStaff(result.rows[0] as StaffRow);
    });
  }

  async listRoles(context: TenantContext, organizationId: string): Promise<RoleAdministrationView[]> {
    this.validateTenantCandidate(context, organizationId);
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.requirePermission(transaction, context, "common.role.read", context.referenceTime);
      const result = await transaction.query<RoleRow>(
        `SELECT ${roleColumns}
         FROM common.roles AS role_record
         WHERE role_record.organization_id = $1::uuid
         ORDER BY role_record.role_key, role_record.id`,
        [organizationId]
      );
      const roles: RoleAdministrationView[] = [];
      for (const row of result.rows) roles.push(mapRole(row, await this.readRolePermissions(transaction, organizationId, row.id)));
      return roles;
    });
  }

  async createRole(context: TenantContext, organizationId: string, request: RoleCreateRequest): Promise<RoleAdministrationView> {
    this.validateTenantCandidate(context, organizationId);
    if (!ROLE_KEY_PATTERN.test(request.roleKey) || PROTECTED_ROLE_KEYS.includes(request.roleKey as never)) throw new TypeError("Invalid custom role key.");
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.lockOrganization(transaction, organizationId);
      await this.requirePermission(transaction, context, "common.role.create", context.referenceTime);
      const roleId = this.createUuid();
      const result = await this.translateKnownUniqueConflict(
        transaction,
        "roles_business_key",
        () => transaction.query<RoleRow>(
          `INSERT INTO common.roles AS role_record (
             id, organization_id, role_key, display_name, status, is_builtin, created_at, updated_at
           ) VALUES ($1::uuid, $2::uuid, $3, $4, 'ACTIVE', false, $5::timestamptz, $5::timestamptz)
           RETURNING ${roleColumns}`,
          [roleId, organizationId, request.roleKey, request.displayName, context.referenceTime.toISOString()]
        ),
        () => this.deny(
          transaction,
          context,
          { ...context, source: "WEB" },
          this.conflict(),
          "administration.mutation.denied",
          "role",
          roleId,
          organizationId
        )
      );
      await this.audit(transaction, context, { ...context, source: "WEB" }, { eventName: "role.created", organizationId, reasonCode: "ROLE_CREATED", targetType: "role", targetId: roleId, metadata: { newVersion: 1 } });
      return mapRole(result.rows[0] as RoleRow, []);
    });
  }

  async getRole(context: TenantContext, organizationId: string, roleId: string): Promise<RoleAdministrationView> {
    this.validateTenantCandidate(context, organizationId);
    opaqueId(roleId, "roleId");
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.requirePermission(transaction, context, "common.role.read", context.referenceTime);
      const result = await transaction.query<RoleRow>(
        `SELECT ${roleColumns}
         FROM common.roles AS role_record
         WHERE role_record.organization_id = $1::uuid AND role_record.id = $2::uuid`,
        [organizationId, roleId]
      );
      if (result.rows[0] === undefined) throw this.notFound();
      return mapRole(result.rows[0], await this.readRolePermissions(transaction, organizationId, roleId));
    });
  }

  async patchRole(context: TenantContext, organizationId: string, roleId: string, request: RolePatchRequest): Promise<RoleAdministrationView> {
    this.validateTenantCandidate(context, organizationId);
    opaqueId(roleId, "roleId");
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.lockOrganization(transaction, organizationId);
      await this.requirePermission(transaction, context, "common.role.edit", context.referenceTime);
      const role = await transaction.query<RoleRow>(
        `SELECT ${roleColumns}
         FROM common.roles AS role_record
         WHERE role_record.organization_id = $1::uuid AND role_record.id = $2::uuid
         FOR UPDATE`,
        [organizationId, roleId]
      );
      const current = role.rows[0];
      if (current === undefined) await this.denyMissingMutationTarget(transaction, context, { ...context, source: "WEB" }, "role");
      if (current.isBuiltin) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict("Protected built-in roles cannot be renamed or weakened."), "administration.mutation.denied", "role", roleId, organizationId);
      if (version(current.version) !== request.expectedVersion) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "role", roleId, organizationId, { expectedVersion: request.expectedVersion });
      const result = await transaction.query<RoleRow>(
        `UPDATE common.roles AS role_record
         SET display_name = $3, version = version + 1, updated_at = $4::timestamptz
         WHERE role_record.organization_id = $1::uuid AND role_record.id = $2::uuid AND role_record.version = $5
         RETURNING ${roleColumns}`,
        [organizationId, roleId, request.displayName, context.referenceTime.toISOString(), request.expectedVersion]
      );
      await this.audit(transaction, context, { ...context, source: "WEB" }, { eventName: "role.updated", organizationId, reasonCode: "ROLE_UPDATED", targetType: "role", targetId: roleId, metadata: { changedFields: ["displayName"], expectedVersion: request.expectedVersion, newVersion: request.expectedVersion + 1 } });
      return mapRole(result.rows[0] as RoleRow, await this.readRolePermissions(transaction, organizationId, roleId));
    });
  }

  async changeRoleStatus(context: TenantContext, organizationId: string, roleId: string, request: RoleStatusRequest): Promise<RoleAdministrationView> {
    this.validateTenantCandidate(context, organizationId);
    opaqueId(roleId, "roleId");
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.lockOrganization(transaction, organizationId);
      await this.requirePermission(transaction, context, "common.role.admin", context.referenceTime);
      const role = await transaction.query<RoleRow>(
        `SELECT ${roleColumns}
         FROM common.roles AS role_record
         WHERE role_record.organization_id = $1::uuid AND role_record.id = $2::uuid
         FOR UPDATE`,
        [organizationId, roleId]
      );
      const current = role.rows[0];
      if (current === undefined) await this.denyMissingMutationTarget(transaction, context, { ...context, source: "WEB" }, "role");
      if (current.isBuiltin) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict("Protected built-in roles cannot be archived or weakened."), "administration.mutation.denied", "role", roleId, organizationId);
      if (version(current.version) !== request.expectedVersion) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "role", roleId, organizationId, { expectedVersion: request.expectedVersion });
      const allowed =
        (current.status === "ACTIVE" && ["INACTIVE", "ARCHIVED"].includes(request.status)) ||
        (current.status === "INACTIVE" && ["ACTIVE", "ARCHIVED"].includes(request.status));
      if (!allowed) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "role", roleId, organizationId, { fromStatus: current.status, toStatus: request.status, expectedVersion: request.expectedVersion });
      if (request.status === "ACTIVE") {
        await this.requirePermission(transaction, context, "common.permission.assign", context.referenceTime);
        const actorPermissions = await this.effectivePermissions(transaction, organizationId, context.actingMembershipId);
        const rolePermissions = await this.readRolePermissions(transaction, organizationId, roleId);
        if (rolePermissions.some((permission) => !actorPermissions.has(permission))) {
          await this.deny(transaction, context, { ...context, source: "WEB" }, this.notFound(), "administration.mutation.denied", "role", roleId, organizationId);
        }
      }
      const result = await transaction.query<RoleRow>(
        `UPDATE common.roles AS role_record
         SET status = $3,
             archived_at = CASE WHEN $3 = 'ARCHIVED' THEN $4::timestamptz ELSE NULL END,
             version = version + 1,
             updated_at = $4::timestamptz
         WHERE role_record.organization_id = $1::uuid AND role_record.id = $2::uuid AND role_record.version = $5
         RETURNING ${roleColumns}`,
        [organizationId, roleId, request.status, context.referenceTime.toISOString(), request.expectedVersion]
      );
      await this.revokeSessions(transaction, { ...context, source: "WEB" }, { organizationId, roleId });
      await this.audit(transaction, context, { ...context, source: "WEB" }, { eventName: "role.status.changed", organizationId, reasonCode: "ROLE_STATUS_CHANGED", targetType: "role", targetId: roleId, metadata: { fromStatus: current.status, toStatus: request.status, expectedVersion: request.expectedVersion, newVersion: request.expectedVersion + 1 } });
      return mapRole(result.rows[0] as RoleRow, await this.readRolePermissions(transaction, organizationId, roleId));
    });
  }

  async mutateRolePermission(
    context: TenantContext,
    organizationId: string,
    roleId: string,
    permissionKey: string,
    request: RolePermissionMutationRequest,
    operation: "ASSIGN" | "REMOVE"
  ): Promise<RoleAdministrationView> {
    this.validateTenantCandidate(context, organizationId);
    opaqueId(roleId, "roleId");
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.lockOrganization(transaction, organizationId);
      await this.requirePermission(transaction, context, "common.permission.assign", context.referenceTime);
      const permission = await transaction.query(
        `SELECT 1
         FROM common.permission_catalog
         WHERE permission_key = $1
           AND status = 'ACTIVE'
           AND permission_key = ANY($2::text[])`,
        [permissionKey, [...COMMON_PERMISSION_CATALOGUE]]
      );
      if (permission.rowCount !== 1) {
        await this.denyMissingMutationTarget(transaction, context, { ...context, source: "WEB" }, "role");
      }
      const actorPermissions = await this.effectivePermissions(transaction, organizationId, context.actingMembershipId);
      if (!actorPermissions.has(permissionKey)) await this.deny(transaction, context, { ...context, source: "WEB" }, this.notFound(), "administration.mutation.denied", "role", roleId, organizationId);
      const role = await transaction.query<RoleRow>(
        `SELECT ${roleColumns}
         FROM common.roles AS role_record
         WHERE role_record.organization_id = $1::uuid AND role_record.id = $2::uuid
         FOR UPDATE`,
        [organizationId, roleId]
      );
      const current = role.rows[0];
      if (current === undefined) await this.denyMissingMutationTarget(transaction, context, { ...context, source: "WEB" }, "role");
      if (current.isBuiltin) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict("Protected built-in roles cannot be weakened."), "administration.mutation.denied", "role", roleId, organizationId);
      if (current.status !== "ACTIVE" || version(current.version) !== request.expectedVersion) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "role", roleId, organizationId, { expectedVersion: request.expectedVersion });
      const mapping = await transaction.query(
        `SELECT 1 FROM common.role_permissions
         WHERE organization_id = $1::uuid AND role_id = $2::uuid AND permission_key = $3`,
        [organizationId, roleId, permissionKey]
      );
      if (operation === "ASSIGN" && mapping.rowCount === 1) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "role", roleId, organizationId, { expectedVersion: request.expectedVersion });
      if (operation === "REMOVE" && mapping.rowCount === 0) {
        await this.denyMissingMutationTarget(transaction, context, { ...context, source: "WEB" }, "role");
      }
      if (operation === "ASSIGN") {
        await transaction.query(
          `INSERT INTO common.role_permissions (organization_id, role_id, permission_key, created_at)
           VALUES ($1::uuid, $2::uuid, $3, $4::timestamptz)`,
          [organizationId, roleId, permissionKey, context.referenceTime.toISOString()]
        );
      } else {
        await transaction.query(
          `DELETE FROM common.role_permissions
           WHERE organization_id = $1::uuid AND role_id = $2::uuid AND permission_key = $3`,
          [organizationId, roleId, permissionKey]
        );
      }
      const updated = await transaction.query<RoleRow>(
        `UPDATE common.roles AS role_record
         SET version = version + 1, updated_at = $3::timestamptz
         WHERE role_record.organization_id = $1::uuid AND role_record.id = $2::uuid
         RETURNING ${roleColumns}`,
        [organizationId, roleId, context.referenceTime.toISOString()]
      );
      await this.revokeSessions(transaction, { ...context, source: "WEB" }, { organizationId, roleId });
      await this.audit(transaction, context, { ...context, source: "WEB" }, { eventName: operation === "ASSIGN" ? "role.permission.assigned" : "role.permission.removed", organizationId, reasonCode: operation === "ASSIGN" ? "ROLE_PERMISSION_ASSIGNED" : "ROLE_PERMISSION_REMOVED", targetType: "role", targetId: roleId, metadata: { expectedVersion: request.expectedVersion, newVersion: request.expectedVersion + 1 } });
      return mapRole(updated.rows[0] as RoleRow, await this.readRolePermissions(transaction, organizationId, roleId));
    });
  }

  async mutateMembershipRole(
    context: TenantContext,
    organizationId: string,
    membershipId: string,
    roleId: string,
    request: MembershipRoleMutationRequest,
    operation: "ASSIGN" | "REMOVE"
  ): Promise<MembershipAdministrationView> {
    this.validateTenantCandidate(context, organizationId);
    opaqueId(membershipId, "membershipId");
    opaqueId(roleId, "roleId");
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.lockOrganization(transaction, organizationId);
      await this.requirePermission(transaction, context, "common.role.assign", context.referenceTime);
      const role = await transaction.query<RoleRow>(
        `SELECT ${roleColumns}
         FROM common.roles AS role_record
         WHERE role_record.organization_id = $1::uuid AND role_record.id = $2::uuid
         FOR UPDATE`,
        [organizationId, roleId]
      );
      const targetRole = role.rows[0];
      if (targetRole === undefined) await this.denyMissingMutationTarget(transaction, context, { ...context, source: "WEB" }, "role");
      const membership = await transaction.query<MembershipRow>(
        `SELECT ${membershipColumns}
         FROM common.memberships AS membership_record
         WHERE membership_record.organization_id = $1::uuid AND membership_record.id = $2::uuid
         FOR UPDATE`,
        [organizationId, membershipId]
      );
      const targetMembership = membership.rows[0];
      if (targetMembership === undefined) await this.denyMissingMutationTarget(transaction, context, { ...context, source: "WEB" }, "membership");
      if (version(targetRole.version) !== request.expectedRoleVersion || version(targetMembership.version) !== request.expectedMembershipVersion || targetRole.status !== "ACTIVE" || targetMembership.status !== "ACTIVE") await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "membership", membershipId, organizationId, { expectedVersion: request.expectedMembershipVersion });
      if (targetRole.isBuiltin) await this.requireActiveOwner(transaction, context, { ...context, source: "WEB" }, "role", roleId);
      if (
        operation === "ASSIGN" &&
        targetRole.isBuiltin &&
        !await this.isFullyActiveMembership(transaction, organizationId, membershipId)
      ) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict("Protected roles require a fully active user, membership and staff profile."), "administration.mutation.denied", "membership", membershipId, organizationId);
      const rolePermissions = new Set(await this.readRolePermissions(transaction, organizationId, roleId));
      const actorPermissions = await this.effectivePermissions(transaction, organizationId, context.actingMembershipId);
      if (!targetRole.isBuiltin && [...rolePermissions].some((permission) => !actorPermissions.has(permission))) await this.deny(transaction, context, { ...context, source: "WEB" }, this.notFound(), "administration.mutation.denied", "membership", membershipId, organizationId);
      if (operation === "ASSIGN" && membershipId === context.actingMembershipId && [...rolePermissions].some((permission) => !actorPermissions.has(permission))) await this.deny(transaction, context, { ...context, source: "WEB" }, this.notFound(), "administration.mutation.denied", "membership", membershipId, organizationId);
      const assignment = await transaction.query(
        `SELECT 1 FROM common.membership_roles
         WHERE organization_id = $1::uuid AND membership_id = $2::uuid AND role_id = $3::uuid`,
        [organizationId, membershipId, roleId]
      );
      if (operation === "ASSIGN" && assignment.rowCount === 1) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "membership", membershipId, organizationId);
      if (operation === "REMOVE" && assignment.rowCount === 0) {
        await this.denyMissingMutationTarget(transaction, context, { ...context, source: "WEB" }, "membership");
      }
      if (operation === "REMOVE" && targetRole.roleKey === "organization_owner") await this.protectOwner(transaction, context, { ...context, source: "WEB" }, organizationId, membershipId, "membership", membershipId);
      if (operation === "ASSIGN") {
        await transaction.query(
          `INSERT INTO common.membership_roles (organization_id, membership_id, role_id, created_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::timestamptz)`,
          [organizationId, membershipId, roleId, context.referenceTime.toISOString()]
        );
      } else {
        await transaction.query(
          `DELETE FROM common.membership_roles
           WHERE organization_id = $1::uuid AND membership_id = $2::uuid AND role_id = $3::uuid`,
          [organizationId, membershipId, roleId]
        );
      }
      const updated = await transaction.query<MembershipRow>(
        `UPDATE common.memberships AS membership_record
         SET version = version + 1, updated_at = $3::timestamptz
         WHERE membership_record.organization_id = $1::uuid AND membership_record.id = $2::uuid
         RETURNING ${membershipColumns}`,
        [organizationId, membershipId, context.referenceTime.toISOString()]
      );
      await this.revokeSessions(transaction, { ...context, source: "WEB" }, { organizationId, membershipId });
      await this.audit(transaction, context, { ...context, source: "WEB" }, { eventName: operation === "ASSIGN" ? "role.assignment.assigned" : "role.assignment.removed", organizationId, reasonCode: operation === "ASSIGN" ? "ROLE_ASSIGNMENT_ASSIGNED" : "ROLE_ASSIGNMENT_REMOVED", targetType: "membership", targetId: membershipId, metadata: { expectedVersion: request.expectedMembershipVersion, newVersion: request.expectedMembershipVersion + 1, relatedIds: [roleId] } });
      return mapMembership(updated.rows[0] as MembershipRow);
    });
  }

  async transferOwnership(context: TenantContext, organizationId: string, request: OwnershipTransferRequest): Promise<MembershipAdministrationView> {
    this.validateTenantCandidate(context, organizationId);
    opaqueId(request.replacementMembershipId, "replacementMembershipId");
    return this.executeTenant(context, organizationId, async (transaction) => {
      await this.lockOrganization(transaction, organizationId);
      await this.requireActiveOwner(transaction, context, { ...context, source: "WEB" }, "membership", request.replacementMembershipId);
      if (request.replacementMembershipId === context.actingMembershipId) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "membership", request.replacementMembershipId, organizationId);
      const roles = await this.assertProtectedRoleIntegrity(transaction, organizationId);
      const ownerRole = await transaction.query<{ version: string } & Record<string, unknown>>(
        "SELECT version FROM common.roles WHERE organization_id = $1::uuid AND id = $2::uuid FOR UPDATE",
        [organizationId, roles.ownerRoleId]
      );
      if (version(ownerRole.rows[0]?.version) !== request.expectedOwnerRoleVersion) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "role", roles.ownerRoleId, organizationId, { expectedVersion: request.expectedOwnerRoleVersion });
      const memberships = await transaction.query<MembershipRow>(
        `SELECT ${membershipColumns}
         FROM common.memberships AS membership_record
         WHERE membership_record.organization_id = $1::uuid
           AND membership_record.id = ANY($2::uuid[])
         ORDER BY membership_record.id
         FOR UPDATE`,
        [organizationId, [context.actingMembershipId, request.replacementMembershipId]]
      );
      const byId = new Map(memberships.rows.map((membership) => [membership.id, membership]));
      const owner = byId.get(context.actingMembershipId);
      const replacement = byId.get(request.replacementMembershipId);
      if (replacement === undefined) {
        return this.denyMissingMutationTarget(transaction, context, { ...context, source: "WEB" }, "membership");
      }
      if (owner === undefined || version(owner.version) !== request.expectedOwnerMembershipVersion || version(replacement.version) !== request.expectedReplacementMembershipVersion) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict(), "administration.mutation.denied", "membership", request.replacementMembershipId, organizationId);
      if (!await this.isFullyActiveMembership(transaction, organizationId, request.replacementMembershipId)) await this.deny(transaction, context, { ...context, source: "WEB" }, this.conflict("Ownership can transfer only to a fully active replacement."), "organization.owner.protection_denied", "membership", request.replacementMembershipId, organizationId);
      const existingReplacement = await transaction.query(
        `SELECT 1 FROM common.membership_roles
         WHERE organization_id = $1::uuid AND membership_id = $2::uuid AND role_id = $3::uuid`,
        [organizationId, request.replacementMembershipId, roles.ownerRoleId]
      );
      if (existingReplacement.rowCount === 0) {
        await transaction.query(
          `INSERT INTO common.membership_roles (organization_id, membership_id, role_id, created_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::timestamptz)`,
          [organizationId, request.replacementMembershipId, roles.ownerRoleId, context.referenceTime.toISOString()]
        );
      }
      await transaction.query(
        `DELETE FROM common.membership_roles
         WHERE organization_id = $1::uuid AND membership_id = $2::uuid AND role_id = $3::uuid`,
        [organizationId, context.actingMembershipId, roles.ownerRoleId]
      );
      await transaction.query(
        `UPDATE common.memberships
         SET version = version + 1, updated_at = $3::timestamptz
         WHERE organization_id = $1::uuid AND id = ANY($2::uuid[])`,
        [organizationId, [context.actingMembershipId, request.replacementMembershipId], context.referenceTime.toISOString()]
      );
      await this.revokeSessions(transaction, { ...context, source: "WEB" }, { organizationId, membershipId: context.actingMembershipId });
      await this.revokeSessions(transaction, { ...context, source: "WEB" }, { organizationId, membershipId: request.replacementMembershipId });
      await this.audit(transaction, context, { ...context, source: "WEB" }, { eventName: "organization.owner.transferred", organizationId, reasonCode: "OWNER_TRANSFERRED", targetType: "membership", targetId: request.replacementMembershipId, metadata: { relatedIds: [context.actingMembershipId, roles.ownerRoleId] } });
      const updated = await transaction.query<MembershipRow>(
        `SELECT ${membershipColumns}
         FROM common.memberships AS membership_record
         WHERE membership_record.organization_id = $1::uuid AND membership_record.id = $2::uuid`,
        [organizationId, request.replacementMembershipId]
      );
      return mapMembership(updated.rows[0] as MembershipRow);
    });
  }

  private async isFullyActiveMembership(
    transaction: CommonDatabaseTransaction,
    organizationId: string,
    membershipId: string
  ): Promise<boolean> {
    const result = await transaction.query(
      `SELECT 1
       FROM common.memberships AS membership_record
       JOIN common.users AS user_record ON user_record.id = membership_record.user_id
       JOIN common.staff_profiles AS staff_record
         ON staff_record.organization_id = membership_record.organization_id
        AND staff_record.membership_id = membership_record.id
       WHERE membership_record.organization_id = $1::uuid
         AND membership_record.id = $2::uuid
         AND membership_record.status = 'ACTIVE'
         AND membership_record.ended_on IS NULL
         AND user_record.status = 'ACTIVE'
         AND staff_record.employment_status = 'ACTIVE'
       FOR UPDATE OF membership_record, user_record, staff_record`,
      [organizationId, membershipId]
    );
    return result.rowCount === 1;
  }

  async listPermissions(context: TenantContext): Promise<PermissionCatalogueEntry[]> {
    return this.execute(async (transaction) => {
      await this.requirePermission(transaction, context, "common.permission.read", context.referenceTime);
      const result = await transaction.query<PermissionCatalogueEntry & Record<string, unknown>>(
        `SELECT
           permission_key AS "permissionKey",
           domain_name AS "domainName",
           resource_name AS "resourceName",
           action_name AS "actionName",
           description
         FROM common.permission_catalog
         WHERE status = 'ACTIVE'
           AND permission_key = ANY($1::text[])
         ORDER BY permission_key`,
        [[...COMMON_PERMISSION_CATALOGUE]]
      );
      return result.rows.map((row) => ({
        permissionKey: row.permissionKey,
        domainName: "common",
        resourceName: row.resourceName,
        actionName: row.actionName,
        description: row.description
      }));
    });
  }
}
