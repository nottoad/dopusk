import { isSecretKeyName, redactSecrets, splitKeyWords } from "@dopusk/config";

const SENSITIVE_HEADER_KEYS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-forwarded-authorization",
]);

const BEARER_OR_BASIC_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const URL_CREDENTIALS_RE = /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi;
const DOPUSK_TOKEN_RE = /dpsk_(?:ll|ag)_[A-Za-z0-9_-]{43}/g;

export function isSensitiveLogKey(key: string): boolean {
  const lowered = key.toLowerCase();
  if (SENSITIVE_HEADER_KEYS.has(lowered)) {
    return true;
  }
  if (isSecretKeyName(key)) {
    return true;
  }
  const words = splitKeyWords(key);
  for (let i = 1; i < words.length; i += 1) {
    if (words[i - 1] === "database" && words[i] === "url") {
      return true;
    }
  }
  return false;
}

export function scrubString(value: string, secretValues: readonly string[]): string {
  let out = redactSecrets(value, secretValues);
  out = out.replace(BEARER_OR_BASIC_RE, "$1 ***");
  out = out.replace(URL_CREDENTIALS_RE, "$1***$3");
  out = out.replace(DOPUSK_TOKEN_RE, "***");
  return out;
}

export function sanitizeLogValue(
  value: unknown,
  secretValues: readonly string[],
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === "string") {
    return scrubString(value, secretValues);
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Error) {
    const out: Record<string, unknown> = {
      name: value.name,
      message: scrubString(value.message, secretValues),
    };
    if (value.stack) {
      out.stack = scrubString(value.stack, secretValues);
    }
    return out;
  }
  if (typeof value !== "object") {
    return String(value);
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (value instanceof Headers) {
    const headersOut: Record<string, string> = {};
    for (const [key, headerVal] of value.entries()) {
      headersOut[key] = isSensitiveLogKey(key) ? "***" : scrubString(headerVal, secretValues);
    }
    return headersOut;
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogValue(item, secretValues, seen));
  }

  const recordOut: Record<string, unknown> = {};
  for (const [key, entryVal] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveLogKey(key)) {
      recordOut[key] = "***";
    } else {
      recordOut[key] = sanitizeLogValue(entryVal, secretValues, seen);
    }
  }
  return recordOut;
}
