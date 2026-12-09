export const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
} as const;

export function applySecurityHeaders(headers: Record<string, string | number>): void {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    if (headers[key] === undefined) {
      headers[key] = value;
    }
  }
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// The session cookie is SameSite=Lax, which still lets a page on a sibling subdomain send a form
// POST. This check catches such a request only when the browser labels it with `Sec-Fetch-Site`
// or `Origin`; a request with neither header passes, since nothing in it shows which page sent it.
export function isCrossOriginUnsafeRequest(request: Request, appOrigin: string): boolean {
  if (SAFE_METHODS.has(request.method)) {
    return false;
  }
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) {
    return site !== "same-origin" && site !== "none";
  }
  const origin = request.headers.get("origin");
  return origin !== null && origin !== appOrigin;
}

// `/mcp` takes Bearer tokens only, so the panel origin is not special there: a request that names
// an origin must name one listed in `mcp.allowedOrigins`; agents send no `Origin`.
export function isForeignMcpOrigin(request: Request, allowedOrigins: ReadonlySet<string>): boolean {
  const origin = request.headers.get("origin");
  return origin !== null && !allowedOrigins.has(origin);
}

export function createCorsDeniedResponse(): Response {
  return new Response(
    JSON.stringify({
      code: "forbidden",
      message: "Cross-origin requests are not allowed",
      details: { reason: "cross_origin_request" },
    }),
    {
      status: 403,
      headers: {
        "content-type": "application/json; charset=utf-8",
        ...SECURITY_HEADERS,
      },
    },
  );
}
