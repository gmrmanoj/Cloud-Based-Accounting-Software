import {
  COMMON_PERMISSION_CATALOGUE,
  MEMBERSHIP_STATUSES,
  ORGANIZATION_STATUSES,
  PROBLEM_CODES_BY_STATUS,
  SECURITY_AUDIT_EVENT_NAMES,
  SECURITY_AUDIT_OUTCOMES,
  SECURITY_AUDIT_RULES,
  SECURITY_AUDIT_SOURCES,
  SESSION_STATUSES,
  STAFF_STATUSES,
  ROLE_STATUSES,
  USER_STATUSES,
  type AuthenticatedPrincipal,
  type IsoUtcTimestamp,
  type MembershipPatchRequest,
  type MembershipRoleMutationRequest,
  type MembershipStatusRequest,
  type OrganizationPatchRequest,
  type OrganizationStatusRequest,
  type OwnershipTransferRequest,
  type ProblemDetails,
  type ProblemStatus,
  type RoleCreateRequest,
  type RolePatchRequest,
  type RolePermissionMutationRequest,
  type RoleStatusRequest,
  type SecurityAuditEvent,
  type SelectActiveOrganizationRequest,
  type SignInRequest,
  type StaffCreateRequest,
  type StaffPatchRequest,
  type StaffStatusRequest,
  type ValidationIssue
} from "./common-api.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UTC_TIMESTAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;
const BUSINESS_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ORGANIZATION_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/;
const ROLE_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const STAFF_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PERMISSION_KEY_PATTERN = /^[a-z]+\.[a-z_]+\.[a-z_]+$/;
const MACHINE_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,127}$/;
const RAW_LOGIN_IDENTIFIER_PATTERN = /^(?=.*\S).+$/u;
const PROHIBITED_LOGIN_IDENTIFIER_CHARACTER_PATTERN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;
const PROHIBITED_PUBLIC_FIELD_PATTERN =
  /(?:password|passwordhash|access.?token|refresh.?token|session.?token|cookie|secret|credential|recovery.?token|storage.?key|login.?identifier|username|email)/i;
const PROBLEM_STATUSES = [400, 401, 403, 404, 409, 422, 429, 500] as const;
const MAX_PUBLIC_INSPECTION_DEPTH = 16;
const MAX_PUBLIC_INSPECTION_NODES = 256;
const MAX_PUBLIC_INSPECTION_PROPERTIES = 1_024;
const OBJECT_PROTOTYPE_KEYS = new Set([
  "constructor",
  "__defineGetter__",
  "__defineSetter__",
  "hasOwnProperty",
  "__lookupGetter__",
  "__lookupSetter__",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toString",
  "valueOf",
  "__proto__",
  "toLocaleString"
]);
const ARRAY_PROTOTYPE_STRING_KEYS = new Set([
  "length",
  "constructor",
  "at",
  "concat",
  "copyWithin",
  "fill",
  "find",
  "findIndex",
  "findLast",
  "findLastIndex",
  "lastIndexOf",
  "pop",
  "push",
  "reverse",
  "shift",
  "unshift",
  "slice",
  "sort",
  "splice",
  "includes",
  "indexOf",
  "join",
  "keys",
  "entries",
  "values",
  "forEach",
  "filter",
  "flat",
  "flatMap",
  "map",
  "every",
  "some",
  "reduce",
  "reduceRight",
  "toReversed",
  "toSorted",
  "toSpliced",
  "with",
  "toLocaleString",
  "toString"
]);
const URI_ASCII_PATTERN = /^[\x21-\x7e]+$/;
const URI_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*$/;
const URI_PCHAR_SEQUENCE_PATTERN = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})*$/;
const URI_PCHAR_WITHOUT_COLON_SEQUENCE_PATTERN = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=@]|%[0-9A-Fa-f]{2})*$/;
const URI_QUERY_OR_FRAGMENT_PATTERN = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})*$/;
const URI_USER_INFO_PATTERN = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:]|%[0-9A-Fa-f]{2})*$/;
const URI_REGISTERED_NAME_PATTERN = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=]|%[0-9A-Fa-f]{2})*$/;
const URI_IPV_FUTURE_PATTERN = /^[vV][0-9A-Fa-f]+\.[A-Za-z0-9\-._~!$&'()*+,;=:]+$/;

export interface ValidationSuccess<T> {
  valid: true;
  value: T;
}

export interface ValidationFailure {
  valid: false;
  issues: ValidationIssue[];
}

export type ValidationResult<T> = ValidationSuccess<T> | ValidationFailure;

type InspectedRecord = ReadonlyMap<string, unknown>;

interface ParsedTimestamp {
  orderKey: string;
}

const hasExactPrototypeKeys = (
  prototype: object,
  expectedStrings: ReadonlySet<string>,
  expectedSymbols: ReadonlySet<symbol> = new Set()
) => {
  const keys = Reflect.ownKeys(prototype);
  return (
    keys.length === expectedStrings.size + expectedSymbols.size &&
    keys.every((key) => (typeof key === "string" ? expectedStrings.has(key) : expectedSymbols.has(key)))
  );
};

const hasSupportedObjectPrototype = () =>
  Object.getPrototypeOf(Object.prototype) === null && hasExactPrototypeKeys(Object.prototype, OBJECT_PROTOTYPE_KEYS);

const hasSupportedArrayPrototype = () =>
  Object.getPrototypeOf(Array.prototype) === Object.prototype &&
  hasExactPrototypeKeys(Array.prototype, ARRAY_PROTOTYPE_STRING_KEYS, new Set([Symbol.iterator, Symbol.unscopables]));

/**
 * JSON-facing objects may deliberately use Object.prototype or a null prototype.
 * Custom/class/polluted prototypes, symbols, non-enumerable fields and accessors are rejected.
 */
const inspectPlainRecord = (value: unknown): InspectedRecord | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return null;
  if (prototype === Object.prototype && !hasSupportedObjectPrototype()) return null;

  const inspected = new Map<string, unknown>();
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return null;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !Object.hasOwn(descriptor, "value") ||
      descriptor.get !== undefined ||
      descriptor.set !== undefined
    ) {
      return null;
    }
    inspected.set(key, descriptor.value);
  }
  return inspected;
};

