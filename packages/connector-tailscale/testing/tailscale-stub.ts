import { expect } from "bun:test";

export const samplePolicy = `{
  // Maintained by the network administrator.
  "groups": {
    "group:staff": ["Existing@example.com", "first-login@example.com",],
    "group:other": ["other@example.com"],
  },
  "grants": [{"src":["group:staff"],"dst":["tag:app"],"ip":["tcp:443"]}],
  "acls": [{"action":"accept","src":["group:staff"],"dst":["tag:app:22"]}],
}`;

export interface StubUser {
  id: string;
  loginName: string;
  role: string;
  status: string;
  type: "member" | "shared";
}

export function createTailscaleStub(
  initial = samplePolicy,
  users: StubUser[] = [
    {
      id: "100",
      loginName: "Existing@example.com",
      role: "member",
      status: "active",
      type: "member",
    },
  ],
) {
  let revision = 1;
  let policy = initial;
  let exchanges = 0;
  const tokens = new Set<string>();
  const calls: string[] = [];
  const conditions: (string | null)[] = [];
  const oauthScopes: string[] = [];
  const state = {
    externallyManaged: false,
    beforePolicyWrite: undefined as (() => void) | undefined,
    policyWriteError: undefined as number | undefined,
    apiError: undefined as number | undefined,
    rejectTokenExchanges: false,
    rejectApiTokens: false,
    readOnlyCredential: false,
    retryAfter: "7",
    tokenLifetime: 3600,
  };

  function setPolicy(text: string) {
    policy = text;
    revision += 1;
  }

  return {
    calls,
    conditions,
    oauthScopes,
    state,
    setPolicy,
    get policy() {
      return policy;
    },
    revokeIssuedTokens() {
      tokens.clear();
    },
    async fetch(url: URL, init: RequestInit) {
      expect(url.origin).toBe("https://api.tailscale.com");
      expect(init.redirect).toBe("manual");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      const method = init.method ?? "GET";
      calls.push(`${method} ${url.pathname}`);
      const headers = new Headers(init.headers);
      if (url.pathname === "/api/v2/oauth/token" && method === "POST") {
        expect(headers.get("content-type")).toBe("application/x-www-form-urlencoded");
        const form = new URLSearchParams(String(init.body));
        expect(form.get("grant_type")).toBe("client_credentials");
        expect(form.get("client_id")).toBe("example-client");
        expect(form.has("client_secret")).toBe(true);
        const scope = form.get("scope") ?? "";
        expect(["policy_file users", "policy_file:read users:read"]).toContain(scope);
        oauthScopes.push(scope);
        await Promise.resolve();
        if (state.rejectTokenExchanges) {
          return Response.json({ error: "invalid_client" }, { status: 400 });
        }
        if (state.readOnlyCredential && scope === "policy_file users") {
          return Response.json({ error: "invalid_scope" }, { status: 400 });
        }
        exchanges += 1;
        const value = `fixture-${exchanges}`;
        tokens.add(value);
        return Response.json({
          access_token: value,
          token_type: "Bearer",
          expires_in: state.tokenLifetime,
          scope,
        });
      }
      const bearer = headers.get("authorization")?.slice("Bearer ".length) ?? "";
      if (state.rejectApiTokens || !tokens.has(bearer)) return new Response(null, { status: 401 });
      if (state.apiError !== undefined) {
        return new Response(null, {
          status: state.apiError,
          headers: { "Retry-After": state.retryAfter },
        });
      }

      if (url.pathname === "/api/v2/tailnet/-/acl") {
        expect(headers.get("accept")).toBe("application/hujson");
        if (method === "GET") return new Response(policy, { headers: { etag: `"${revision}"` } });
        if (method === "POST") {
          expect(headers.get("content-type")).toBe("application/hujson");
          const etag = headers.get("if-match");
          conditions.push(etag);
          state.beforePolicyWrite?.();
          if (etag !== `"${revision}"`) return new Response(null, { status: 412 });
          if (state.policyWriteError !== undefined) {
            const status = state.policyWriteError;
            state.policyWriteError = undefined;
            return Response.json({ message: "Policy test failed" }, { status });
          }
          setPolicy(String(init.body));
          return new Response(policy);
        }
      }
      if (url.pathname === "/api/v2/tailnet/-/settings" && method === "GET") {
        return Response.json({ aclsExternallyManagedOn: state.externallyManaged });
      }
      if (url.pathname === "/api/v2/tailnet/-/users" && method === "GET") {
        expect(url.searchParams.get("type")).toBe("member");
        return Response.json({ users });
      }
      const user = users.find(({ id }) => url.pathname === `/api/v2/users/${id}/suspend`);
      if (user && method === "POST") {
        user.status = "suspended";
        return new Response(null, { status: 200 });
      }
      throw new Error(`Unexpected Tailscale stub route: ${method} ${url.pathname}`);
    },
  };
}
