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

const BEARER_OR_BASIC_RE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/i;
const URL_CREDENTIALS_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:[^@\s/]+@/i;
const PRIVATE_KEY_PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const GITLAB_PAT_RE = /\bglpat-[A-Za-z0-9_-]{12,}/;
const ADMIN_LOGIN_TOKEN_RE = /\bdpsk_ll_[A-Za-z0-9_-]{43}\b/;
const AGENT_TOKEN_RE = /\bdpsk_ag_[A-Za-z0-9_-]{43}\b/;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/;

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
  if (
    BEARER_OR_BASIC_RE.test(value) ||
    URL_CREDENTIALS_RE.test(value) ||
    PRIVATE_KEY_PEM_RE.test(value) ||
    GITLAB_PAT_RE.test(value) ||
    ADMIN_LOGIN_TOKEN_RE.test(value) ||
    AGENT_TOKEN_RE.test(value) ||
    JWT_RE.test(value)
  ) {
    return "Audit details must not contain credentials or tokens";
  }
  return undefined;
}

function sanitizeAndValidateValue(
  value: unknown,
  path: string,
  secretValues: readonly string[],
  seen: WeakSet<object>,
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
    const violation = findSecretStringViolation(value, secretValues);
    if (violation) {
      throw new AppError("validation", violation, {
        issues: [{ path, message: violation }],
      });
    }
    return value;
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
      out[key] = sanitizeAndValidateValue(entryVal, entryPath, secretValues, seen);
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
