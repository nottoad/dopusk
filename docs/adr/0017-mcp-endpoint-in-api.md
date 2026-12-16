# ADR 0017: MCP Endpoint in `api`

- Status: Accepted
- Date: 2026-12-09

## Context

The MCP adapter ran as its own process, `apps/mcp`, with a Streamable HTTP server on a port of its own and a stdio transport that needs the database URL on the machine of the agent. It was not the entry point of the image, and neither the Compose files nor the Helm chart started it, so an operator had no supported way to offer it. A person who wants an agent to act for them cannot connect to the instance they already use.

An agent should connect over HTTPS to the address of the running instance, `https://<panel>/mcp`, with a credential of its own. That needs no extra image, process, port or database access on the agent side.

## Decision

1. **`api` serves `POST /mcp` on the panel address.** The MCP protocol, tools, logging and HTTP handler (`createMcpHttpHandler`) live in the package `packages/mcp` (`@dopusk/mcp`, tier 4 next to `notify`). The package reads no environment and starts no server; `apps/api` wires it to its database, clock and queue and mounts the handler as a route. The route sits outside `/api`, so it takes no part in session sign-in.
2. **Bearer credentials only.** `/mcp` authenticates with `Authorization: Bearer <agent credential>`. The sign-in session cookie is ignored, so a browser cannot use a panel session to reach the endpoint.
3. **Origin guard.** The cross-origin guard of `api` covers `/mcp`: a request without `Origin` passes (agents send none), and a request with `Origin` passes only when that exact origin is listed in `mcp.allowedOrigins` of the installation configuration, which replaces the former `DOPUSK_MCP_ALLOWED_ORIGINS`. The list is empty by default, applies to `/mcp` only and does not imply the panel origin. `Sec-Fetch-Site` is not read. The endpoint sends no `Access-Control-Allow-*` headers, and a preflight is refused like on every other path. This is the `Origin` check that the MCP transport specification requires against DNS rebinding.
4. **Limits.** The limits of the handler stay: 64 KiB per message, `Accept` and `Content-Type` checks, and 60 read and 10 mutation calls per credential per minute. The api adds a limit on failed Bearer attempts per client address, taken from the same sliding-window limiter and client-address rules as the sign-in link (10 a minute). An address over the limit receives `429` before any database lookup, valid credentials included. A random 32-byte credential cannot be guessed, so the limit exists against noise and database load, not against guessing.
5. **Tools only queue.** The tools write state, audit and queue entries in one transaction and return task IDs; they call no external system, so the rule that `api` never calls external systems holds. A mutating tool starts the queue connection the first time it is used, like the HTTP routes do.
6. **stdio and the separate process are removed.** `apps/mcp`, its `Bun.serve` entry point and the stdio transport are deleted without aliases. stdio needs the database URL on the agent machine, which an instance does not give out.
7. **The panel issues the credentials.** `POST /api/me/agent-credentials` generates the token on the server (`dpsk_ag_` and 32 random bytes as base64url), returns it once and stores only its SHA-256 digest. `GET` and `DELETE /api/me/agent-credentials` list and revoke the caller's own credentials, and `GET` and `DELETE /api/admin/agent-credentials` let an administrator list and revoke any. Another person's credential answers `404` on the own-credentials routes, so its existence stays hidden. A scope beyond the current role (`mcp:drift` without the administrator role) is refused with `403` and the reason `scope_beyond_role` instead of being trimmed. Issuing and revoking write an `agent_credential.issued` or `agent_credential.revoked` audit event in the transaction that changes the credential; the event holds neither the token nor its digest. The `dopusk agent-token` commands and their `DOPUSK_MCP_TOKEN` and `DOPUSK_MCP_SESSION_TOKEN` inputs are removed without aliases.
8. **An administrator setting turns agents on.** `agentsEnabled` is off by default. An unreadable stored value counts as off. While it is off, `/mcp` refuses requests before credential lookup. The client-address limit in point 4 can return `429` before the setting is checked. `POST /api/me/agent-credentials` is refused with `403` and the reason `agents_disabled`, and existing credentials do not work. Listing and revoking stay available. Turning the setting back on restores only credentials that pass the revocation, expiry, active status, sign-in ban, and role checks. The person's current role limits the scopes they can use.

## Rejected options

- **A `dopusk mcp` process in the same image.** It would isolate MCP from the panel process, but it needs a Deployment, a Service and a NetworkPolicy, path rules in `ingress.yaml` and `httproute.yaml`, a second service in both Compose files, and a proxy rule for `/mcp` at every operator who runs their own proxy. The database URL and the network rules then reach one more process, and the address of the agent is the panel address only through that routing. About five to six tasks, two of them for the chart and Compose, for isolation that the credential scopes and the role intersection already provide at the application level.
- **Keep the separate process and describe how to start it.** It costs nothing in code but leaves the operator with the port, the host and the proxy. Credentials need a raw session token and direct database access, and stdio needs the database URL on the machine of the agent. It does not give an agent an address on the running instance.

## Consequences

- The address of the agent is the address of the panel. Ingress, HTTPRoute, the NetworkPolicy and the Compose files need no change: `/` already covers `/mcp` on the `api` port.
- The surface of `api` grows by one route with Bearer authentication. The origin guard, the body limit and the failed-Bearer limit protect it; the limits are counted in the memory of each replica, so with two `api` replicas the effective limits double (`ARCHITECTURE.md`, section 7).
- `@dopusk/mcp` is a package, so `apps`-to-`apps` imports stay forbidden. `api` imports it for the handler and the credential store; the CLI no longer depends on it.
- `DOPUSK_MCP_HOST`, `DOPUSK_MCP_PORT`, `DOPUSK_MCP_ALLOWED_ORIGINS`, `DOPUSK_MCP_TOKEN` and `DOPUSK_MCP_SESSION_TOKEN` no longer exist.
- Credentials are no longer recorded as `cli.command` events. Events stored earlier keep the command names `mcp register-token` and `mcp revoke-token`; new ones use `agent_credential.issued` and `agent_credential.revoked`.
