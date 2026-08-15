/** Common API contracts frozen on Day 6 and implemented by revised WP-001. */

export type Uuid = string;
export type IsoUtcTimestamp = string;
export type RequestId = string;
export type CorrelationId = string;

export const MEMBERSHIP_STATUSES = ["INVITED", "ACTIVE", "SUSPENDED", "ENDED"] as const;
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];

export const USER_STATUSES = ["ACTIVE", "DISABLED", "ARCHIVED"] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

export const ORGANIZATION_STATUSES = ["ACTIVE", "INACTIVE", "ARCHIVED"] as const;
export type OrganizationStatus = (typeof ORGANIZATION_STATUSES)[number];

export const SESSION_STATUSES = ["ACTIVE", "EXPIRED", "REVOKED"] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export interface RequestCorrelation {
  requestId: RequestId;
  correlationId: CorrelationId;
}

export interface UserSummary {
  id: Uuid;
  displayName: string;
  status: "ACTIVE";
}

export interface OrganizationSummary {
  id: Uuid;
  code: string;
  displayName: string;
  status: "ACTIVE";
}

export interface MembershipSummary {
  id: Uuid;
  organization: OrganizationSummary;
  status: "ACTIVE";
  joinedOn: string;
}

export interface ActiveOrganizationContext {
  organizationId: Uuid;
  membershipId: Uuid;
  selectedAt: IsoUtcTimestamp;
}

export interface SessionSummary {
  status: "ACTIVE";
  issuedAt: IsoUtcTimestamp;
  expiresAt: IsoUtcTimestamp;
  renewedAt?: IsoUtcTimestamp;
}

export interface AuthenticatedPrincipal {
  user: UserSummary;
  session: SessionSummary;
  eligibleMemberships: MembershipSummary[];
  activeOrganization: ActiveOrganizationContext | null;
  correlation: RequestCorrelation;
}

export interface SignInRequest {
  loginIdentifier: string;
  password: string;
}

export interface SelectActiveOrganizationRequest {
  organizationId: Uuid;
}

export interface ValidationIssue {
  code: string;
  field: string;
  message: string;
}

/** RFC 9457-compatible problem details with deterministic platform extensions. */
export interface ProblemDetailsBase {
  type: string;
  title: string;
  detail: string;
  instance?: string;
  correlationId: CorrelationId;
  requestId: RequestId;
  retryable: boolean;
  errors?: ValidationIssue[];
}

export const PROBLEM_CODES_BY_STATUS = {
  400: ["INVALID_REQUEST"],
  401: ["AUTHENTICATION_REQUIRED", "INVALID_CREDENTIALS", "SESSION_EXPIRED", "SESSION_REVOKED"],
  403: ["ACTIVE_ORGANIZATION_REQUIRED", "USER_INACTIVE", "ORGANIZATION_INACTIVE", "MEMBERSHIP_INACTIVE"],
  404: ["RESOURCE_NOT_FOUND"],
  409: ["STATE_CONFLICT"],
  422: ["VALIDATION_FAILED"],
  429: ["RATE_LIMITED"],
  500: ["INTERNAL_ERROR"]
} as const;

export type ProblemStatus = keyof typeof PROBLEM_CODES_BY_STATUS;
export type ProblemCodeByStatus = {
  [Status in ProblemStatus]: (typeof PROBLEM_CODES_BY_STATUS)[Status][number];
};

export type ProblemDetailsForStatus<Status extends ProblemStatus> = ProblemDetailsBase & {
  status: Status;
  code: ProblemCodeByStatus[Status];
};

export type ProblemDetails = {
  [Status in ProblemStatus]: ProblemDetailsForStatus<Status>;
}[ProblemStatus];

export const SECURITY_AUDIT_EVENT_NAMES = [
  "auth.sign_in.succeeded",
  "auth.sign_in.failed",
  "auth.sign_out.succeeded",
  "auth.session.renewed",
  "auth.session.expired",
  "auth.session.revoked",
  "organization.context.selected",
  "organization.context.selection_denied",
  "organization.membership.access_denied"
] as const;
export type SecurityAuditEventName = (typeof SECURITY_AUDIT_EVENT_NAMES)[number];

export const SECURITY_AUDIT_OUTCOMES = ["SUCCEEDED", "FAILED", "DENIED"] as const;
export type SecurityAuditOutcome = (typeof SECURITY_AUDIT_OUTCOMES)[number];

export const SECURITY_AUDIT_SOURCES = ["WEB", "MOBILE", "API", "SYSTEM"] as const;
export type SecurityAuditSource = (typeof SECURITY_AUDIT_SOURCES)[number];

