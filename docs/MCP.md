# MCP endpoint for agents

The MCP endpoint lets an agent submit access requests, read grants, find people, decide request items, resolve drift and offboard people on behalf of a person in dopusk. It is part of the running instance: `api` serves it on the panel address at `https://<panel>/mcp`. There is no separate process, port or image, and no stdio transport ([ADR-0017](adr/0017-mcp-endpoint-in-api.md)).

## Connect an agent

Apply the dopusk migrations, run `api` and `worker`, and turn agents on and give the agent a credential (see [Issue and revoke credentials](#issue-and-revoke-credentials)). The worker processes the jobs that MCP tools enqueue.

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
- A client address with 10 failed Bearer attempts in a minute (a missing, malformed, unknown, expired or revoked credential) receives `429` with `Retry-After` for every request, valid credentials included, until the oldest failure leaves the minute. By default the address is the connection address; `X-Forwarded-For` and `X-Real-IP` are read only when that address is loopback, private or link-local, or is missing or cannot be parsed. With a non-empty `http.trustedProxies` those ranges no longer apply: the proxy headers are ignored when the connection address is known and not listed ([Client address behind a proxy](INSTALL.md#client-address-behind-a-proxy)).

## Issue and revoke credentials

Agent access is off by default. An administrator turns it on in **Settings → Agent access** (`/admin/settings`), with the **Allow agents** row, or via the setting `agentsEnabled` in `PUT /api/admin/settings` (see [Admin settings](ADMIN.md#admin-settings)). While it is off, `/mcp` refuses every request, issuing is refused with `403` and the reason `agents_disabled`, and existing credentials do not work. Listing and revoking stay available, and turning the setting back on restores only the credentials that still pass the other checks made on every call: revocation, expiry, the person's active status and sign-in ban, with scopes limited to their current role.

A signed-in person issues and revokes agent credentials for themselves in the **Agent keys** panel of the header account menu, or directly through the routes below with a signed-in client (the sign-in session cookie, with the usual same-origin rules of the panel):

| Request | What it does |
|---|---|
| `POST /api/me/agent-credentials` with `{ "label": "CI helper", "scopes": ["mcp:read"], "ttlDays": 30 }` | Issues a credential (`label` is optional, 1–64 characters) and returns `{ credential: { id, label?, scopes, createdAt, expiresAt }, token }` with `Cache-Control: no-store`. |
| `GET /api/me/agent-credentials` | Lists your credentials, revoked and expired ones included, without the secret. |
| `DELETE /api/me/agent-credentials/:id` | Revokes one of your credentials. |
| `GET /api/admin/agent-credentials` and `DELETE /api/admin/agent-credentials/:id` | An administrator lists and revokes the credentials of anyone. |

The server generates the token (`dpsk_ag_` and 32 random bytes as unpadded base64url) and returns it in this one response. Copy it into the secret store of the agent right away: PostgreSQL keeps only its SHA-256 digest, so nobody can show it again, and a lost token is revoked and issued anew. Use it as the `Bearer` value in the MCP client.

The lifetime is 1 to 90 days and the scopes are those of the [tools table](#tools-and-scopes). A scope beyond your current role is refused with `403` and the reason `scope_beyond_role` and is never trimmed silently: `mcp:drift` and `mcp:offboard` need the administrator role. The endpoint still checks expiration, revocation, current role, active status and sign-in ban on every call, and takes the intersection of the scopes and the current role. A sign-in ban or deactivation revokes existing credentials permanently.

Another person's credential answers `404` on the routes under `/api/me`, as an unknown or already revoked one does, so its existence stays hidden. A credential can carry an optional `label` (1–64 trimmed characters without control characters), returned in both `/api/me/agent-credentials` and `/api/admin/agent-credentials`; a last-use time is not recorded yet.

Issuing and revoking write an `agent_credential.issued` or `agent_credential.revoked` event to the audit log with the person's identity and the credential ID, scopes and expiration, and the storage change and the event commit together. The event holds neither the token nor its digest. The former `dopusk agent-token` commands are gone; events they recorded earlier stay in the log as `cli.command`.

## Tools and scopes

| Tool | Scope | Input and behavior |
|---|---|---|
| `create_request` | `mcp:request` | `{ items, justification?, beneficiaryId? }`. Uses the normal catalog, term and request-for-others rules. |
| `list_my_grants` | `mcp:read` | `{ history?, limit?, cursor? }`. Lists grants of the delegated person. |
| `get_person_grants` | `mcp:read` | `{ id }` for a person. Returns grants visible to the delegated person. |
| `list_people` | `mcp:read` | `{ q?, status?, kind?, email?, includeMerged?, limit?, cursor? }`. Finds people by name or login, as the people directory of the panel does. Only an administrator's agent may filter or search by email and sees emails. |
| `decide_request_item` | `mcp:approve` | `{ itemId, decision, comment? }`. The person must be eligible to decide a standard access or extension item. |
| `accept_drift` | `mcp:drift` | `{ id }` for an extra drift item or a missing item with a level difference. An administrator can record extra access as an imported grant, or set the level of an active grant to the level observed in the system. |
| `enforce_drift` | `mcp:drift` | `{ id }` for a drift item. An administrator can queue a correction and receives the task ID. |
| `preview_offboarding` | `mcp:offboard` | `{ personId, ownershipTransfer?, allowRetireServiceIdentities? }`. Shows what offboarding the person would do and refuse, with a `planDigest`. Writes nothing. See [Offboard people](#offboard-people). |
| `execute_offboarding` | `mcp:offboard` | The input of `preview_offboarding` plus `justification`, `planDigest` and `idempotencyKey`. Runs the previewed offboarding or opens its plan. Annotated `destructiveHint: true`. |

The delegated person cannot decide their own request, decide another step of the same item, or resolve drift on their own account. `tools/list` reflects the current role and scopes.

### Offboard people

An administrator's agent with `mcp:offboard` offboards one person per call in two steps:

1. `preview_offboarding` lists the person's accounts with the protected ones flagged (those the worker would refuse to disable), open grants, packages, pending request items, owned systems and entitlements, and the service identities the person owns with the action for each (`transfer` or `retire`). It adds the outcome (`offboarded` or `pending_approval`), the blockers, and a `planDigest`: the SHA-256 digest of everything the decision depends on and of the input.
2. `execute_offboarding` takes the same input plus a `justification`, the `planDigest` and an `idempotencyKey` (8–128 characters from `A–Z`, `a–z`, `0–9`, `.`, `_`, `:` and `-`). It recomputes the plan under the offboarding locks and refuses with `conflict` and the reason `stale_revision` when the digest differs, so a change made after the preview never runs unseen.

What only the panel decides is refused, and the reason names it: the delegated administrator themselves (`own_account`), another administrator (`admin_target`), a service identity (`service_identity_target`), a person whose account is protected, or who owns a service identity with a protected account that would be retired (`protected_account`), an already disabled person (`person_disabled`), the last active administrator (`last_admin`), and a person with an open offboarding plan (`offboarding_already_open`). Active service identities that the handoff does not transfer are retired only with `allowRetireServiceIdentities: true`; without it the call is refused with `confirmation_required`. `preview_offboarding` lists these reasons as blockers. A refused run changes nothing, and the person stays active.

The run follows the setting `offboardingRequiresApproval`. When it is on, the call only opens a plan (`pending_approval`) that another administrator approves in the panel: the administrator whose agent opened the plan cannot approve it (`own_request`), and no tool approves plans. When it is off, the person is offboarded at once. Neither tool takes an effective date, and an unknown field such as `effectiveAt` is refused with `validation`: a plan scheduled by an agent would later run without these refusals, so a deferred offboarding is set up in the panel.

The answer is `{ personId, status, planDigest, requestId?, planId? }`. A repeated call with the same credential, `idempotencyKey` and input within 24 hours returns the stored answer and writes nothing, so a lost answer is safe to retry; the same key with other input is refused with `idempotency_conflict`. A refused call leaves its key unused. The audit events carry the `planDigest` and the `idempotencyKey` next to the credential ID, and the justification as the comment.

Tool execution errors contain a code and, when available, a domain reason code. Mutation audit events record the person as the actor ID, `agent` as the actor kind and the credential ID in the details. Business writes, audit records and any queue enqueue commit in the same transaction. Read tools use the existing access visibility policy.
