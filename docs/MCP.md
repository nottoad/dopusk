# MCP server for agents

The MCP adapter lets an agent submit access requests, read grants, decide request items and resolve drift on behalf of a person in dopusk. The HTTP and stdio transports expose the same tools and apply the same authorization rules.

## Run the adapter

From the source workspace, install dependencies and apply the dopusk migrations, including `008_agent_tokens`. Use the same `DOPUSK_CONFIG` and application-role database connection as the API. The worker processes jobs enqueued by MCP.

| Transport | Command | Client configuration |
|---|---|---|
| Streamable HTTP | `bun run apps/mcp/src/main.ts http` | `POST /mcp` with `Authorization: Bearer <credential>` and `Accept: application/json, text/event-stream` |
| stdio | `bun run apps/mcp/src/main.ts stdio` | Inject the MCP credential as `DOPUSK_MCP_TOKEN` and send one UTF-8 JSON-RPC message per line. |

HTTP listens on `127.0.0.1:3001` by default. Override the address with `DOPUSK_MCP_HOST` and `DOPUSK_MCP_PORT`. For remote clients, use a TLS reverse proxy with a request limit per client address. `DOPUSK_MCP_ALLOWED_ORIGINS` sets a comma-separated allowlist of exact origins. The default allowlist is empty.

HTTP returns JSON responses and accepts notifications with an empty `202` response. `GET /mcp` returns `405`. Initialize with protocol version `2025-11-25` and send the negotiated version in `MCP-Protocol-Version` on subsequent HTTP requests. The HTTP handler rejects supplied origins outside the configured allowlist.

Server logs go to stderr. Stdout carries JSON-RPC messages in stdio mode.

## Register and revoke credentials

For management commands, obtain `session.token` from `GET /api/auth/get-session` using your signed-in dopusk client. Pass that field directly to the CLI through the process secret environment as `DOPUSK_MCP_SESSION_TOKEN`. A signed-in person, including an administrator, can register a credential only for themselves. Only a signed-in administrator can revoke a credential.

For registration, generate 32 cryptographically random bytes, encode them as unpadded base64url and prepend `dpsk_ag_`. Keep the credential in a secret store and inject it as `DOPUSK_MCP_TOKEN`. Use the stored MCP credential in the client.

```sh
bun run apps/mcp/src/main.ts register-token [<comma-separated-scopes>] [<ttl-days>]
bun run apps/mcp/src/main.ts revoke-token <credential-id>
```

Registration returns the credential ID and expiration timestamp. It defaults to `mcp:read` for 30 days and accepts a lifetime from 1 to 90 days. PostgreSQL stores the SHA-256 digest and lifecycle metadata. The adapter checks expiration, revocation, current role, active status and sign-in ban on every call. A sign-in ban or deactivation revokes existing credentials permanently.

The management CLI records registration and revocation as `cli.command` events with the authenticated person's identity and credential metadata. The storage change and its audit event commit together.

## Tools and scopes

| Tool | Scope | Input and behavior |
|---|---|---|
| `create_request` | `mcp:request` | `{ items, justification?, beneficiaryId? }`. Uses the normal catalog, term and request-for-others rules. |
| `list_my_grants` | `mcp:read` | `{ history?, limit?, cursor? }`. Lists grants of the delegated person. |
| `get_person_grants` | `mcp:read` | `{ id }` for a person. Returns grants visible to the delegated person. |
| `decide_request_item` | `mcp:approve` | `{ itemId, decision, comment? }`. The person must be eligible to decide a standard access or extension item. |
| `accept_drift` | `mcp:drift` | `{ id }` for an extra drift item or a missing item with a level difference. An administrator can record extra access as an imported grant, or set the level of an active grant to the level observed in the system. |
| `enforce_drift` | `mcp:drift` | `{ id }` for a drift item. An administrator can queue a correction and receives the task ID. |

The delegated person cannot decide their own request, decide another step of the same item, or resolve drift on their own account. `tools/list` reflects the current role and scopes. Each process allows up to 60 read calls and 10 mutation calls per credential per minute and accepts messages up to 64 KiB.

Tool execution errors contain a code and, when available, a domain reason code. Mutation audit events record the person as the actor ID, `agent` as the actor kind and the credential ID in the details. Business writes, audit records and any queue enqueue commit in the same transaction. Read tools use the existing access visibility policy.