const inspectJsonArray = (value: unknown): readonly unknown[] | null => {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
  if (!hasSupportedObjectPrototype() || !hasSupportedArrayPrototype()) return null;
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  if (
    lengthDescriptor === undefined ||
    !Object.hasOwn(lengthDescriptor, "value") ||
    typeof lengthDescriptor.value !== "number" ||
    !Number.isSafeInteger(lengthDescriptor.value)
  ) {
    return null;
  }

  const length = lengthDescriptor.value;
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.some((key) => typeof key !== "string" || (key !== "length" && !/^(?:0|[1-9]\d*)$/.test(key)))) {
    return null;
  }
  if (ownKeys.length !== length + 1) return null;

  const inspected: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !Object.hasOwn(descriptor, "value") ||
      descriptor.get !== undefined ||
      descriptor.set !== undefined
    ) {
      return null;
    }
    inspected.push(descriptor.value);
  }
  return inspected;
};

const hasExactKeys = (value: InspectedRecord, required: readonly string[], optional: readonly string[] = []) => {
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => value.has(key)) && [...value.keys()].every((key) => allowed.has(key));
};

const codePointLength = (value: string) => [...value].length;

const isBoundedString = (value: unknown, maximum: number): value is string =>
  typeof value === "string" && codePointLength(value) <= maximum && value.trim().length > 0;

const isUnpaddedBoundedString = (value: unknown, maximum: number): value is string =>
  isBoundedString(value, maximum) && value.trim() === value;

const includes = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === "string" && values.some((candidate) => candidate === value);

const includesString = (values: readonly string[], value: unknown): value is string =>
  typeof value === "string" && values.includes(value);

const isProblemStatus = (value: unknown): value is ProblemStatus =>
  typeof value === "number" && Number.isInteger(value) && PROBLEM_STATUSES.some((status) => status === value);

const isLeapYear = (year: number) => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);

const daysInMonth = (year: number, month: number) => {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
};

const hasValidDateParts = (year: number, month: number, day: number) =>
  year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);

const parseIsoUtcTimestamp = (value: unknown): ParsedTimestamp | null => {
  if (typeof value !== "string") return null;
  const parts = value.match(UTC_TIMESTAMP_PATTERN);
  if (parts === null) return null;
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const hour = Number(parts[4]);
  const minute = Number(parts[5]);
  const second = Number(parts[6]);
  if (
    !hasValidDateParts(year, month, day) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  const fraction = (parts[7] ?? "").padEnd(9, "0");
  return {
    orderKey: parts[1] + parts[2] + parts[3] + parts[4] + parts[5] + parts[6] + fraction
  };
};

const compareTimestamps = (left: ParsedTimestamp, right: ParsedTimestamp) =>
  left.orderKey < right.orderKey ? -1 : left.orderKey > right.orderKey ? 1 : 0;

export const isUuid = (value: unknown): value is string => typeof value === "string" && UUID_PATTERN.test(value);

export const isIsoUtcTimestamp = (value: unknown): value is string => parseIsoUtcTimestamp(value) !== null;

export const isBusinessDate = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  const parts = value.match(BUSINESS_DATE_PATTERN);
  return (
    parts !== null &&
    hasValidDateParts(Number(parts[1]), Number(parts[2]), Number(parts[3]))
  );
};

export const isMembershipStatus = (value: unknown) => includes(MEMBERSHIP_STATUSES, value);
export const isUserStatus = (value: unknown) => includes(USER_STATUSES, value);
export const isOrganizationStatus = (value: unknown) => includes(ORGANIZATION_STATUSES, value);
export const isSessionStatus = (value: unknown) => includes(SESSION_STATUSES, value);

