import { isSecretKeyName } from "@dopusk/config";
import { isSensitiveLogKey } from "@dopusk/observability";
import { AppError } from "../errors";
import { AUDIT_REASON_CODE_SET, type AuditReasonCode } from "./actions";

export interface AuditDetails {
  reason?: AuditReasonCode;
  comment?: string;
  before?: unknown;
  after?: unknown;
  [key: string]: unknown;
}

// The lookbehinds leave the scheme word unconsumed, so "Bearer Bearer <token>" is still seen.
// Both take the whole run after the word: a value is never judged by a valid-looking prefix.
const BEARER_RE = /(?=[A-Za-z0-9._~+/=-])(?<=\bbearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const BASIC_RE = /(?=[A-Za-z0-9._~+/=-])(?<=\bbasic\s+)[A-Za-z0-9._~+/=-]+/gi;
// Strict mode refuses any authorization header, however short or oddly formed.
const AUTH_HEADER_RE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/i;
// URL_CREDENTIALS_RE starts at "://" and looks back: starting at the scheme would rescan a long
// run from every word boundary inside it (quadratic time).
const URL_CREDENTIALS_RE = /:\/\/(?<=\b[a-z][a-z0-9+.-]*:\/\/)[^:\s/@]+:[^@\s/]+@/gi;
const PRIVATE_KEY_PEM_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const GITLAB_PAT_RE = /\bglpat-[A-Za-z0-9_-]{12,}/g;
const ADMIN_LOGIN_TOKEN_RE = /dpsk_ll_[A-Za-z0-9_-]{43}/;
const AGENT_TOKEN_RE = /dpsk_ag_[A-Za-z0-9_-]{43}/;
// A JWT is three base64url runs joined by single periods, the first one read from an "eyJ".
const BASE64URL_RUN_RE = /[A-Za-z0-9_-]+/g;
const JWT_HEADER_START_RE = /\beyJ/;
const JWT_PART_MIN_LENGTH = 10;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

// Names taken from the catalog or an external system. Rejecting such a value would let whoever
// chose it block offboarding and profile sync, so a credential-shaped match is masked instead.
const DISPLAY_TEXT_KEYS: ReadonlySet<string> = new Set([
  "approver",
  "bundleName",
  "entitlementName",
  "fullName",
  "name",
  "personName",
  "systemName",
  "toPersonName",
]);

// A word after "Bearer" is a token when it is long, or has a digit or a token sign. One period
// after a plain word of eight letters or more ends a sentence and is not such a sign.
function isBearerToken(candidate: string): boolean {
  return (
    candidate.length >= 20 ||
    (candidate.length >= 8 && /[0-9._~+/=-]/.test(candidate) && !/^[A-Za-z]{8,}\.$/.test(candidate))
  );
}

// RFC 7617: the padded base64 of "user-id:password". Encoding the bytes again has to give the value
// itself, which refuses wrong padding and stray pad bits.
function isBasicCredentials(value: string): boolean {
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    return false;
  }
  try {
    const pair = UTF8_DECODER.decode(bytes);
    return pair.length > 1 && pair.includes(":") && !/\p{Cc}/u.test(pair);
  } catch {
    return false;
  }
}

// A period is not a base64 character, so one at the end closes the sentence, not the value.
function maskBasicCredentials(run: string, mask: string): string {
  const value = run.replace(/(?<!\.)\.+$/, "");
  return isBasicCredentials(value) ? `${mask}${run.slice(value.length)}` : run;
}

interface Base64UrlRun {
  readonly end: number;
  readonly length: number;
  // Where a JWT header begins, if this run holds one.
  readonly jwtStart: number | undefined;
}

// Each run is read once and every three joined runs are tried, so a JWT is found even when an
// earlier match shares its runs. Matches that overlap get one mask.
function maskJwts(value: string, mask: string): string {
  let result = "";
  let maskedTo = 0;
  // The two runs before the current one, kept only while single periods join all three.
  let header: Base64UrlRun | undefined;
  let payload: Base64UrlRun | undefined;
  for (const match of value.matchAll(BASE64URL_RUN_RE)) {
    const run = match[0];
    const end = match.index + run.length;
    if (payload && (match.index !== payload.end + 1 || value[payload.end] !== ".")) {
      header = undefined;
      payload = undefined;
    }
    if (
      header?.jwtStart !== undefined &&
      payload &&
      payload.length >= JWT_PART_MIN_LENGTH &&
      run.length >= JWT_PART_MIN_LENGTH
    ) {
      if (header.jwtStart >= maskedTo) {
        result += `${value.slice(maskedTo, header.jwtStart)}${mask}`;
      }
      maskedTo = end;
    }
    const at = run.search(JWT_HEADER_START_RE);
    const isHeader = at >= 0 && run.length - at >= "eyJ".length + JWT_PART_MIN_LENGTH;
    header = payload;
    payload = { end, length: run.length, jwtStart: isHeader ? match.index + at : undefined };
  }
  return result + value.slice(maskedTo);
}

