import { isAbsolute } from "node:path";
import { z } from "zod";

const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_LITERAL_RE = /^[0-9.]+$/;
const BARE_HOST_FORBIDDEN_RE = /[:/\\@?#[\]]/;
const HTTPS_PREFIX_RE = /^https:\/\//i;
const AUTHORITY_END_RE = /[/?#]/;
const AUTHORITY_FORBIDDEN_RE = /[@\\]/;

function normalizeHostLabels(host: string): string | null {
  if (host.startsWith("[")) {
    return null;
  }
  // Only the single trailing dot of a fully qualified name is dropped; a second one leaves an
  // empty label, which is also where the URL parser stops recognizing IPv4 notation.
  const name = host.endsWith(".") ? host.slice(0, -1).toLowerCase() : host.toLowerCase();
  if (name.length === 0 || name.length > 253 || IPV4_LITERAL_RE.test(name)) {
    return null;
  }
  const labels = name.split(".");
  if (labels.length < 2 || labels.at(-1) === "localhost") {
    return null;
  }
  return labels.every((label) => HOST_LABEL_RE.test(label)) ? name : null;
}

// The raw authority is checked before parsing: the URL parser normalizes away empty user info,
// extra slashes and backslashes that other HTTP clients and proxies read as a different host.
function hasPlainHttpsAuthority(url: string): boolean {
  if (!HTTPS_PREFIX_RE.test(url)) {
    return false;
  }
  const rest = url.slice(url.indexOf("//") + 2);
  const end = rest.search(AUTHORITY_END_RE);
  const authority = end === -1 ? rest : rest.slice(0, end);
  return authority !== "" && !AUTHORITY_FORBIDDEN_RE.test(authority);
}

// Canonical host of an HTTPS URL or of a bare host name; null when the address is not acceptable.
export function normalizePanelSystemHost(urlOrHost: string): string | null {
  if (urlOrHost.length === 0 || urlOrHost.length > 2048 || /[\s\0]/.test(urlOrHost)) {
    return null;
  }
  let host: string;
  try {
    if (urlOrHost.includes("://")) {
      if (!hasPlainHttpsAuthority(urlOrHost)) {
        return null;
      }
      host = new URL(urlOrHost).hostname;
    } else {
      if (BARE_HOST_FORBIDDEN_RE.test(urlOrHost)) {
        return null;
      }
      host = new URL(`https://${urlOrHost}`).hostname;
    }
  } catch {
    return null;
  }
  return normalizeHostLabels(host);
}

// Canonical "example.com" or "*.example.com"; null for anything else.
export function parsePanelSystemHostPattern(pattern: string): string | null {
  if (pattern.includes("://")) {
    return null;
  }
  const wildcard = pattern.startsWith("*.");
  const host = normalizePanelSystemHost(wildcard ? pattern.slice(2) : pattern);
  if (host === null) {
    return null;
  }
  return wildcard ? `*.${host}` : host;
}

export function isHostAllowedByPanelSystems(
  urlOrHost: string,
  allowedHosts: readonly string[],
): boolean {
  const host = normalizePanelSystemHost(urlOrHost);
  if (host === null) {
    return false;
  }
  for (const allowed of allowedHosts) {
    const pattern = parsePanelSystemHostPattern(allowed);
    if (pattern === null) {
      continue;
    }
    if (pattern.startsWith("*.") ? host.endsWith(pattern.slice(1)) : host === pattern) {
      return true;
    }
  }
  return false;
}

const secretsDirSchema = z.string().refine(isAbsolute, {
  message: "secretsDir must be an absolute path",
});

const hostPatternSchema = z.string().transform((pattern, ctx) => {
  const canonical = parsePanelSystemHostPattern(pattern);
  if (canonical === null) {
    ctx.addIssue({
      code: "custom",
      message: 'Expected a host name such as "example.com" or "*.example.com"',
    });
    return z.NEVER;
  }
  return canonical;
});

export const panelSystemsConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    secretsDir: secretsDirSchema.optional(),
    allowedHosts: z.array(hostPatternSchema).default([]),
  })
  .strict()
  .superRefine((panelSystems, ctx) => {
    if (panelSystems.enabled && panelSystems.secretsDir === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["secretsDir"],
        message: "secretsDir is required when panel systems are enabled",
      });
    }
    if (panelSystems.enabled && panelSystems.allowedHosts.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["allowedHosts"],
        message: "allowedHosts must list at least one host when panel systems are enabled",
      });
    }
    const seen = new Set<string>();
    for (const [idx, pattern] of panelSystems.allowedHosts.entries()) {
      if (seen.has(pattern)) {
        ctx.addIssue({
          code: "custom",
          path: ["allowedHosts", idx],
          message: "Duplicate allowed host",
        });
      }
      seen.add(pattern);
    }
  });

export type PanelSystemsConfig = z.output<typeof panelSystemsConfigSchema>;
