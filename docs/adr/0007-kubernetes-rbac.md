---
title: "ADR-0007: Kubernetes Access Through RoleBindings and ClusterRoleBindings"
sidebarTitle: "ADR-0007: Kubernetes RBAC"
description: "How dopusk observes, provisions and revokes Kubernetes access with RoleBindings and ClusterRoleBindings."
---

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

dopusk needs to observe namespace and cluster access and provision and revoke it for
individual Kubernetes users. The cluster authenticates those users through OIDC.
dopusk approves access, keeps its expiry and reconciles the observed membership
with active grants.

## Decision

1. **One namespace or the entire cluster per catalog item.** A system represents a cluster. Its
   connection specifies an explicit namespace allowlist, additional denied
   namespaces and an ordered ladder of one to six ClusterRoles. The default
   ladder is `view`, `edit`, `admin`. A catalog item identifies the namespace as
   `ns:<name>` and sets a default and optional maximum level from that ladder.
   The administrator orders custom roles by privilege. The connector enforces
   the configured scope, role ladder and protected subjects. It excludes
   every namespace with a `kube-` prefix. Cluster access requires
   `scope.cluster: true`. The catalog item uses `cluster` and an independent
   `clusterLevels` ladder that defaults to `[view]`. With cluster access
   disabled, the connector makes no requests to the ClusterRoleBinding endpoint.
   Core enforces each catalog item's current level range at submission and before
   applying a grant through `sync_grant`.
2. **One managed binding per scope and OIDC user.** Use RoleBindings for
   namespaces and ClusterRoleBindings for cluster access. Match the cluster's OIDC
   username mapping to the same identity provider used for dopusk sign-in.
   Configure a nonempty prefix outside `system:` and use the user's `sub`
   claim by default. An installation can choose `email` when the cluster
   verifies that claim. Use `kubectl auth whoami` to confirm that the cluster's
   username matches the expected subject. Kubernetes compares subjects
   case-sensitively. A change to the email or its case changes the subject.
   The derived account represents that subject without creating a Kubernetes user.
3. **Ownership of bindings.** Each managed binding names one `User` and one
   ClusterRole. Its deterministic name includes the level
   and a hash of the subject. It carries the `app.kubernetes.io/managed-by:
   dopusk` label along with the subject hash and level. A level change creates
   the replacement before deleting previous bindings because `roleRef` is
   immutable. Grant changes and revocations delete dopusk-owned bindings for
   the subject in that scope even at retired levels, with UID and resource
   version preconditions. A denied deletion fails with `system_denied`. Revocation
   also fails if an owned binding remains after deletion or an external direct
   binding still grants a ladder role to the same user. The snapshot includes
   owned bindings at retired levels and direct user bindings on ladder roles
   from any manager. Group bindings on ladder roles appear as object metadata.
   Reconciliation observes direct user access that matches the configured
   prefix and excludes protected subjects. Verify imported dopusk-owned
   bindings before removing the external originals.
   [Kubernetes RBAC](https://kubernetes.io/docs/reference/access-authn-authz/rbac/)
4. **Least-privilege service account and admission policy.** Give the worker
   `get` on configured namespace and ClusterRole names. Within each allowed
   namespace, grant `get`, `list`, `create` and `delete` for RoleBindings, and
   `bind` on the named ladder ClusterRoles. Keep `cluster-admin` outside both
   ladders. Define a separate opt-in ClusterRole for `get`, `list`, `create` and
   `delete` on ClusterRoleBindings and `bind` on named cluster ladder roles.
   Use ValidatingAdmissionPolicy to restrict service account creates and deletes
   to managed bindings with an approved role and subject. Apply the mandatory
   cluster policy and its `Deny` binding before granting cluster permissions.
   The policies validate `oldObject` for deletes. The connection check reads
   named objects and uses self-reviews to report missing or excessive RBAC
   permissions. If a SelfSubjectRulesReview is incomplete or reports an
   evaluation error, the connector checks each required permission with
   SelfSubjectAccessReview.
   With cluster access enabled, the check requires a valid dry-run create to
   succeed and a dry-run create with a foreign name to be denied by the cluster
   policy. The live verification target tests both policies and creates and
   revokes one namespaced `view` binding for a fictional user on a dedicated
   test cluster.
   [SelfSubjectRulesReview](https://kubernetes.io/docs/reference/kubernetes-api/definitions/self-subject-rules-review-v1-authorization/)
   [Validating Admission Policy](https://kubernetes.io/docs/reference/access-authn-authz/validating-admission-policy/)
5. **Thin HTTP client.** Use Bun's `fetch` with TLS verification and an optional
   public cluster CA. The worker receives the service account bearer token via
   `tokenEnv`. Use manual redirects and exclude response bodies and credentials
   from connector errors. Read a token's expiry claim for rotation alerts.
   Use bounded requests, validated response shapes and Kubernetes pagination
   for RoleBinding and ClusterRoleBinding lists. The small API surface fits the existing
   HTTP and Zod stack. A Kubernetes SDK would add an additional HTTP stack and
   transitive dependencies.

## Consequences

Set the reconciliation ceiling to `observe` for the first rollout. A namespace
recreated under the same name matches the same catalog item. Grant expiry
depends on the worker deleting its binding. Already open streams such as
`exec`, `port-forward` and `watch` can outlive revocation. A user with `edit`
can read Secrets or start workloads with namespace service accounts. A user
with `admin` can delegate access within the namespace. Credentials and
independent bindings obtained before revocation can retain access.

Without admission policies, a compromised worker can delete existing
RoleBindings in managed namespaces and, with cluster permissions, foreign
and system ClusterRoleBindings. The cluster administrator owns these policies
and their bindings. Revoke or migrate active grants before reducing a ladder
or disabling a scope. External roles outside the ladder, external group
membership and bindings at another scope can independently grant permissions.
Verify the setup on a test cluster before enabling it in an installation.
CI uses an in-memory API stub.

Snapshot refresh reads bindings during object discovery to collect accounts
and group binding metadata. It reads them again for each enabled scope's
direct membership. When all scoped namespaces exist, the refresh makes three
reads per namespace, two more for cluster membership if enabled and one per
unique role across the enabled ladders before accounting for pagination.