// The order matters: a mask must not cut into a longer match of a later pattern.
function maskCredentials(value: string): string {
  const mask = "[redacted]";
  const masked = value
    .replace(PRIVATE_KEY_PEM_RE, mask)
    .replace(URL_CREDENTIALS_RE, `://${mask}@`)
    .replace(BEARER_RE, (match) => (isBearerToken(match) ? mask : match));
  return maskJwts(masked, mask)
    .replace(GITLAB_PAT_RE, mask)
    .replace(BASIC_RE, (match) => maskBasicCredentials(match, mask));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function findSecretStringViolation(
  value: string,
  secretValues: readonly string[],
): string | undefined {
  for (const secret of secretValues) {
    if (secret.length > 0 && value.includes(secret)) {
      return "Audit details must not contain secret values";
    }
  }
  // Dopusk's own tokens are rejected under every key.
  if (ADMIN_LOGIN_TOKEN_RE.test(value) || AGENT_TOKEN_RE.test(value)) {
    return "Audit details must not contain credentials or tokens";
  }
  return undefined;
}

function sanitizeAndValidateValue(
  value: unknown,
  path: string,
  secretValues: readonly string[],
  seen: WeakSet<object>,
  strict: boolean,
  isDisplayText = false,
): unknown {
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new AppError("validation", "Audit details must be finite JSON values", {
        issues: [{ path, message: "Expected a finite number" }],
      });
    }
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "string") {
    const masked = maskCredentials(value);
    const refused = (masked !== value && !isDisplayText) || (strict && AUTH_HEADER_RE.test(value));
    const violation =
      findSecretStringViolation(value, secretValues) ??
      (refused ? "Audit details must not contain credentials or tokens" : undefined);
    if (violation) {
      throw new AppError("validation", violation, {
        issues: [{ path, message: violation }],
      });
    }
    return masked;
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new AppError("validation", "Audit details contain an invalid Date", {
        issues: [{ path, message: "Invalid Date value" }],
      });
    }
    return value.toISOString();
  }
  if (typeof value !== "object") {
    throw new AppError("validation", "Audit details must be JSON-serializable", {
      issues: [{ path, message: `Unsupported value type: ${typeof value}` }],
    });
  }

  if (seen.has(value)) {
    throw new AppError("validation", "Audit details must not contain circular references", {
      issues: [{ path, message: "Circular reference detected" }],
    });
  }
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        out.push(
          item === undefined
            ? null
            : sanitizeAndValidateValue(item, `${path}[${i}]`, secretValues, seen, strict),
        );
      }
      return out;
    }

    if (!isPlainRecord(value)) {
      throw new AppError("validation", "Audit details must contain plain objects", {
        issues: [{ path, message: "Expected a plain object" }],
      });
    }

    const out: Record<string, unknown> = {};
    for (const [key, entryVal] of Object.entries(value)) {
      const entryPath = `${path}.${key}`;
      if (isSecretKeyName(key) || isSensitiveLogKey(key)) {
        throw new AppError("validation", "Audit details must not contain secrets or tokens", {
          issues: [{ path: entryPath, message: `Forbidden sensitive key "${key}"` }],
        });
      }
      if (entryVal === undefined) {
        continue;
      }
      out[key] = sanitizeAndValidateValue(
        entryVal,
        entryPath,
        secretValues,
        seen,
        strict,
        !strict && DISPLAY_TEXT_KEYS.has(key),
      );
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

// Strict mode is for input that is about to be stored: nothing is masked.
export function validateAuditDetails(
  details: unknown,
  secretValues: readonly string[] = [],
  options: { strict?: boolean } = {},
): Record<string, unknown> {
  if (details === undefined) {
    return {};
  }
  if (!isPlainRecord(details)) {
    throw new AppError("validation", "Audit details must be a plain object", {
      issues: [{ path: "details", message: "Expected a plain object" }],
    });
  }

  if (details.reason !== undefined) {
    if (typeof details.reason !== "string" || !AUDIT_REASON_CODE_SET.has(details.reason)) {
      throw new AppError("validation", "Audit details.reason must be a catalog reason code", {
        issues: [
          {
            path: "details.reason",
            message: "Expected a reason code from the system reason catalog",
          },
        ],
      });
    }
  }

  if (details.comment !== undefined && typeof details.comment !== "string") {
    throw new AppError("validation", "Audit details.comment must be a string", {
      issues: [{ path: "details.comment", message: "Expected a string" }],
    });
  }

  const normalizedSecrets = secretValues
    .filter((v) => v.trim() !== "")
    .sort((a, b) => b.length - a.length);

  return sanitizeAndValidateValue(
    details,
    "details",
    normalizedSecrets,
    new WeakSet(),
    options.strict === true,
  ) as Record<string, unknown>;
}
