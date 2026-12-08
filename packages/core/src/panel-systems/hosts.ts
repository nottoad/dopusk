// TEMP(@dopusk/config does not export isHostAllowedByPanelSystems yet, #249 Part 2, when
// packages/config/src/index.ts re-exports it): verbatim copy of the host validator from
// packages/config/src/panel-systems.ts; replace this file with the import.

const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_LITERAL_RE = /^[0-9.]+$/;
const BARE_HOST_FORBIDDEN_RE = /[:/\\@?#[\]]/;

function normalizeHostLabels(host: string): string | null {
  if (host.startsWith("[")) {
    return null;
  }
  const name = host.replace(/\.+$/, "").toLowerCase();
  if (name.length === 0 || name.length > 253 || IPV4_LITERAL_RE.test(name)) {
    return null;
  }
  const labels = name.split(".");
  if (labels.length < 2 || labels.at(-1) === "localhost") {
    return null;
  }
  return labels.every((label) => HOST_LABEL_RE.test(label)) ? name : null;
}

// Canonical host of an HTTPS URL or of a bare host name; null when the address is not acceptable.
export function normalizePanelSystemHost(urlOrHost: string): string | null {
  if (urlOrHost.length === 0 || urlOrHost.length > 2048 || /[\s\0]/.test(urlOrHost)) {
    return null;
  }
  let host: string;
  try {
    if (urlOrHost.includes("://")) {
      const url = new URL(urlOrHost);
      if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
        return null;
      }
      host = url.hostname;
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