export const containsProhibitedPublicField = (value: unknown): boolean => {
  const pending: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  const inspectedObjects = new WeakSet<object>();
  let inspectedNodes = 0;
  let inspectedProperties = 0;

  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined || typeof current.value !== "object" || current.value === null) continue;
    if (
      current.depth > MAX_PUBLIC_INSPECTION_DEPTH ||
      inspectedObjects.has(current.value) ||
      ++inspectedNodes > MAX_PUBLIC_INSPECTION_NODES
    ) {
      return true;
    }
    inspectedObjects.add(current.value);

    if (Array.isArray(current.value)) {
      const values = inspectJsonArray(current.value);
      if (values === null || (inspectedProperties += values.length) > MAX_PUBLIC_INSPECTION_PROPERTIES) {
        return true;
      }
      for (const nested of values) pending.push({ value: nested, depth: current.depth + 1 });
      continue;
    }

    const record = inspectPlainRecord(current.value);
    if (record === null || (inspectedProperties += record.size) > MAX_PUBLIC_INSPECTION_PROPERTIES) {
      return true;
    }
    for (const [key, nested] of record) {
      if (PROHIBITED_PUBLIC_FIELD_PATTERN.test(key)) return true;
      pending.push({ value: nested, depth: current.depth + 1 });
    }
  }
  return false;
};

const isIpv4Address = (value: string) => {
  const octets = value.split(".");
  return (
    octets.length === 4 &&
    octets.every(
      (octet) =>
        /^(?:0|[1-9]\d{0,2})$/.test(octet) && Number(octet) >= 0 && Number(octet) <= 255
    )
  );
};

const ipv6H16Count = (parts: readonly string[]) => {
  if (parts.length === 0) return 0;
  return parts.every((part) => /^[0-9A-Fa-f]{1,4}$/.test(part)) ? parts.length : null;
};

const ipv6TerminalPartCount = (parts: readonly string[]) => {
  const dottedIndexes = parts.flatMap((part, index) => (part.includes(".") ? [index] : []));
  if (dottedIndexes.length === 0) return ipv6H16Count(parts);
  if (dottedIndexes.length !== 1 || dottedIndexes[0] !== parts.length - 1) return null;
  const ipv4Tail = parts.at(-1);
  const h16Count = ipv6H16Count(parts.slice(0, -1));
  return ipv4Tail !== undefined && isIpv4Address(ipv4Tail) && h16Count !== null ? h16Count + 2 : null;
};

const isIpv6Address = (value: string) => {
  if (value.length === 0 || !/^[0-9A-Fa-f:.]+$/.test(value)) return false;
  const compressionIndex = value.indexOf("::");
  if (compressionIndex !== value.lastIndexOf("::")) return false;

  if (compressionIndex === -1) {
    const count = ipv6TerminalPartCount(value.split(":"));
    return count === 8;
  }

  const left = value.slice(0, compressionIndex);
  const right = value.slice(compressionIndex + 2);
  const leftCount = ipv6H16Count(left === "" ? [] : left.split(":"));
  const rightCount = ipv6TerminalPartCount(right === "" ? [] : right.split(":"));
  return leftCount !== null && rightCount !== null && leftCount + rightCount < 8;
};

const isIpLiteral = (value: string) => isIpv6Address(value) || URI_IPV_FUTURE_PATTERN.test(value);

const isAuthority = (value: string) => {
  const firstAt = value.indexOf("@");
  if (firstAt !== value.lastIndexOf("@")) return false;
  const hostAndPort = firstAt === -1 ? value : value.slice(firstAt + 1);
  if (firstAt !== -1 && !URI_USER_INFO_PATTERN.test(value.slice(0, firstAt))) return false;

  if (hostAndPort.startsWith("[")) {
    const closingBracket = hostAndPort.indexOf("]");
    if (closingBracket === -1 || !isIpLiteral(hostAndPort.slice(1, closingBracket))) return false;
    const suffix = hostAndPort.slice(closingBracket + 1);
    return suffix === "" || /^:\d*$/.test(suffix);
  }

  if (hostAndPort.includes("[") || hostAndPort.includes("]")) return false;
  const firstColon = hostAndPort.indexOf(":");
  if (firstColon !== hostAndPort.lastIndexOf(":")) return false;
  const host = firstColon === -1 ? hostAndPort : hostAndPort.slice(0, firstColon);
  const port = firstColon === -1 ? undefined : hostAndPort.slice(firstColon + 1);
  return URI_REGISTERED_NAME_PATTERN.test(host) && (port === undefined || /^\d*$/.test(port));
};

const isPathAbempty = (value: string) =>
  value === "" || (value.startsWith("/") && value.slice(1).split("/").every((segment) => URI_PCHAR_SEQUENCE_PATTERN.test(segment)));

const isPathAbsolute = (value: string) =>
  value.startsWith("/") &&
  !value.startsWith("//") &&
  value.slice(1).split("/").every((segment) => URI_PCHAR_SEQUENCE_PATTERN.test(segment));

const isPathRootless = (value: string) => {
  const segments = value.split("/");
  return segments[0].length > 0 && segments.every((segment) => URI_PCHAR_SEQUENCE_PATTERN.test(segment));
};

const isPathNoScheme = (value: string) => {
  const segments = value.split("/");
  return (
    segments[0].length > 0 &&
    URI_PCHAR_WITHOUT_COLON_SEQUENCE_PATTERN.test(segments[0]) &&
    segments.slice(1).every((segment) => URI_PCHAR_SEQUENCE_PATTERN.test(segment))
  );
};

const splitAuthorityAndPath = (value: string) => {
  const slashIndex = value.indexOf("/", 2);
  return slashIndex === -1
    ? { authority: value.slice(2), path: "" }
    : { authority: value.slice(2, slashIndex), path: value.slice(slashIndex) };
};

