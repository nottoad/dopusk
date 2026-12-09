# MCP endpoint for agents

The MCP endpoint lets an agent submit access requests, read grants, decide request items and resolve drift on behalf of a person in dopusk. It is part of the running instance: `api` serves it on the panel address at `https://<panel>/mcp`. There is no separate process, port or image, and no stdio transport ([ADR-0017](adr/0017-mcp-endpoint-in-api.md)).

## Connect an agent

Apply the dopusk migrations, run `api` and `worker`, and give the agent a credential (see [Register and revoke credentials](#register-and-revoke-credentials)). The worker processes the jobs that MCP tools enqueue.

Configure the MCP client for Streamable HTTP with the address `https://<panel>/mcp` and the header `Authorization: Bearer <credential>`. Each request is `POST /mcp` with `Content-Type: application/json` and `Accept: application/json, text/event-stream`.

HTTP returns JSON responses and accepts notifications with an empty `202` response. `GET /mcp` returns `405`. Initialize with protocol version `2025-11-25` and send the negotiated version in `MCP-Protocol-Version` on subsequent requests.

The endpoint takes the credential only from the `Authorization: Bearer` header. The sign-in session cookie of the panel does not authenticate a request to `/mcp`.

Agents send no `Origin` header. A request that carries one is refused with `403` unless that exact origin is listed in `mcp.allowedOrigins` of the installation configuration. The list is empty by default, the origin of the panel is not implied, and it applies to `/mcp` only. The endpoint never sends `Access-Control-Allow-*` headers, so a web page cannot call it from another origin.

```yaml
mcp:
  allowedOrigins:
    - https://agent.example.com
```

Each limit below applies to one `api` replica and resets when the replica restarts:

- A message is at most 64 KiB.
- A credential makes up to 60 read calls and 10 mutation calls per minute.
- A client address with 10 failed Bearer attempts in a minute (a missing, malformed, unknown, expired or revoked credential) receives `429` with `Retry-After` for every request, valid credentials included, until the oldest failure leaves the minute. The address is the connection address; `X-Forwarded-For` and `X-Real-IP` are read only when the connection comes from a loopback or private address.

## Register and revoke credentials

The panel does not issue agent credentials yet, so a signed-in person registers one from the command line with the image entry point:

```sh
dopusk agent-token register [<comma-separated-scopes>] [<ttl-days>]
dopusk agent-token revoke <credential-id>
```

Both commands connect to the database with the application-role URL of the installation (`DOPUSK_DATABASE_URL`, with the same configuration as `api`). Obtain `session.token` from `GET /api/auth/get-session` using your signed-in dopusk client and pass that field through the process secret environment as `DOPUSK_MCP_SESSION_TOKEN`. A signed-in person, including an administrator, can register a credential only for themselves. Only a signed-in administrator can revoke a credential.

For registration, generate 32 cryptographically random bytes, encode them as unpadded base64url and prepend `dpsk_ag_`. Keep the credential in a secret store and inject it into the command as `DOPUSK_MCP_TOKEN`. Use the same credential in the MCP client.

Registration returns the credential ID and expiration timestamp. It defaults to `mcp:read` for 30 days and accepts a lifetime from 1 to 90 days. PostgreSQL stores the SHA-256 digest and lifecycle metadata. The endpoint checks expiration, revocation, current role, active status and sign-in ban on every call. A sign-in ban or deactivation revokes existing credentials permanently.

The commands record registration and revocation as `cli.command` events with the authenticated person's identity and credential metadata. The storage change and its audit event commit together.

## Tools and scopes

| Tool | Scope | Input and behavior |
|---|---|---|
| `create_request` | `mcp:request` | `{ items, justification?, beneficiaryId? }`. Uses the normal catalog, term and request-for-others rules. |
| `list_my_grants` | `mcp:read` | `{ history?, limit?, cursor? }`. Lists grants of the delegated person. |
| `get_person_grants` | `mcp:read` | `{ id }` for a person. Returns grants visible to the delegated person. |
| `decide_request_item` | `mcp:approve` | `{ itemId, decision, comment? }`. The person must be eligible to decide a standard access or extension item. |
| `accept_drift` | `mcp:drift` | `{ id }` for an extra drift item or a missing item with a level difference. An administrator can record extra access as an imported grant, or set the level of an active grant to the level observed in the system. |
| `enforce_drift` | `mcp:drift` | `{ id }` for a drift item. An administrator can queue a correction and receives the task ID. |

The delegated person cannot decide their own request, decide another step of the same item, or resolve drift on their own account. `tools/list` reflects the current role and scopes.

Tool execution errors contain a code and, when available, a domain reason code. Mutation audit events record the person as the actor ID, `agent` as the actor kind and the credential ID in the details. Business writes, audit records and any queue enqueue commit in the same transaction. Read tools use the existing access visibility policy.
