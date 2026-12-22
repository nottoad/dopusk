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
const DOPUSK_TOKEN_RE = /dpsk_(?:ll|ag)_[A-Za-z0-9_-]{43}/g;
const WHITESPACE_CHAR_RE = /\s/;

function isUrlSchemeChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 43 ||
    code === 45 ||
    code === 46
  );
}

function isAsciiLetter(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWordChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function findUrlSchemeStart(value: string, sep: number): number {
  let runStart = sep;
  while (runStart > 0 && isUrlSchemeChar(value[runStart - 1] ?? "")) {
    runStart -= 1;
  }
  for (let i = runStart; i < sep; i += 1) {
    const ch = value[i] ?? "";
    if (isAsciiLetter(ch) && (i === 0 || !isWordChar(value[i - 1] ?? ""))) {
      return i;
    }
  }
  return -1;
}

function scrubUrlCredentials(value: string): string {
  const chunks: string[] = [];
  let lastCopied = 0;
  let searchFrom = 0;

  while (searchFrom < value.length) {
    const sep = value.indexOf("://", searchFrom);
    if (sep === -1) {
      break;
    }
    if (findUrlSchemeStart(value, sep) === -1) {
      searchFrom = sep + 3;
      continue;
    }

    const credentialsStart = sep + 3;
    let colonIndex = credentialsStart;
    while (colonIndex < value.length) {
      const ch = value[colonIndex] ?? "";
      if (ch === ":") {
        break;
      }
      if (ch === "/" || ch === "@" || WHITESPACE_CHAR_RE.test(ch)) {
        colonIndex = -1;
        break;
      }
      colonIndex += 1;
    }
    if (colonIndex <= credentialsStart || colonIndex < 0 || colonIndex >= value.length) {
      searchFrom = sep + 3;
      continue;
    }

    let atIndex = colonIndex + 1;
    while (atIndex < value.length) {
      const ch = value[atIndex] ?? "";
      if (ch === "@") {
        break;
      }
      if (ch === "/" || WHITESPACE_CHAR_RE.test(ch)) {
        atIndex = -1;
        break;
      }
      atIndex += 1;
    }
    if (atIndex <= colonIndex + 1 || atIndex < 0 || atIndex >= value.length) {
      searchFrom = sep + 3;
      continue;
    }

    chunks.push(value.slice(lastCopied, colonIndex + 1), "***");
    lastCopied = atIndex;
    searchFrom = atIndex + 1;
  }

  chunks.push(value.slice(lastCopied));
  return chunks.join("");
}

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
  out = scrubUrlCredentials(out);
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
