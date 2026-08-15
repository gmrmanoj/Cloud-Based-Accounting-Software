import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

export const CSRF_DEFAULT_LIFETIME_SECONDS = 15 * 60;
export const CSRF_MAXIMUM_LIFETIME_SECONDS = 30 * 60;

export interface CsrfProofOptions {
  signingKey: Uint8Array;
  referenceTime: Date;
  lifetimeSeconds?: number;
  randomSource?: (size: number) => Uint8Array;
}

export interface BrowserRequestEvidence {
  origin: string | undefined;
  referer: string | undefined;
  secFetchSite: string | undefined;
}

const requireReferenceTime = (referenceTime: Date): number => {
  if (!(referenceTime instanceof Date) || !Number.isFinite(referenceTime.getTime())) {
    throw new TypeError("A valid explicit CSRF reference time is required.");
  }
  return Math.floor(referenceTime.getTime() / 1_000);
};

const requireSigningKey = (key: Uint8Array): Buffer => {
  const value = Buffer.from(key);
  if (value.length < 32) throw new TypeError("The CSRF signing key must contain at least 256 bits.");
  return value;
};

const canonicalBase64Url = (value: string, expectedBytes: number): Buffer | null => {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === expectedBytes && decoded.toString("base64url") === value ? decoded : null;
};

const csrfSignature = (key: Uint8Array, unsignedProof: string): Buffer =>
  createHmac("sha256", requireSigningKey(key)).update(unsignedProof, "ascii").digest();

export const issueCsrfProof = (options: CsrfProofOptions): string => {
  const issuedAt = requireReferenceTime(options.referenceTime);
  const lifetime = options.lifetimeSeconds ?? CSRF_DEFAULT_LIFETIME_SECONDS;
  if (!Number.isInteger(lifetime) || lifetime <= 0 || lifetime > CSRF_MAXIMUM_LIFETIME_SECONDS) {
    throw new TypeError("The CSRF proof lifetime must be between 1 and 1,800 seconds.");
  }
  const nonce = Buffer.from((options.randomSource ?? randomBytes)(32));
  if (nonce.length !== 32) throw new TypeError("The CSRF random source must return exactly 256 bits.");
  const unsigned = `v1.${issuedAt}.${issuedAt + lifetime}.${nonce.toString("base64url")}`;
  return `${unsigned}.${csrfSignature(options.signingKey, unsigned).toString("base64url")}`;
};

export const validateCsrfProof = (
  proof: unknown,
  signingKey: Uint8Array,
  referenceTime: Date
): boolean => {
  const now = requireReferenceTime(referenceTime);
  if (typeof proof !== "string" || proof.length > 512) return false;
  const parts = proof.split(".");
  if (parts.length !== 5 || parts[0] !== "v1") return false;
  const issuedAt = Number(parts[1]);
  const expiresAt = Number(parts[2]);
  if (
    !Number.isSafeInteger(issuedAt) ||
    !Number.isSafeInteger(expiresAt) ||
    issuedAt < 0 ||
    expiresAt <= issuedAt ||
    expiresAt - issuedAt > CSRF_MAXIMUM_LIFETIME_SECONDS ||
    issuedAt > now ||
    expiresAt <= now
  ) {
    return false;
  }
  const nonce = canonicalBase64Url(parts[3] ?? "", 32);
  const suppliedSignature = canonicalBase64Url(parts[4] ?? "", 32);
  if (nonce === null || suppliedSignature === null) return false;
  const unsigned = parts.slice(0, 4).join(".");
  const expectedSignature = csrfSignature(signingKey, unsigned);
  return timingSafeEqual(suppliedSignature, expectedSignature);
};

const exactOrigin = (value: string): string | null => {
  if (value === "*" || /[\s,]/.test(value)) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.pathname !== "/"
  ) {
    return null;
  }
  return parsed.origin === "null" ? null : parsed.origin;
};

export const parseAllowedOrigins = (rawOrigins: string): ReadonlySet<string> => {
  const values = rawOrigins.split(",").map((value) => value.trim()).filter(Boolean);
  if (values.length === 0) throw new TypeError("At least one exact authentication origin is required.");
  const origins = new Set<string>();
  for (const value of values) {
    const origin = exactOrigin(value);
    if (origin === null) throw new TypeError(`Invalid exact authentication origin: ${value}.`);
    origins.add(origin);
  }
  return origins;
};

const originFromReferer = (referer: string): string | null => {
  let parsed: URL;
  try {
    parsed = new URL(referer);
  } catch {
    return null;
  }
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.origin === "null"
  ) {
    return null;
  }
  return parsed.origin;
};

export const validateBrowserRequestEvidence = (
  evidence: BrowserRequestEvidence,
  allowedOrigins: ReadonlySet<string>
): boolean => {
  if (evidence.secFetchSite !== "same-origin") return false;
  if (evidence.origin !== undefined) {
    const origin = exactOrigin(evidence.origin);
    return origin !== null && allowedOrigins.has(origin);
  }
  if (evidence.referer === undefined) return false;
  const origin = originFromReferer(evidence.referer);
  return origin !== null && allowedOrigins.has(origin);
};

const normalizeIpAddress = (value: string): string | null => {
  const candidate = value.trim();
  const unwrapped = candidate.startsWith("[") && candidate.endsWith("]")
    ? candidate.slice(1, -1)
    : candidate;
  const withoutMappedPrefix = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(unwrapped)?.[1] ?? unwrapped;
  return isIP(withoutMappedPrefix) === 0 ? null : withoutMappedPrefix.toLowerCase();
};

export const parseTrustedProxyAddresses = (rawAddresses: string): ReadonlySet<string> => {
  const values = rawAddresses.split(",").map((value) => value.trim()).filter(Boolean);
  const addresses = new Set<string>();
  for (const value of values) {
    const address = normalizeIpAddress(value);
    if (address === null) throw new TypeError(`Invalid trusted proxy address: ${value}.`);
    addresses.add(address);
  }
  return addresses;
};

export const resolveAuthenticationSource = (
  directPeerAddress: string | undefined,
  forwardedFor: string | undefined,
  trustedProxyAddresses: ReadonlySet<string>
): string => {
  const direct = directPeerAddress === undefined ? null : normalizeIpAddress(directPeerAddress);
  if (direct === null) throw new TypeError("A valid direct peer address is required for authentication throttling.");
  if (!trustedProxyAddresses.has(direct) || forwardedFor === undefined) return direct;
  const forwarded = forwardedFor.split(",").map((value) => value.trim());
  if (forwarded.length === 0 || forwarded.some((value) => normalizeIpAddress(value) === null)) {
    throw new TypeError("A trusted proxy supplied an invalid forwarded source chain.");
  }
  const client = normalizeIpAddress(forwarded[0] ?? "");
  if (client === null) throw new TypeError("A trusted proxy supplied an invalid client source.");
  return client;
};

export const pseudonymizeThrottleKey = (
  key: Uint8Array,
  scope: "IDENTIFIER" | "SOURCE",
  value: string
): Buffer => {
  const signingKey = Buffer.from(key);
  if (signingKey.length < 32) throw new TypeError("The throttle HMAC key must contain at least 256 bits.");
  return createHmac("sha256", signingKey).update(`${scope}\0${value}`, "utf8").digest();
};