const hasValidAuthorityAndPath = (value: string) => {
  const { authority, path } = splitAuthorityAndPath(value);
  return isAuthority(authority) && isPathAbempty(path);
};

const hasValidHierPart = (value: string) => {
  if (value.startsWith("//")) return hasValidAuthorityAndPath(value);
  if (value === "") return true;
  if (value.startsWith("/")) return isPathAbsolute(value);
  return isPathRootless(value);
};

const hasValidRelativePart = (value: string) => {
  if (value.startsWith("//")) return hasValidAuthorityAndPath(value);
  if (value === "") return true;
  if (value.startsWith("/")) return isPathAbsolute(value);
  return isPathNoScheme(value);
};

export const isUriReference = (value: unknown): value is string => {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 2_048 ||
    !URI_ASCII_PATTERN.test(value)
  ) {
    return false;
  }

  const fragmentIndex = value.indexOf("#");
  if (fragmentIndex !== value.lastIndexOf("#")) return false;
  const withoutFragment = fragmentIndex === -1 ? value : value.slice(0, fragmentIndex);
  const fragment = fragmentIndex === -1 ? undefined : value.slice(fragmentIndex + 1);
  if (fragment !== undefined && !URI_QUERY_OR_FRAGMENT_PATTERN.test(fragment)) return false;

  const queryIndex = withoutFragment.indexOf("?");
  const pathAndAuthority = queryIndex === -1 ? withoutFragment : withoutFragment.slice(0, queryIndex);
  const query = queryIndex === -1 ? undefined : withoutFragment.slice(queryIndex + 1);
  if (query !== undefined && !URI_QUERY_OR_FRAGMENT_PATTERN.test(query)) return false;

  const schemeSeparator = pathAndAuthority.indexOf(":");
  if (schemeSeparator !== -1) {
    const scheme = pathAndAuthority.slice(0, schemeSeparator);
    if (URI_SCHEME_PATTERN.test(scheme)) {
      return hasValidHierPart(pathAndAuthority.slice(schemeSeparator + 1));
    }
  }
  return hasValidRelativePart(pathAndAuthority);
};

export const validateSignInRequest = (value: unknown): ValidationResult<SignInRequest> => {
  const record = inspectPlainRecord(value);
  if (record === null || !hasExactKeys(record, ["loginIdentifier", "password"])) {
    return {
      valid: false,
      issues: [{ code: "INVALID_REQUEST", field: "$", message: "Only loginIdentifier and password are accepted." }]
    };
  }
  const rawLoginIdentifier = record.get("loginIdentifier");
  const rawPassword = record.get("password");
  const normalizedLoginIdentifier =
    typeof rawLoginIdentifier === "string"
      ? rawLoginIdentifier.trim().normalize("NFKC").toLocaleLowerCase("en-US")
      : "";
  const password = typeof rawPassword === "string" ? rawPassword : "";
  const issues: ValidationIssue[] = [];
  if (
    typeof rawLoginIdentifier !== "string" ||
    codePointLength(rawLoginIdentifier) === 0 ||
    codePointLength(rawLoginIdentifier) > 320 ||
    !RAW_LOGIN_IDENTIFIER_PATTERN.test(rawLoginIdentifier) ||
    PROHIBITED_LOGIN_IDENTIFIER_CHARACTER_PATTERN.test(rawLoginIdentifier) ||
    codePointLength(normalizedLoginIdentifier) > 320 ||
    PROHIBITED_LOGIN_IDENTIFIER_CHARACTER_PATTERN.test(normalizedLoginIdentifier)
  ) {
    issues.push({
      code: "INVALID_LOGIN_IDENTIFIER",
      field: "loginIdentifier",
      message: "A login identifier of at most 320 raw characters is required."
    });
  }
  if (password.length === 0 || codePointLength(password) > 1_024) {
    issues.push({ code: "INVALID_PASSWORD_INPUT", field: "password", message: "A password input is required." });
  }
  return issues.length
    ? { valid: false, issues }
    : { valid: true, value: { loginIdentifier: normalizedLoginIdentifier, password } };
};

export const validateOrganizationSelection = (value: unknown): ValidationResult<SelectActiveOrganizationRequest> => {
  const record = inspectPlainRecord(value);
  const organizationId = record?.get("organizationId");
  if (record === null || !hasExactKeys(record, ["organizationId"]) || !isUuid(organizationId)) {
    return {
      valid: false,
      issues: [{ code: "INVALID_UUID", field: "organizationId", message: "organizationId must be a canonical lowercase UUID." }]
    };
  }
  return { valid: true, value: { organizationId } };
};

const invalidAdministrationRequest = (field: string, message: string): ValidationFailure => ({
  valid: false,
  issues: [{ code: "INVALID_ADMINISTRATION_REQUEST", field, message }]
});

const isPositiveVersion = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const isOptionalBoundedString = (value: unknown, maximum: number): value is string | undefined =>
  value === undefined || isBoundedString(value, maximum);

export const isPermissionKey = (value: unknown): value is string =>
  typeof value === "string" && PERMISSION_KEY_PATTERN.test(value);

export const isApprovedCommonPermissionKey = (
  value: unknown
): value is (typeof COMMON_PERMISSION_CATALOGUE)[number] => includes(COMMON_PERMISSION_CATALOGUE, value);

