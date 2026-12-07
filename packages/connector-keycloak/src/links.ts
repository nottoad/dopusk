const BUILT_IN_CLIENTS = new Set([
  "_system",
  "account",
  "account-console",
  "admin-cli",
  "admin-permissions",
  "broker",
  "realm-management",
  "security-admin-console",
]);

const LINK_FIELDS = ["home", "root", "redirect"] as const;
type LinkField = (typeof LINK_FIELDS)[number];

export interface KeycloakLinkClient {
  readonly clientId: string;
  readonly name?: string;
  readonly enabled?: boolean;
  readonly bearerOnly?: boolean;
  readonly protocol?: string;
  readonly standardFlowEnabled?: boolean;
  readonly implicitFlowEnabled?: boolean;
  readonly baseUrl?: string;
  readonly rootUrl?: string;
  readonly redirectUris?: readonly string[];
}

interface ClientLinks {
  readonly field: LinkField;
  readonly label: string;
  readonly urls: readonly string[];
}

export type GroupLinkAttrs =
  | { webUrl: string; webUrlFrom: { client: string; field: LinkField }; webUrlLabel: string }
  | { webUrlMissing: "no_client" | "no_url" }
  | { webUrlMissing: "ambiguous"; webUrlCandidates: { url: string; client: string }[] };

function isLocalHost(hostname: string): boolean {
  const host = hostname.replace(/\.$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    /^(?:127\.\d+\.\d+|169\.254\.\d+)\.\d+$/.test(host) ||
    /^\[(?:::1?\]|fe[89ab][\da-f]:|::ffff:(?:7f[\da-f]{2}:|a9fe:|0:0\]))/.test(host)
  );
}

function parseWebUrl(value: unknown, trailingPathWildcard = false): URL | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  const checked = trailingPathWildcard ? value.slice(0, -1) : value;
  if (/[\\\p{Cc}\s*]/u.test(checked) || checked.includes("${")) return undefined;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(checked)?.[1];
  if (!authority || authority.includes("@")) return undefined;

  const url = URL.parse(value);
  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.hostname.includes("*") ||
    url.href.length > 2048 ||
    isLocalHost(url.hostname)
  ) {
    return undefined;
  }
  return url;
}

function redirectUrl(value: unknown): URL | undefined {
  if (typeof value !== "string") return undefined;
  const wildcard = /^https?:\/\/[^/?#*]+\/[^?#*]*\*$/i.test(value);
  const url = parseWebUrl(value, wildcard);
  if (!url) return undefined;
  url.pathname = wildcard ? url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1) : "/";
  url.search = "";
  url.hash = "";
  return url;
}

function clientLinks(client: KeycloakLinkClient, serviceClientId: string): ClientLinks | undefined {
  if (
    BUILT_IN_CLIENTS.has(client.clientId) ||
    client.clientId === serviceClientId ||
    client.enabled === false ||
    client.bearerOnly === true ||
    (client.protocol === "openid-connect" &&
      !client.standardFlowEnabled &&
      !client.implicitFlowEnabled)
  ) {
    return undefined;
  }

  const name = typeof client.name === "string" ? client.name.trim() : "";
  const label = name && !name.includes("${") ? name : client.clientId;
  const root = parseWebUrl(client.rootUrl);
  const home = client.baseUrl;
  if (typeof home === "string" && home.length > 0) {
    // Keep the Keycloak Root URL path prefix when joining a slash-prefixed Home URL.
    const address =
      root && home.startsWith("/") && !home.startsWith("//")
        ? `${root.href.replace(/\/+$/, "")}${home}`
        : home;
    const url = parseWebUrl(address);
    return url ? { field: "home", label, urls: [url.href] } : undefined;
  }
  if (root) return { field: "root", label, urls: [root.href] };

  const redirects = Array.isArray(client.redirectUris) ? client.redirectUris : [];
  const urls = redirects.map(redirectUrl).filter((url): url is URL => url !== undefined);
  const httpsHosts = new Set(
    urls.filter(({ protocol }) => protocol === "https:").map(({ host }) => host),
  );
  const preferred = urls.filter(
    ({ protocol, host }) => protocol === "https:" || !httpsHosts.has(host),
  );
  return preferred.length > 0
    ? { field: "redirect", label, urls: preferred.map(({ href }) => href).sort() }
    : undefined;
}

export function listClientLinks(clients: readonly KeycloakLinkClient[], serviceClientId: string) {
  const links = new Map<string, ClientLinks>();
  for (const client of clients) {
    const link = clientLinks(client, serviceClientId);
    if (link) links.set(client.clientId, link);
  }
  return links;
}

export function resolveGroupLink(
  roles: Readonly<Record<string, readonly string[]>> | undefined,
  links: ReadonlyMap<string, ClientLinks>,
  parentLink: GroupLinkAttrs | undefined,
): GroupLinkAttrs {
  const clients = Object.keys(roles ?? {})
    .filter((client) => roles?.[client]?.length)
    .sort();
  if (clients.length === 0) return parentLink ?? { webUrlMissing: "no_client" };

  for (const field of LINK_FIELDS) {
    const byUrl = new Map<string, { client: string; label: string }>();
    for (const client of clients) {
      const link = links.get(client);
      if (link?.field !== field) continue;
      for (const url of link.urls) {
        if (!byUrl.has(url)) byUrl.set(url, { client, label: link.label });
      }
    }
    if (byUrl.size > 1) {
      return {
        webUrlMissing: "ambiguous",
        webUrlCandidates: [...byUrl].slice(0, 5).map(([url, { client }]) => ({ url, client })),
      };
    }
    const winner = byUrl.entries().next().value;
    if (winner) {
      const [url, { client, label }] = winner;
      return { webUrl: url, webUrlFrom: { client, field }, webUrlLabel: label };
    }
  }
  return { webUrlMissing: "no_url" };
}