export const SECURITY_AUDIT_RULES = {
  "auth.sign_in.succeeded": { outcomes: ["SUCCEEDED"], reasonCodes: ["AUTHENTICATED"] },
  "auth.sign_in.failed": { outcomes: ["FAILED"], reasonCodes: ["INVALID_CREDENTIALS", "RATE_LIMITED"] },
  "auth.sign_out.succeeded": { outcomes: ["SUCCEEDED"], reasonCodes: ["SESSION_REVOKED", "SESSION_ABSENT"] },
  "auth.session.renewed": { outcomes: ["SUCCEEDED"], reasonCodes: ["SESSION_RENEWED"] },
  "auth.session.expired": { outcomes: ["FAILED"], reasonCodes: ["SESSION_EXPIRED"] },
  "auth.session.revoked": { outcomes: ["FAILED"], reasonCodes: ["SESSION_REVOKED"] },
  "organization.context.selected": { outcomes: ["SUCCEEDED"], reasonCodes: ["CONTEXT_SELECTED"] },
  "organization.context.selection_denied": {
    outcomes: ["DENIED"],
    reasonCodes: ["USER_INACTIVE", "ORGANIZATION_INACTIVE", "MEMBERSHIP_INACTIVE", "RESOURCE_NOT_FOUND"]
  },
  "organization.membership.access_denied": {
    outcomes: ["DENIED"],
    reasonCodes: ["MEMBERSHIP_INACTIVE", "ACTIVE_ORGANIZATION_REQUIRED", "RESOURCE_NOT_FOUND"]
  }
} as const satisfies Record<SecurityAuditEventName, {
  outcomes: readonly SecurityAuditOutcome[];
  reasonCodes: readonly string[];
}>;

export interface SecurityAuditActor {
  userId: Uuid;
  membershipId?: Uuid;
}

export interface SecurityAuditSubject {
  type: "USER" | "SESSION" | "ORGANIZATION" | "MEMBERSHIP";
  id?: Uuid;
}

/** Day 6 freezes no public audit-metadata keys; later additions require a reviewed contract revision. */
export type SafeAuditMetadata = Record<string, never>;

type SecurityAuditEventBase<
  EventName extends SecurityAuditEventName,
  Outcome extends SecurityAuditOutcome,
  ReasonCode extends string,
  Actor extends SecurityAuditActor | null,
  Subject extends SecurityAuditSubject,
  OrganizationContext extends { organizationId?: Uuid } = { organizationId?: Uuid }
> = {
  eventName: EventName;
  actor: Actor;
  subject: Subject;
  outcome: Outcome;
  reasonCode: ReasonCode;
  occurredAt: IsoUtcTimestamp;
  correlationId: CorrelationId;
  requestId: RequestId;
  source: SecurityAuditSource;
  safeMetadata: SafeAuditMetadata;
} & OrganizationContext;

type RequiredSubject<Type extends SecurityAuditSubject["type"]> = { type: Type; id: Uuid };
type OptionalSubject<Type extends SecurityAuditSubject["type"]> = { type: Type; id?: Uuid };

export type SecurityAuditEvent =
  | SecurityAuditEventBase<"auth.sign_in.succeeded", "SUCCEEDED", "AUTHENTICATED", SecurityAuditActor, RequiredSubject<"USER">>
  | SecurityAuditEventBase<"auth.sign_in.failed", "FAILED", "INVALID_CREDENTIALS" | "RATE_LIMITED", SecurityAuditActor | null, OptionalSubject<"USER">>
  | SecurityAuditEventBase<"auth.sign_out.succeeded", "SUCCEEDED", "SESSION_REVOKED" | "SESSION_ABSENT", SecurityAuditActor | null, OptionalSubject<"SESSION">>
  | SecurityAuditEventBase<"auth.session.renewed", "SUCCEEDED", "SESSION_RENEWED", SecurityAuditActor, RequiredSubject<"SESSION">>
  | SecurityAuditEventBase<"auth.session.expired", "FAILED", "SESSION_EXPIRED", SecurityAuditActor | null, RequiredSubject<"SESSION">>
  | SecurityAuditEventBase<"auth.session.revoked", "FAILED", "SESSION_REVOKED", SecurityAuditActor | null, RequiredSubject<"SESSION">>
  | SecurityAuditEventBase<
      "organization.context.selected",
      "SUCCEEDED",
      "CONTEXT_SELECTED",
      SecurityAuditActor,
      RequiredSubject<"ORGANIZATION">,
      { organizationId: Uuid }
    >
  | SecurityAuditEventBase<
      "organization.context.selection_denied",
      "DENIED",
      "USER_INACTIVE" | "ORGANIZATION_INACTIVE" | "MEMBERSHIP_INACTIVE" | "RESOURCE_NOT_FOUND",
      SecurityAuditActor,
      OptionalSubject<"ORGANIZATION">
    >
  | SecurityAuditEventBase<
      "organization.membership.access_denied",
      "DENIED",
      "MEMBERSHIP_INACTIVE" | "ACTIVE_ORGANIZATION_REQUIRED" | "RESOURCE_NOT_FOUND",
      SecurityAuditActor,
      OptionalSubject<"MEMBERSHIP">
    >;