export const validateOrganizationPatch = (value: unknown): ValidationResult<OrganizationPatchRequest> => {
  const record = inspectPlainRecord(value);
  if (
    record === null ||
    !hasExactKeys(record, ["expectedVersion"], ["legalName", "displayName", "timezone", "defaultCurrency"])
  ) return invalidAdministrationRequest("$", "Only approved organization fields are accepted.");
  const legalName = record.get("legalName");
  const displayName = record.get("displayName");
  const timezone = record.get("timezone");
  const defaultCurrency = record.get("defaultCurrency");
  if (!isPositiveVersion(record.get("expectedVersion"))) return invalidAdministrationRequest("expectedVersion", "A positive integer version is required.");
  if (record.size === 1) return invalidAdministrationRequest("$", "At least one organization field must change.");
  if (!isOptionalBoundedString(legalName, 200)) return invalidAdministrationRequest("legalName", "legalName must be a non-empty string of at most 200 characters.");
  if (!isOptionalBoundedString(displayName, 200)) return invalidAdministrationRequest("displayName", "displayName must be a non-empty string of at most 200 characters.");
  if (!isOptionalBoundedString(timezone, 100)) return invalidAdministrationRequest("timezone", "timezone must be a non-empty string of at most 100 characters.");
  if (defaultCurrency !== undefined && (typeof defaultCurrency !== "string" || !/^[A-Z]{3}$/.test(defaultCurrency))) return invalidAdministrationRequest("defaultCurrency", "defaultCurrency must be an uppercase three-letter code.");
  return {
    valid: true,
    value: {
      expectedVersion: record.get("expectedVersion") as number,
      ...(legalName === undefined ? {} : { legalName }),
      ...(displayName === undefined ? {} : { displayName }),
      ...(timezone === undefined ? {} : { timezone }),
      ...(defaultCurrency === undefined ? {} : { defaultCurrency })
    }
  };
};

export const validateOrganizationStatus = (value: unknown): ValidationResult<OrganizationStatusRequest> => {
  const record = inspectPlainRecord(value);
  const status = record?.get("status");
  if (record === null || !hasExactKeys(record, ["expectedVersion", "status"]) || !isPositiveVersion(record.get("expectedVersion")) || (status !== "INACTIVE" && status !== "ARCHIVED")) {
    return invalidAdministrationRequest("$", "A positive expectedVersion and an INACTIVE or ARCHIVED status are required.");
  }
  return { valid: true, value: { expectedVersion: record.get("expectedVersion") as number, status } };
};

export const validateMembershipPatch = (value: unknown): ValidationResult<MembershipPatchRequest> => {
  const record = inspectPlainRecord(value);
  const reference = record?.get("administrativeReference");
  if (record === null || !hasExactKeys(record, ["expectedVersion", "administrativeReference"])) return invalidAdministrationRequest("$", "Only expectedVersion and administrativeReference are accepted.");
  if (!isPositiveVersion(record.get("expectedVersion"))) return invalidAdministrationRequest("expectedVersion", "A positive integer version is required.");
  if (reference !== null && !isUnpaddedBoundedString(reference, 128)) return invalidAdministrationRequest("administrativeReference", "administrativeReference must be null or an unpadded non-empty string of at most 128 characters.");
  return { valid: true, value: { expectedVersion: record.get("expectedVersion") as number, administrativeReference: reference as string | null } };
};

export const validateMembershipStatus = (value: unknown): ValidationResult<MembershipStatusRequest> => {
  const record = inspectPlainRecord(value);
  const status = record?.get("status");
  if (record === null || !hasExactKeys(record, ["expectedVersion", "status"]) || !isPositiveVersion(record.get("expectedVersion")) || !includes(["ACTIVE", "SUSPENDED", "ENDED"] as const, status)) {
    return invalidAdministrationRequest("$", "A positive expectedVersion and an ACTIVE, SUSPENDED or ENDED status are required.");
  }
  return { valid: true, value: { expectedVersion: record.get("expectedVersion") as number, status } };
};

export const validateStaffCreate = (value: unknown): ValidationResult<StaffCreateRequest> => {
  const record = inspectPlainRecord(value);
  const membershipId = record?.get("membershipId");
  const staffCode = record?.get("staffCode");
  const jobTitle = record?.get("jobTitle");
  if (record === null || !hasExactKeys(record, ["membershipId", "expectedMembershipVersion", "staffCode"], ["jobTitle"]) || !isUuid(membershipId) || !isPositiveVersion(record.get("expectedMembershipVersion")) || typeof staffCode !== "string" || !STAFF_CODE_PATTERN.test(staffCode) || !isOptionalBoundedString(jobTitle, 200)) {
    return invalidAdministrationRequest("$", "Valid membership, version, staffCode and optional jobTitle fields are required.");
  }
  return { valid: true, value: { membershipId, expectedMembershipVersion: record.get("expectedMembershipVersion") as number, staffCode, ...(jobTitle === undefined ? {} : { jobTitle }) } };
};

