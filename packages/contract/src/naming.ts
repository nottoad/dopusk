export const NAMING_PATTERN_PRESETS = [
  "{app}-{role}",
  "{app}_{role}",
  "{role}-{app}",
  "{env}-{app}-{role}",
  "{app}-{env}-{role}",
  "{app}/{role}",
  "{app}:{role}",
] as const;

export const DEFAULT_ROLE_LEVELS: readonly (readonly string[])[] = [
  ["viewer", "view", "reader", "read", "readonly", "ro", "observer"],
  ["guest"],
  ["reporter", "triage"],
  ["user", "member", "editor", "edit", "writer", "write", "rw", "contributor"],
  ["developer"],
  ["maintainer", "maintain", "operator", "manager", "poweruser"],
  ["admin", "administrator", "owner", "superuser"],
];

export const NAMING_PATTERN_ERRORS = [
  "app_and_role_required",
  "part_repeated",
  "unknown_part",
  "parts_need_separator",
  "empty_segment",
  "invalid_literal",
  "too_short",
  "too_long",
] as const;
type NamingPatternError = (typeof NAMING_PATTERN_ERRORS)[number];

const PARTS = ["app", "role", "env", "team"] as const;
type Part = (typeof PARTS)[number];
type Token = { part: Part } | { literal: string };
type CompiledSegment = { tokens: Token[]; appIndex: number };
type CompiledPattern = CompiledSegment[];

export interface NamingMatch {
  app: string;
  role: string;
  env?: string;
  team?: string;
  context: string[];
}

export function normalizeNaming(value: string): string {
  // Use simple lowercase for İ so a Unicode letter stays a letter in the stored dictionary.
  return value.replaceAll("İ", "I").toLowerCase();
}

export function compileNamingPattern(
  pattern: string,
): { segments: CompiledPattern } | { error: NamingPatternError } {
  if (pattern.length > 128) return { error: "too_long" };
  const length = [...pattern].length;
  if (length < 3) return { error: "too_short" };
  if (length > 64) return { error: "too_long" };

  const parts = new Set<Part>();
  const segments: CompiledPattern = [];
  for (const segment of pattern.split("/")) {
    if (segment.length === 0) return { error: "empty_segment" };
    const tokens: Token[] = [];
    let appIndex = -1;
    let index = 0;
    while (index < segment.length) {
      if (segment[index] === "{") {
        const close = segment.indexOf("}", index + 1);
        const part = PARTS.find((part) => part === segment.slice(index + 1, close));
        if (close === -1 || part === undefined) return { error: "unknown_part" };
        if (parts.has(part)) {
          return {
            error: part === "app" || part === "role" ? "app_and_role_required" : "part_repeated",
          };
        }
        const previous = tokens.at(-1);
        if (previous && "part" in previous) return { error: "parts_need_separator" };
        parts.add(part);
        if (part === "app") appIndex = tokens.length;
        tokens.push({ part });
        index = close + 1;
      } else {
        const start = index;
        while (index < segment.length && segment[index] !== "{") {
          if (segment[index] === "}") return { error: "unknown_part" };
          const code = segment.charCodeAt(index);
          if (code < 32 || (code >= 127 && code <= 159)) return { error: "invalid_literal" };
          index++;
        }
        tokens.push({ literal: normalizeNaming(segment.slice(start, index)) });
      }
    }
    segments.push({ tokens, appIndex });
  }
  if (!parts.has("app") || !parts.has("role")) return { error: "app_and_role_required" };
  return { segments };
}

function matchSegment(
  { tokens, appIndex }: CompiledSegment,
  value: string,
  parts: Partial<Record<Part, string>>,
): boolean {
  let start = 0;
  let end = value.length;
  const leftLimit = appIndex < 0 ? tokens.length : appIndex;

  for (const [index, token] of tokens.slice(0, leftLimit).entries()) {
    if ("literal" in token) {
      if (!value.startsWith(token.literal, start)) return false;
      start += token.literal.length;
    } else {
      const next = tokens[index + 1];
      const boundary = next && "literal" in next ? value.indexOf(next.literal, start) : end;
      if (boundary <= start) return false;
      parts[token.part] = value.slice(start, boundary);
      start = boundary;
    }
  }
  if (appIndex < 0) return start === end;

  for (let index = tokens.length - 1; index > appIndex; index--) {
    const token = tokens[index];
    if (!token) return false;
    if ("literal" in token) {
      if (!value.endsWith(token.literal, end)) return false;
      end -= token.literal.length;
    } else {
      const previous = tokens[index - 1];
      if (!previous || !("literal" in previous)) return false;
      const findFrom = end - previous.literal.length;
      if (findFrom < start) return false;
      const separator = value.lastIndexOf(previous.literal, findFrom);
      if (separator < start) return false;
      const boundary = separator + previous.literal.length;
      if (boundary === end) return false;
      parts[token.part] = value.slice(boundary, end);
      end = boundary;
    }
  }
  if (start >= end) return false;
  parts.app = value.slice(start, end);
  return true;
}

export function matchNamingPattern(segments: CompiledPattern, path: string): NamingMatch | null {
  const names = path.split("/").map(normalizeNaming);
  const offset = names.length - segments.length;
  if (offset < 0 || names.includes("")) return null;

  const parts: Partial<Record<Part, string>> = {};
  for (const [index, segment] of segments.entries()) {
    const name = names[offset + index];
    if (name === undefined || !matchSegment(segment, name, parts)) return null;
  }
  if (parts.app === undefined || parts.role === undefined) return null;
  return { ...parts, app: parts.app, role: parts.role, context: names.slice(0, offset) };
}
