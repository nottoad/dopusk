---
title: "ADR-0010: Tailscale and Headscale Policy Groups"
sidebarTitle: "ADR-0010: Tailscale and Headscale"
description: "How dopusk ties Tailscale and Headscale network access to catalog grants through policy groups."
---

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

Installations with an existing Tailscale or Headscale network need to tie
network access to catalog grants. Each control plane exposes a single HuJSON
policy document. Network administrators use the console or API to maintain
the policy, including the rules that reference its groups.

## Decision

1. **One package, two system types.** `tailscale` targets a single Tailscale
   tailnet and `headscale` targets a single Headscale server. Both use the same
   HuJSON editor. The `/schema` entry contains connection validation and
   catalog metadata. The worker receives the credential from
   `oauthClientSecretEnv` or `apiKeyEnv` respectively. The Tailscale OAuth
   client ID belongs in the connection. The Headscale API key has
   server-wide administrative privileges.
2. **Existing, explicitly scoped groups.** An administrator declares group
   arrays in the policy and references them from the rules. A catalog
   reference is `group:<name>` with membership as its only level.
   `connection.scope.groups` sets the boundary for catalog references,
   linked-member import and member operations. The clients reject member
   reads and writes outside the scope before obtaining credentials or
   making an HTTP request. An empty scope allows no group operations.
3. **Derived account keys.** A group member is the account's normalized login
   address. Headscale also supports `<name>@` for local users. Headscale
   writes require version 0.29.5 or later because older versions can fail
   to resolve an entire group that refers to a user who has yet to join.
4. **Preserve the policy document.** The editor locates the target group
   with a HuJSON tokenizer and edits its string entries in place. It
   verifies that the resulting document has the expected single membership
   change and that the text outside the target array is byte-identical.
   The editor preserves the policy's comments, neighboring groups and
   access rules. Missing, ambiguous and non-string group definitions cause
   the operation to fail.
5. **Guard each update.** A policy client serializes writes for its system.
   Tailscale updates include the ETag returned with the original policy in
   `If-Match`. HTTP 412 triggers a reread and another attempt. The client
   refuses to update externally managed policies. Headscale updates require
   database policy mode. Immediately before a PUT, the client rereads the
   policy and compares the text and `updatedAt`. It retries if either has
   changed and checks that the PUT response contains the submitted text.
   After three conflicting attempts, the operation returns a retryable
   error.

## Consequences

The [native VPN module](./0009-vpn-module.md) covers installations that need
dopusk to manage gateway peers and profiles. This connector covers existing
control planes. Tailscale and Headscale distribute access policy, handle
device authentication and keep the data path independent of dopusk. The
connector requires no gateway agent, schema migration or new dependency.

An administrator editing the policy can still race a Headscale PUT after
the final read. Headscale offers no atomic conditional write for this
endpoint. Tailscale's ETag protects the whole document, including concurrent
edits to rules and unrelated groups. A GitOps or Terraform pipeline that
replaces the full policy can overwrite managed membership after either
connector writes. Keep such systems in observe mode.

## References

- [HuJSON](https://github.com/tailscale/hujson)
- [Tailscale policy file API](https://tailscale.com/api#tag/PolicyFile)
- [Headscale policy API, v0.29.8](https://github.com/juanfont/headscale/blob/v0.29.8/gen/openapiv2/headscale/v1/headscale.swagger.json)