export const validateStaffPatch = (value: unknown): ValidationResult<StaffPatchRequest> => {
  const record = inspectPlainRecord(value);
  const staffCode = record?.get("staffCode");
  const jobTitle = record?.get("jobTitle");
  if (record === null || !hasExactKeys(record, ["expectedVersion"], ["staffCode", "jobTitle"]) || !isPositiveVersion(record.get("expectedVersion")) || record.size === 1 || (staffCode !== undefined && (typeof staffCode !== "string" || !STAFF_CODE_PATTERN.test(staffCode))) || (jobTitle !== undefined && jobTitle !== null && !isBoundedString(jobTitle, 200))) {
    return invalidAdministrationRequest("$", "A positive version and at least one valid staff field are required.");
  }
  return { valid: true, value: { expectedVersion: record.get("expectedVersion") as number, ...(staffCode === undefined ? {} : { staffCode }), ...(jobTitle === undefined ? {} : { jobTitle: jobTitle as string | null }) } };
};

export const validateStaffStatus = (value: unknown): ValidationResult<StaffStatusRequest> => {
  const record = inspectPlainRecord(value);
  const status = record?.get("status");
  if (record === null || !hasExactKeys(record, ["expectedVersion", "status"]) || !isPositiveVersion(record.get("expectedVersion")) || !includes(STAFF_STATUSES, status)) return invalidAdministrationRequest("$", "A positive version and valid staff status are required.");
  return { valid: true, value: { expectedVersion: record.get("expectedVersion") as number, status } };
};

export const validateRoleCreate = (value: unknown): ValidationResult<RoleCreateRequest> => {
  const record = inspectPlainRecord(value);
  const roleKey = record?.get("roleKey");
  const displayName = record?.get("displayName");
  if (record === null || !hasExactKeys(record, ["roleKey", "displayName"]) || typeof roleKey !== "string" || !ROLE_KEY_PATTERN.test(roleKey) || !isBoundedString(displayName, 200)) return invalidAdministrationRequest("$", "A valid custom roleKey and displayName are required.");
  if (roleKey === "organization_owner" || roleKey === "organization_admin") return invalidAdministrationRequest("roleKey", "Protected role keys cannot be created through the public API.");
  return { valid: true, value: { roleKey, displayName } };
};

export const validateRolePatch = (value: unknown): ValidationResult<RolePatchRequest> => {
  const record = inspectPlainRecord(value);
  const displayName = record?.get("displayName");
  if (record === null || !hasExactKeys(record, ["expectedVersion", "displayName"]) || !isPositiveVersion(record.get("expectedVersion")) || !isBoundedString(displayName, 200)) return invalidAdministrationRequest("$", "A positive version and displayName are required.");
  return { valid: true, value: { expectedVersion: record.get("expectedVersion") as number, displayName } };
};

export const validateRoleStatus = (value: unknown): ValidationResult<RoleStatusRequest> => {
  const record = inspectPlainRecord(value);
  const status = record?.get("status");
  if (record === null || !hasExactKeys(record, ["expectedVersion", "status"]) || !isPositiveVersion(record.get("expectedVersion")) || !includes(ROLE_STATUSES, status)) return invalidAdministrationRequest("$", "A positive version and valid role status are required.");
  return { valid: true, value: { expectedVersion: record.get("expectedVersion") as number, status } };
};

export const validateRolePermissionMutation = (value: unknown): ValidationResult<RolePermissionMutationRequest> => {
  const record = inspectPlainRecord(value);
  if (record === null || !hasExactKeys(record, ["expectedVersion"]) || !isPositiveVersion(record.get("expectedVersion"))) return invalidAdministrationRequest("expectedVersion", "A positive expectedVersion is required.");
  return { valid: true, value: { expectedVersion: record.get("expectedVersion") as number } };
};

export const validateMembershipRoleMutation = (value: unknown): ValidationResult<MembershipRoleMutationRequest> => {
  const record = inspectPlainRecord(value);
  if (record === null || !hasExactKeys(record, ["expectedMembershipVersion", "expectedRoleVersion"]) || !isPositiveVersion(record.get("expectedMembershipVersion")) || !isPositiveVersion(record.get("expectedRoleVersion"))) return invalidAdministrationRequest("$", "Positive membership and role versions are required.");
  return { valid: true, value: { expectedMembershipVersion: record.get("expectedMembershipVersion") as number, expectedRoleVersion: record.get("expectedRoleVersion") as number } };
};

export const validateOwnershipTransfer = (value: unknown): ValidationResult<OwnershipTransferRequest> => {
  const record = inspectPlainRecord(value);
  const replacementMembershipId = record?.get("replacementMembershipId");
  if (record === null || !hasExactKeys(record, ["replacementMembershipId", "expectedOwnerMembershipVersion", "expectedReplacementMembershipVersion", "expectedOwnerRoleVersion"]) || !isUuid(replacementMembershipId) || !isPositiveVersion(record.get("expectedOwnerMembershipVersion")) || !isPositiveVersion(record.get("expectedReplacementMembershipVersion")) || !isPositiveVersion(record.get("expectedOwnerRoleVersion"))) return invalidAdministrationRequest("$", "A replacement membership and all positive expected versions are required.");
  return { valid: true, value: { replacementMembershipId, expectedOwnerMembershipVersion: record.get("expectedOwnerMembershipVersion") as number, expectedReplacementMembershipVersion: record.get("expectedReplacementMembershipVersion") as number, expectedOwnerRoleVersion: record.get("expectedOwnerRoleVersion") as number } };
};

