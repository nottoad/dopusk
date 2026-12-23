import type { AppConfig } from "@dopusk/config";
import { type Clock, createAgentAuthenticator, readAgentsEnabled } from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { createMcpHttpHandler, createPgAgentCredentials } from "@dopusk/mcp";
import type { PgBoss } from "pg-boss";
import { extractClientIp, toRateLimitIpKey } from "../http/client-ip";
import { createSlidingWindowRateLimiter } from "../http/rate-limit";

interface McpEndpointDeps {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  boss: PgBoss;
  queueReady: () => Promise<void>;
  failedBearerLimit: { maxAttempts: number; windowMs: number };
}

export function createMcpEndpoint(
  deps: McpEndpointDeps,
): (request: Request, remoteAddress: string | undefined) => Promise<Response> {
  const handle = createMcpHttpHandler({
    db: deps.db,
    config: deps.config,
    clock: deps.clock,
    boss: deps.boss,
    queueReady: deps.queueReady,
    authenticate: createAgentAuthenticator(createPgAgentCredentials(deps.db).lookup, deps.clock),
  });
  const failures = createSlidingWindowRateLimiter(deps.clock, deps.failedBearerLimit);

  return async (request, remoteAddress) => {
    const client = toRateLimitIpKey(
      extractClientIp(request, remoteAddress, deps.config.http.trustedProxies),
    );
    const refusal = failures.peek(client);
    if (!refusal.allowed) {
      return new Response(null, {
        status: 429,
        headers: { "Cache-Control": "no-store", "Retry-After": String(refusal.retryAfterSeconds) },
      });
    }
    // The setting is read before any credential lookup: while agents are off the endpoint does not exist.
    if (!(await readAgentsEnabled(deps.db))) {
      return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    const response = await handle(request);
    if (response.status === 401) {
      failures.check(client);
    }
    return response;
  };
}
