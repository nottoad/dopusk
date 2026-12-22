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
const BEARER_RE = /(?=[A-Za-z0-9._~+/=-])(?<=\bbearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const BASIC_RE = /(?=[A-Za-z0-9+/])(?<=\bbasic\s+)[A-Za-z0-9+/]+={0,2}/gi;
// URL_CREDENTIALS_RE and JWT_RE start at "://" or "." and look back: starting at the scheme or
// the header would rescan a long run from every word boundary inside it (quadratic time).
const URL_CREDENTIALS_RE = /:\/\/(?<=\b[a-z][a-z0-9+.-]*:\/\/)[^:\s/@]+:[^@\s/]+@/gi;
const PRIVATE_KEY_PEM_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const GITLAB_PAT_RE = /\bglpat-[A-Za-z0-9_-]{12,}/g;
const ADMIN_LOGIN_TOKEN_RE = /dpsk_ll_[A-Za-z0-9_-]{43}/;
const AGENT_TOKEN_RE = /dpsk_ag_[A-Za-z0-9_-]{43}/;
const JWT_RE = /\.(?<=\beyJ[A-Za-z0-9_-]{10,}\.)[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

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

// A word after "Bearer" is a token when it is long, or has a digit or a token sign.
function isBearerToken(candidate: string): boolean {
  // A trailing period ends a sentence, not a token.
  const token = candidate.replace(/(?<!\.)\.+$/, "");
  return token.length >= 20 || (token.length >= 8 && /[0-9._~+/=-]/.test(token));
}

// RFC 7617: the padded base64 of "user-id:password".
function isBasicCredentials(candidate: string): boolean {
  if (candidate.length % 4 !== 0) {
    return false;
  }
  try {
    const pair = UTF8_DECODER.decode(Buffer.from(candidate, "base64"));
    return pair.length > 1 && pair.includes(":") && !/\p{Cc}/u.test(pair);
  } catch {
    return false;
  }
}

// The order matters: a mask must not cut into a longer match of a later pattern.
function maskCredentials(value: string): string {
  const mask = "[redacted]";
  return value
    .replace(PRIVATE_KEY_PEM_RE, mask)
    .replace(URL_CREDENTIALS_RE, `://${mask}@`)
    .replace(BEARER_RE, (match) => (isBearerToken(match) ? mask : match))
    .replace(JWT_RE, `.${mask}`)
    .replace(GITLAB_PAT_RE, mask)
    .replace(BASIC_RE, (match) => (isBasicCredentials(match) ? mask : match));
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
    const violation =
      findSecretStringViolation(value, secretValues) ??
      (masked !== value && !isDisplayText
        ? "Audit details must not contain credentials or tokens"
        : undefined);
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
            : sanitizeAndValidateValue(item, `${path}[${i}]`, secretValues, seen),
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
        DISPLAY_TEXT_KEYS.has(key),
      );
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function validateAuditDetails(
  details: unknown,
  secretValues: readonly string[] = [],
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

  return sanitizeAndValidateValue(details, "details", normalizedSecrets, new WeakSet()) as Record<
    string,
    unknown
  >;
}