export const validateAuthenticatedPrincipal = (
  value: unknown,
  referenceTime: IsoUtcTimestamp
): value is AuthenticatedPrincipal => {
  const reference = parseIsoUtcTimestamp(referenceTime);
  const principal = inspectPlainRecord(value);
  if (
    reference === null ||
    principal === null ||
    containsProhibitedPublicField(value) ||
    !hasExactKeys(principal, ["user", "session", "eligibleMemberships", "activeOrganization", "correlation"])
  ) {
    return false;
  }

  const user = inspectPlainRecord(principal.get("user"));
  if (
    user === null ||
    !hasExactKeys(user, ["id", "displayName", "status"]) ||
    !isUuid(user.get("id")) ||
    !isBoundedString(user.get("displayName"), 200) ||
    user.get("status") !== "ACTIVE"
  ) {
    return false;
  }

  const session = inspectPlainRecord(principal.get("session"));
  if (
    session === null ||
    !hasExactKeys(session, ["status", "issuedAt", "expiresAt"], ["renewedAt"]) ||
    session.get("status") !== "ACTIVE"
  ) {
    return false;
  }
  const issuedAt = parseIsoUtcTimestamp(session.get("issuedAt"));
  const expiresAt = parseIsoUtcTimestamp(session.get("expiresAt"));
  const renewedValue = session.get("renewedAt");
  const renewedAt = renewedValue === undefined ? null : parseIsoUtcTimestamp(renewedValue);
  if (
    issuedAt === null ||
    expiresAt === null ||
    (renewedValue !== undefined && renewedAt === null) ||
    compareTimestamps(issuedAt, reference) > 0 ||
    compareTimestamps(expiresAt, reference) <= 0 ||
    compareTimestamps(expiresAt, issuedAt) <= 0
  ) {
    return false;
  }
  if (
    renewedAt !== null &&
    (compareTimestamps(renewedAt, issuedAt) < 0 ||
      compareTimestamps(renewedAt, reference) > 0 ||
      compareTimestamps(renewedAt, expiresAt) >= 0)
  ) {
    return false;
  }

  const memberships = inspectJsonArray(principal.get("eligibleMemberships"));
  if (
    memberships === null ||
    !memberships.every((membership) => {
      const membershipRecord = inspectPlainRecord(membership);
      if (
        membershipRecord === null ||
        !hasExactKeys(membershipRecord, ["id", "organization", "status", "joinedOn"]) ||
        !isUuid(membershipRecord.get("id")) ||
        membershipRecord.get("status") !== "ACTIVE" ||
        !isBusinessDate(membershipRecord.get("joinedOn"))
      ) {
        return false;
      }
      const organization = inspectPlainRecord(membershipRecord.get("organization"));
      const code = organization?.get("code");
      return (
        organization !== null &&
        organization !== undefined &&
        hasExactKeys(organization, ["id", "code", "displayName", "status"]) &&
        isUuid(organization.get("id")) &&
        typeof code === "string" &&
        ORGANIZATION_CODE_PATTERN.test(code) &&
        isBoundedString(organization.get("displayName"), 200) &&
        organization.get("status") === "ACTIVE"
      );
    })
  ) {
    return false;
  }

  const correlation = inspectPlainRecord(principal.get("correlation"));
  if (
    correlation === null ||
    !hasExactKeys(correlation, ["requestId", "correlationId"]) ||
    !isBoundedString(correlation.get("requestId"), 128) ||
    !isBoundedString(correlation.get("correlationId"), 128)
  ) {
    return false;
  }

  const activeValue = principal.get("activeOrganization");
  if (activeValue === null) return true;
  const activeOrganization = inspectPlainRecord(activeValue);
  const selectedAt = parseIsoUtcTimestamp(activeOrganization?.get("selectedAt"));
  const activeOrganizationId = activeOrganization?.get("organizationId");
  const activeMembershipId = activeOrganization?.get("membershipId");
  if (
    activeOrganization === null ||
    !hasExactKeys(activeOrganization, ["organizationId", "membershipId", "selectedAt"]) ||
    !isUuid(activeOrganizationId) ||
    !isUuid(activeMembershipId) ||
    selectedAt === null ||
    compareTimestamps(selectedAt, reference) > 0
  ) {
    return false;
  }
  return memberships.some((membership) => {
    const membershipRecord = inspectPlainRecord(membership);
    const organization = inspectPlainRecord(membershipRecord?.get("organization"));
    return (
      membershipRecord?.get("id") === activeMembershipId &&
      organization?.get("id") === activeOrganizationId
    );
  });
};

const validateIssue = (value: unknown): value is ValidationIssue => {
  const issue = inspectPlainRecord(value);
  const code = issue?.get("code");
  return (
    issue !== null &&
    issue !== undefined &&
    hasExactKeys(issue, ["code", "field", "message"]) &&
    typeof code === "string" &&
    MACHINE_CODE_PATTERN.test(code) &&
    isBoundedString(issue.get("field"), 256) &&
    isBoundedString(issue.get("message"), 1_024)
  );
};