type IsAssignable<Subject, Target> = [Subject] extends [Target] ? true : false;
type ExpectTrue<Value extends true> = Value;
type ProblemStatusCodePair = ProblemDetails extends infer Problem
  ? Problem extends ProblemDetails
    ? Pick<Problem, "status" | "code">
    : never
  : never;
type SecurityAuditEventRule = SecurityAuditEvent extends infer Event
  ? Event extends SecurityAuditEvent
    ? Pick<Event, "eventName" | "outcome" | "reasonCode">
    : never
  : never;
type SuccessfulSignInAuditEvent = Extract<SecurityAuditEvent, { eventName: "auth.sign_in.succeeded" }>;
type SelectedOrganizationAuditEvent = Extract<SecurityAuditEvent, { eventName: "organization.context.selected" }>;

/** Compile-time regression checks: invalid status/code and event/outcome/reason pairs must remain unrepresentable. */
export type CommonApiStaticContractChecks = readonly [
  ExpectTrue<IsAssignable<{ status: 404; code: "RESOURCE_NOT_FOUND" }, ProblemStatusCodePair>>,
  ExpectTrue<
    IsAssignable<{ status: 404; code: "MEMBERSHIP_INACTIVE" }, ProblemStatusCodePair> extends false ? true : false
  >,
  ExpectTrue<
    IsAssignable<
      { eventName: "auth.sign_in.succeeded"; outcome: "SUCCEEDED"; reasonCode: "AUTHENTICATED" },
      SecurityAuditEventRule
    >
  >,
  ExpectTrue<
    IsAssignable<
      { eventName: "auth.sign_in.succeeded"; outcome: "FAILED"; reasonCode: "INVALID_CREDENTIALS" },
      SecurityAuditEventRule
    > extends false
      ? true
      : false
  >,
  ExpectTrue<null extends SuccessfulSignInAuditEvent["actor"] ? false : true>,
  ExpectTrue<IsAssignable<{}, Pick<SelectedOrganizationAuditEvent, "organizationId">> extends false ? true : false>
];

export const SESSION_COOKIE_CONTRACT = {
  name: "__Host-platform_session",
  httpOnly: true,
  secureInProduction: true,
  sameSite: "Lax",
  path: "/",
  hostOnly: true,
  boundedLifetime: true,
  rotatedOnRenewal: true,
  revokedOnSignOut: true,
  clearing: {
    emptyValue: true,
    maxAgeSeconds: 0,
    expiresInPast: true,
    preserveAttributes: true
  }
} as const;

export const CSRF_HEADER_NAME = "X-CSRF-Token" as const;
export const CSRF_BOOTSTRAP_PATH = "/api/v1/auth/csrf" as const;
export const CSRF_PROOF_CONTRACT = {
  signed: true,
  boundedLifetime: true,
  sessionIndependent: true,
  obtainedFromSameOriginBootstrap: true,
  validatedWhenSessionAbsent: true,
  defaultLifetimeSeconds: 900,
  maximumLifetimeSeconds: 1800,
  randomBits: 256,
  responseHeader: CSRF_HEADER_NAME,
  responseBodyExcluded: true,
  runtimeIssuanceDeferred: false
} as const;

export const SESSION_RUNTIME_POLICY = {
  tokenBits: 256,
  digestOnlyStorage: true,
  idleLifetimeSeconds: 1800,
  absoluteLifetimeSeconds: 28800,
  maximumActiveWebSessions: 5,
  absoluteLifetimeExtendedOnRenewal: false,
  initialActiveOrganization: null
} as const;

export const AUTHENTICATION_THROTTLE_POLICY = {
  identifierFailures: 10,
  sourceFailures: 50,
  windowSeconds: 900,
  cooldownSeconds: 900,
  databaseBacked: true,
  rawKeysStored: false
} as const;