export const validateProblemDetails = (
  value: unknown,
  expectedStatus: ProblemStatus
): value is ProblemDetails => {
  const problem = inspectPlainRecord(value);
  if (
    problem === null ||
    containsProhibitedPublicField(value) ||
    !hasExactKeys(
      problem,
      ["type", "title", "status", "detail", "code", "correlationId", "requestId", "retryable"],
      ["instance", "errors"]
    )
  ) {
    return false;
  }
  const status = problem.get("status");
  const code = problem.get("code");
  if (!isProblemStatus(status) || status !== expectedStatus || typeof code !== "string") return false;
  if (!includesString(PROBLEM_CODES_BY_STATUS[status], code) || !MACHINE_CODE_PATTERN.test(code)) {
    return false;
  }
  if (
    !isUriReference(problem.get("type")) ||
    !isBoundedString(problem.get("title"), 256) ||
    !isBoundedString(problem.get("detail"), 2_048)
  ) {
    return false;
  }
  const instance = problem.get("instance");
  if (instance !== undefined && !isUriReference(instance)) return false;
  if (
    !isBoundedString(problem.get("correlationId"), 128) ||
    !isBoundedString(problem.get("requestId"), 128) ||
    typeof problem.get("retryable") !== "boolean"
  ) {
    return false;
  }
  const errors = problem.get("errors");
  if (errors === undefined) return true;
  const inspectedErrors = inspectJsonArray(errors);
  return inspectedErrors !== null && inspectedErrors.length <= 100 && inspectedErrors.every(validateIssue);
};

const validateActor = (value: unknown, nullable: boolean) => {
  if (value === null) return nullable;
  const actor = inspectPlainRecord(value);
  return (
    actor !== null &&
    hasExactKeys(actor, ["userId"], ["membershipId"]) &&
    isUuid(actor.get("userId")) &&
    (actor.get("membershipId") === undefined || isUuid(actor.get("membershipId")))
  );
};

const validateSubject = (
  value: unknown,
  expectedType: "USER" | "SESSION" | "ORGANIZATION" | "MEMBERSHIP",
  idRequired: boolean
) => {
  const subject = inspectPlainRecord(value);
  if (
    subject === null ||
    !hasExactKeys(subject, ["type", ...(idRequired ? ["id"] : [])], idRequired ? [] : ["id"]) ||
    subject.get("type") !== expectedType
  ) {
    return false;
  }
  const id = subject.get("id");
  return id === undefined ? !idRequired : isUuid(id);
};

export const validateSecurityAuditEvent = (value: unknown): value is SecurityAuditEvent => {
  const event = inspectPlainRecord(value);
  if (
    event === null ||
    containsProhibitedPublicField(value) ||
    !hasExactKeys(
      event,
      ["eventName", "actor", "subject", "outcome", "reasonCode", "occurredAt", "correlationId", "requestId", "source", "safeMetadata"],
      ["organizationId"]
    )
  ) {
    return false;
  }
  const eventName = event.get("eventName");
  const outcome = event.get("outcome");
  const reasonCode = event.get("reasonCode");
  if (
    !includes(SECURITY_AUDIT_EVENT_NAMES, eventName) ||
    !includes(SECURITY_AUDIT_OUTCOMES, outcome) ||
    !includes(SECURITY_AUDIT_SOURCES, event.get("source")) ||
    typeof reasonCode !== "string" ||
    !MACHINE_CODE_PATTERN.test(reasonCode)
  ) {
    return false;
  }
  const rule = SECURITY_AUDIT_RULES[eventName];
  if (
    !includesString(rule.outcomes, outcome) ||
    !includesString(rule.reasonCodes, reasonCode) ||
    !isIsoUtcTimestamp(event.get("occurredAt")) ||
    !isBoundedString(event.get("correlationId"), 128) ||
    !isBoundedString(event.get("requestId"), 128)
  ) {
    return false;
  }
  const organizationId = event.get("organizationId");
  if (organizationId !== undefined && !isUuid(organizationId)) return false;
  const metadata = inspectPlainRecord(event.get("safeMetadata"));
  if (metadata === null || !hasExactKeys(metadata, [])) return false;

  switch (eventName) {
    case "auth.sign_in.succeeded":
      return validateActor(event.get("actor"), false) && validateSubject(event.get("subject"), "USER", true);
    case "auth.sign_in.failed":
      return validateActor(event.get("actor"), true) && validateSubject(event.get("subject"), "USER", false);
    case "auth.sign_out.succeeded":
      return validateActor(event.get("actor"), true) && validateSubject(event.get("subject"), "SESSION", false);
    case "auth.session.renewed":
      return validateActor(event.get("actor"), false) && validateSubject(event.get("subject"), "SESSION", true);
    case "auth.session.expired":
    case "auth.session.revoked":
      return validateActor(event.get("actor"), true) && validateSubject(event.get("subject"), "SESSION", true);
    case "organization.context.selected": {
      const subject = inspectPlainRecord(event.get("subject"));
      return (
        validateActor(event.get("actor"), false) &&
        validateSubject(event.get("subject"), "ORGANIZATION", true) &&
        organizationId !== undefined &&
        subject?.get("id") === organizationId
      );
    }
    case "organization.context.selection_denied":
      return validateActor(event.get("actor"), false) && validateSubject(event.get("subject"), "ORGANIZATION", false);
    case "organization.membership.access_denied":
      return validateActor(event.get("actor"), false) && validateSubject(event.get("subject"), "MEMBERSHIP", false);
  }
};
