# dopusk Helm chart

Installs dopusk, a self-hosted service for the lifecycle of access rights: two Deployments from one image (`api`, `worker`), a migration Job that runs before every install and upgrade, a Service, optional Ingress or Gateway API `HTTPRoute`, NetworkPolicies, a PodDisruptionBudget and optional monitoring objects.

The chart does not install a database. dopusk needs an external PostgreSQL 18 with two roles; the step-by-step guide, including Keycloak, GitLab and the secrets, is [`docs/INSTALL.md`](../../docs/INSTALL.md). The [values example](values.example.yaml) is next to the chart. Examples for Argo CD and External Secrets are in [`deploy/examples`](../examples/).

Requires Kubernetes 1.23 or newer and a CNI that enforces NetworkPolicy.

```sh
helm upgrade --install dopusk oci://ghcr.io/nottoad/charts/dopusk --version <chart version> \
  --namespace dopusk --create-namespace -f values.yaml
```

The three Secrets (`secrets.*.existingSecret`) must exist before the install, or `secrets.create: true` makes the chart create them for a trial. Copy [`values.example.yaml`](values.example.yaml) and override only what differs from the defaults below; the chart validates the values against `values.schema.json` and rejects an unknown key. The Kubernetes-shaped lists `extraEnv`, `extraEnvFrom`, `extraVolumes` and `extraVolumeMounts` are checked field by field too, so a misspelled field inside them, or a volume source the chart does not support, fails `helm lint` and `helm template`; `tolerations`, `affinity` and the ingress peers reach Kubernetes as written.

This table lists every key of [`values.yaml`](values.yaml). Durations are written as `30s`, `10m`, `12h`, `14d`. Keys marked "per process" exist under each of `api`, `worker` and `migrate`.

## Values

### Image and names

| Key | Default | Description |
|---|---|---|
| `image.repository` | `ghcr.io/nottoad/dopusk` | Image, directly or through a pull-through cache |
| `image.tag` | `""` | Image tag; empty means the `appVersion` of the chart |
| `image.pullPolicy` | `IfNotPresent` | `Always`, `IfNotPresent` or `Never` |
| `imagePullSecrets` | `[]` | Secrets for a private registry: a list of `name` |
| `nameOverride` | `""` | Replaces the name of the chart in the names of resources |
| `fullnameOverride` | `""` | Replaces the full name of the resources |
| `serviceAccount.create` | `true` | Create the ServiceAccounts for `api` and `migrate`. The latter is a hook created and deleted together with the migration. The chart always creates a separate ServiceAccount for `worker` |
| `serviceAccount.name` | `""` | Name of the ServiceAccount of `api`. With `create` an empty name uses the chart's full name, and `migrate` uses that full name with the suffix `-migrate`. Without `create` both processes use this name, or `default` when it is empty. The worker ServiceAccount uses the chart's full name with the suffix `-worker`, which is reserved for it |
| `serviceAccount.annotations` | `{}` | Annotations of the ServiceAccounts for `api` and `migrate` |
| `worker.serviceAccount.annotations` | `{}` | Annotations of the dedicated worker ServiceAccount, for example `eks.amazonaws.com/role-arn` |
| `worker.serviceAccount.projectedToken.enabled` | `false` | Project a ServiceAccount token into the worker container |
| `worker.serviceAccount.projectedToken.audience` | `""` | Cloud identity provider audience, required when token projection is enabled |
| `worker.serviceAccount.projectedToken.path` | `/var/run/secrets/dopusk-workload-identity/token` | Absolute token file path. The parent directory is mounted read-only and must be dedicated to the token |

The published OCI chart at the desired version is recommended. To install from a release checkout, run from the repository root, replacing `<V>` with the checkout tag without its `v` prefix (for example, `2026.12.9` for `v2026.12.9`):

```sh
helm upgrade --install dopusk ./deploy/chart --namespace dopusk --create-namespace \
  -f values.yaml --set image.tag=<V>
```

Without `--set image.tag=<V>`, the source chart uses `appVersion` from `Chart.yaml`, which is not updated at release and may select an older image. When deploying changes from `main`, set `image.tag` to an image built from that revision and set `image.repository` if you use a different repository.

### Behavior

Default language, sign-in registration mode, allowed email domains and the extension window are admin settings stored in the database (**Settings**), not Helm values; see [Sign-in and administrator access](../../docs/INSTALL.md#8-first-sign-in).

| Key | Default | Description |
|---|---|---|
| `app.baseUrl` | `https://dopusk.example.com` | Public URL of the panel: the base of links in notifications and of the OIDC redirect URI |
| `bootstrapAdmin` | `""` | Email of the first administrator; empty or an email address |
| `reconcileCeiling` | `""` | Emergency switch: lowers every system to at most this mode. `observe` or `off`; empty keeps the ceilings of the systems |
| `telemetry.enabled` | `true` | Allows anonymous usage reports once an administrator chooses **Send anonymous usage reports** in the setup wizard or **Settings** (nothing is sent while unanswered). Set `false` to disable reporting throughout the installation without asking. [Usage statistics](../../docs/TELEMETRY.md) |
| `db.urlEnv` | `DOPUSK_DATABASE_URL` | Name of the variable that holds the connection string |
| `db.maxConnections` | `10` | Connections each process opens to PostgreSQL |
| `auth.providers[].type` | `oidc` | Sign-in protocol of the provider: `oidc` or `github` (GitHub OAuth) |
| `auth.providers[].issuer` | `https://idp.example.com/realms/main` | `oidc`: issuer of the realm used for sign-in |
| `auth.providers[].baseUrl` | unset | `github`: API address of a GitHub Enterprise Server; github.com when unset |
| `auth.providers[].id` | `keycloak` | Stable sign-in provider ID used in the callback URL and stored account identity |
| `auth.providers[].name` | `Keycloak` | Display name of the sign-in provider, shown on the sign-in page |
| `auth.providers[].hostedDomain` | unset | `oidc`: required domain in the verified ID token's `hd` claim when configured |
| `auth.providers[].require` | unset | `oidc`: optional verified ID-token claim condition (`claim` and `anyOf`) evaluated on every sign-in. `github`: optional `org` and `teams` membership requirement checked through the GitHub API on every sign-in; a team given as a bare slug needs `org` |
| `auth.providers[].scopes` | `[openid, profile, email]` | Scopes requested at sign-in; a `github` provider defaults to `[read:org, user:email]` |
| `auth.providers[].clientId` | `dopusk-web` | OAuth client of the sign-in provider |
| `auth.providers[].clientSecretEnv` | `DOPUSK_OIDC_CLIENT_SECRET` | Name of the variable that holds the secret of the sign-in client |
| `auth.sessionSecretEnv` | `DOPUSK_AUTH_SECRET` | Name of the variable that holds the session secret |
| `auth.identitySystem` | `keycloak` | Primary identity system used for onboarding |
| `auth.providers[].system` | unset | Optional system whose external accounts match this provider's subject |
| `auth.providers[].emailTrust` | `claim` | Email trust policy for matching and linking: `claim`, `always`, or `never`; a `github` provider accepts only `never` |
| `auth.sessionLifetime` | `12h` | Lifetime of a session |
| `systems` | `[]` | Connected systems: `code`, `name`, `type` (`keycloak`, `gitlab`, `google-workspace`, `github`, `postgres`, `tailscale`, `headscale`, `sentry`, `ssh-ca`, `vpn`, `kubernetes`), `connection` (address and non-secret settings), `secrets` (names of the variables that hold the secrets), `secretExpiresAt`, `mark`, `reconcileCeiling` (`off`, `observe`, `enforce`), `offboardingUnmanagedAccess` (`remove` or `keep`), `reconcileRestoreDeletedAccounts` (`true` by default); see [installation guide](../../docs/INSTALL.md), [Sentry system](#sentry-system) and [VPN and Kubernetes systems](#vpn-and-kubernetes-systems) |
| `panelSystems.enabled` | `false` | Lets administrators connect systems from the panel ([ADR-0016](../../docs/adr/0016-panel-systems.md)). Off renders nothing; on, the chart writes the `panelSystems` block into the configuration that `api`, `worker` and `migrate` read |
| `panelSystems.secretsDir` | `""` | Absolute path of the credential directory inside the `worker` container. Required when enabled. The chart mounts nothing: add a Secret to `worker.extraVolumes` and one `subPath` mount per credential file to `worker.extraVolumeMounts`, and none to `api`. A whole Secret on `secretsDir` does not work: Kubernetes exposes its files as symbolic links, which `worker` refuses. [Connecting systems from the panel](../../docs/INSTALL.md#connecting-systems-from-the-panel) |
| `panelSystems.allowedHosts` | `[]` | Host names or `*.` suffixes with at least two labels that panel credentials may be sent to. At least one is required when enabled |
| `mcp.allowedOrigins` | `[]` | Exact origins (scheme, host and optional port, no path) that may send an `Origin` header to the MCP endpoint `POST /mcp` of `api`. Agents send none, so empty is right for them; the panel origin is not implied. Empty renders nothing. [MCP endpoint](../../docs/MCP.md#connect-an-agent) |
| `http.trustedProxies` | `[]` | Your reverse proxies in front of `api`, as IPv4 or IPv6 addresses or CIDR ranges, including the one that connects to `api`. With a non-empty list `api` reads proxy headers from listed addresses and ignores those of an unlisted connection address. Empty renders nothing and keeps the default. [Client address behind a proxy](../../docs/INSTALL.md#client-address-behind-a-proxy) |
| `lifecycle.expiryEvery` | `5m` | How often grants past their expiry are revoked |
| `snapshot.interval` | `15m` | How often the snapshot of the external systems refreshes |
| `outbox.retryLimit` | `10` | Maximum number of attempts |
| `outbox.retryDelay` | `30s` | Delay before the first retry |
| `outbox.retryDelayMax` | `10m` | Upper limit of the growing retry delay |
| `observability.otlpEndpoint` | `""` | OTLP endpoint for traces; empty turns the export off |
| `observability.metricsPort` | `9464` | Port of `/metrics` on `api` and `worker` |

For GitLab, `connection.scope` narrows what dopusk manages: `groups` and `projects` name individual targets, `groupTrees` names a group with all its subgroups, and `treeProjects: true` adds the projects of those groups.

### VPN and Kubernetes systems

`type: vpn` connects a gateway that runs `dopusk-vpn-agent`; `type: kubernetes` connects one cluster through its API server. The chart validates `connection` of both against the schema of the connector and passes their secret variables to `worker` only, from `secrets.worker.existingSecret` or the Secret named for them in `secrets.worker.connectorKeys`.

| Type | `connection` | `secrets` |
|---|---|---|
| `vpn` | `agentUrl` (HTTPS origin of the agent, without a path, query or credentials), `agentServerCertificates` (PEM certificate or bundle of the agent), `agentClientCertificate` (one PEM certificate of `worker`) and `endpoints`: at least one, keyed by endpoint ID, each with `protocol` `openvpn`, `wireguard` or `amneziawg` and the profile fields of the gateway | `agentClientKeyEnv` (required); with an OpenVPN endpoint also `openvpnCaKeyEnv` and `openvpnTlsCryptKeyEnv`, both required by `worker` at start, and the optional `openvpnCaKeyPassphraseEnv` |
| `kubernetes` | `server` (HTTPS API URL, or an HTTP loopback or stub URL), `subject` (`prefix`, required, and `claim`), `scope` (`namespaces`, required, and `cluster`), `levels`, `clusterLevels`, `denyNamespaces`, `protectedSubjects` and `caCert` | `tokenEnv` (required) |

Allow `worker` to reach the agent (`connection.agentUrl`) and the API server (`connection.server`) in `networkPolicy.worker.egress`. The [Kubernetes setup](../../docs/INSTALL.md#connecting-a-kubernetes-cluster) and the [VPN gateway overview](../../docs/ADMIN.md#connecting-a-vpn-gateway) describe the rest.

### Sentry system

`type: sentry` connects one Sentry organization through its REST API. The chart validates `connection` against the schema of the connector and passes the token to `worker` only, from `secrets.worker.existingSecret` or the Secret named for it in `secrets.worker.connectorKeys`.

| `connection` | `secrets` |
|---|---|
| `baseUrl` (HTTPS root of the instance, or an HTTP loopback address), `organizationSlug` (both required), `createAccounts`, `sendInvite`, `caCert` (PEM bundle of a private CA), `protectedAccounts` and `import` (`excludeGroups`, `excludeAccounts`, `serviceAccounts`, `legacyAccounts`, `externalAccounts`) | `tokenEnv` (required) |

Allow `worker` to reach the host of `connection.baseUrl` in `networkPolicy.worker.egress`. The [Sentry setup](../../docs/INSTALL.md#connecting-sentry) describes the token permissions and the rest.

### Notification channels

By default there are no channels: nothing is sent and no webhook secret is needed.

| Key | Default | Description |
|---|---|---|
| `notify.channels` | `[]` | List of `name`, `adapter` (`pachka`, `webhook`, `log`, `none`) and `webhookUrlEnv`, the name of the variable that holds the webhook URL; `webhookUrlEnv` is required for `pachka` and `webhook`. The variable is passed to `worker` only |
| `notify.routes` | `{}` | Event name to channel name; `"*"` is the default route. An overlay can remove a route with `null`. Every remaining route must name a configured channel |
| `notify.email.enabled` | `false` | Participant emails. While `false` nothing SMTP-related is rendered |
| `notify.email.from` | `""` | Sender, with an optional display name (`dopusk <noreply@example.com>`); required when enabled |
| `notify.email.smtp.host` | `""` | SMTP relay host; required when enabled |
| `notify.email.smtp.port` | `587` | SMTP relay port |
| `notify.email.smtp.security` | `starttls` | `starttls`, `tls` or `none` |
| `notify.email.smtp.user` | `""` | Relay account. Set either `user` or `userEnv` and enable `secrets.worker.smtp` for the password. Leave both empty for a relay without authentication |
| `notify.email.smtp.userEnv` | `""` | Worker environment variable for the relay account. The chart sets it from the SMTP Secret when email is enabled |

### Secrets

The chart reads three Secrets, one per process. By default it only references existing ones.

| Key | Default | Description |
|---|---|---|
| `secrets.create` | `false` | Create the three Secrets from `stringData`, for a trial only. The Secret of `migrate` is a hook removed after the migration |
| `secrets.api.existingSecret` | `dopusk-api-secrets` | Secret of `api` (the name of the created Secret with `secrets.create`) |
| `secrets.api.databaseUrlKey` | `DOPUSK_DATABASE_URL` | Key with the connection string of the application role |
| `secrets.api.sessionSecretKey` | `DOPUSK_AUTH_SECRET` | Key with the session secret |
| API Secret keys | provider `clientSecretEnv` | Each provider secret uses its environment variable name as the Secret key |
| `secrets.api.stringData` | `{}` | Key to value of the Secret of `api`; accepted only with `secrets.create: true` |
| `secrets.worker.existingSecret` | `dopusk-worker-secrets` | Secret of `worker` |
| `secrets.worker.databaseUrlKey` | `DOPUSK_DATABASE_URL` | Key with the connection string of the application role |
| `secrets.worker.connectorKeys` | `{}` | Per variable (`existingSecret`, `key`) when a connector secret or a channel webhook lives in another Secret or under another key |
| `secrets.worker.smtp.enabled` | `false` | Pass the SMTP password to `worker` only; takes effect while `notify.email.enabled` is `true` |
| `secrets.worker.smtp.existingSecret` | `""` | Secret that holds the SMTP credentials; empty reads `secrets.worker.existingSecret` |
| `secrets.worker.smtp.key` | `DOPUSK_SMTP_PASSWORD` | Key of the password in that Secret |
| `secrets.worker.smtp.envName` | `DOPUSK_SMTP_PASSWORD` | Variable of the `worker` container, written to the config as `passwordEnv` |
| `secrets.worker.smtp.userKey` | `""` | Key of the relay account in that Secret. Empty uses the value of `notify.email.smtp.userEnv` as the key |
| `secrets.worker.stringData` | `{}` | Key to value of the Secret of `worker`; accepted only with `secrets.create: true` |
| `secrets.migrate.existingSecret` | `dopusk-migrate-secrets` | Secret of `migrate` |
| `secrets.migrate.databaseUrlKey` | `DOPUSK_DATABASE_URL` | Key with the connection string of the schema owner |
| `secrets.migrate.stringData` | `{}` | Key to value of the Secret of `migrate`; accepted only with `secrets.create: true` |

### Workloads

| Key | Default | Description |
|---|---|---|
| `api.replicas` | `2` | Replicas of `api` |
| `api.port` | `3000` | HTTP port of `api` |
| `worker.replicas` | `1` | Replicas of `worker`; `0` stops every background job |
| `worker.port` | `3001` | HTTP port of `worker` for its probes |
| `worker.probePath` | `/healthz` | Path of the probes of `worker` |
| `migrate.backoffLimit` | `3` | Retries of the `migrate` Job before it fails. Each attempt has its own Pod |
| `migrate.ttlSecondsAfterFinished` | `86400` | Seconds after which the finished `migrate` Job is deleted |
| `<process>.resources` | requests 100m CPU and 128Mi, limits 500m CPU and 512Mi | Requests and limits of the container (per process) |
| `<process>.livenessProbe`, `<process>.readinessProbe` | delay 10s and 5s, period 15s and 10s, timeout 5s, failure threshold 3 | Probes (`api` and `worker` only) |
| `<process>.extraEnv` | `[]` | Extra environment variables of the process in the Kubernetes `EnvVar` shape (per process). `valueFrom` takes `secretKeyRef`, `configMapKeyRef` (both need `name` and `key`), `fieldRef` or `resourceFieldRef`; an unknown field is refused. `DOPUSK_ENV`, `DOPUSK_CONFIG` and `DOPUSK_CLOCK_FILE` are refused |
| `<process>.extraEnvFrom` | `[]` | Extra `envFrom` sources; every key of the named Secret or ConfigMap reaches that process only (per process) |
| `<process>.extraVolumes` | `[]` | Extra volumes of the pod in the Kubernetes `Volume` shape (per process). Supported sources: `configMap`, `secret`, `emptyDir`, `persistentVolumeClaim`, `projected` (with `configMap`, `secret` and `serviceAccountToken` sources) and `csi`; every field of them is checked and an unknown field is refused. Any other source (`hostPath`, `nfs`, `downwardAPI`, `ephemeral`, `azureFile` and the rest) is refused by the schema. To use one, add it to the `volume` definition in `values.schema.json` with all its fields and `additionalProperties: false`, then set it here; or open an issue |
| `<process>.extraVolumeMounts` | `[]` | Extra mounts of the container in the Kubernetes `VolumeMount` shape (per process); an unknown field is refused |
| `<process>.podAnnotations`, `<process>.nodeSelector`, `<process>.tolerations`, `<process>.affinity` | empty | Annotations and scheduling of the pods (per process) |

### Publishing the panel

| Key | Default | Description |
|---|---|---|
| `service.type` | `ClusterIP` | Type of the Service of `api`: `ClusterIP`, `NodePort` or `LoadBalancer` |
| `service.port` | `80` | Port of the Service |
| `service.annotations` | `{}` | Annotations of the Service |
| `ingress.enabled` | `false` | Ingress for the panel |
| `ingress.className` | `""` | Class of the Ingress |
| `ingress.annotations` | `{}` | Annotations of the Ingress |
| `ingress.hosts` | `[]` | `host` and `paths` of `path` and `pathType` (`Prefix`, `Exact`, `ImplementationSpecific`) |
| `ingress.tls` | `[]` | `secretName` and `hosts` |
| `httpRoute.enabled` | `false` | Gateway API `HTTPRoute` for the panel. The chart does not create the Gateway; TLS stays on it |
| `httpRoute.annotations` | `{}` | Annotations of the `HTTPRoute` |
| `httpRoute.parentRefs` | `[]` | Gateways the route attaches to: `name` (required), `namespace`, `sectionName`, `group`, `kind`, `port`; at least one is required when the route is enabled |
| `httpRoute.hostnames` | `[]` | Hostnames of the route; empty matches every hostname of the listener |
| `httpRoute.pathPrefix` | `/` | Path prefix sent to `api` |

Ingress and `HTTPRoute` are independent; enable the one the cluster has.

### Availability and network

| Key | Default | Description |
|---|---|---|
| `podDisruptionBudget.enabled` | `true` | PodDisruptionBudget of `api` |
| `podDisruptionBudget.minAvailable` | `1` | Minimum available pods of `api` |
| `podDisruptionBudget.maxUnavailable` | `null` | Alternative to `minAvailable`: set `minAvailable` to `null`; both together are rejected |
| `networkPolicy.enabled` | `true` | NetworkPolicies of `api`, `worker` and `migrate` |
| `networkPolicy.dns.enabled` | `true` | Egress to DNS |
| `networkPolicy.dns.namespaceSelector` | `kubernetes.io/metadata.name: kube-system` | Namespace of the DNS pods |
| `networkPolicy.dns.podSelector` | `k8s-app: kube-dns` | The DNS pods |
| `networkPolicy.api.ingress.from` | `[]` | Sources allowed to reach the `api` HTTP port. Empty allows no sources through this policy. With a Gateway, select its data-plane pods |
| `networkPolicy.metrics.from` | `[]` | Sources allowed to scrape `api` and `worker`. Empty allows no sources through this policy |
| `networkPolicy.api.database` | TCP 5432, no peer | Peer of `api` in the database; required, see below |
| `networkPolicy.api.idp` | TCP 443, no peer | Peer of `api` in the IdP, for sign-in only; required, see below |
| `networkPolicy.api.additionalIdps` | `[]` | Additional egress targets for sign-in providers |
| `networkPolicy.worker.database` | TCP 5432, no peer | Peer of `worker` in the database; required, see below |
| `networkPolicy.worker.egress` | TCP 443 | Peers of `worker` outside (Keycloak, GitLab, the messenger, the VPN agent, the Kubernetes API server); add an entry for the SMTP relay of `notify.email` (commented example in `values.yaml`) |
| `networkPolicy.migrate.database` | TCP 5432, no peer | Peer of `migrate` in the database; required, see below |

With `networkPolicy.enabled: true` the four database and IdP targets each need a peer: a `podSelector` (with an optional `namespaceSelector`), a `namespaceSelector` or an `ipBlock`. Without one the chart refuses to render and names the key, because a rule with a port and no peer would allow any address on that port. Example: `networkPolicy.api.idp.ipBlock.cidr: 198.51.100.10/32`, or `podSelector.matchLabels` of the PostgreSQL pods for the database. A deliberately open rule is written out: `ipBlock.cidr: 0.0.0.0/0`. Set `networkPolicy.enabled: false` to render without policies.

The migration policy is a pre-install and pre-upgrade hook, ordered before the Job. Helm 4 removes the policy when the hook phase ends, including when the migration fails. The failed Job and its Pods remain available for diagnosis. See [Deploy](../../docs/INSTALL.md#7-deploy) for the log command and retention.

An egress target takes `ports`, `namespaceSelector`, `podSelector` and `ipBlock`. Selectors are Kubernetes `LabelSelector` objects. A peer with only `ports` allows every address on these ports; add `namespaceSelector` with `podSelector`, or `ipBlock`, to narrow it.

### Metrics

| Key | Default | Description |
|---|---|---|
| `metrics.annotations.enabled` | `true` | Prometheus scrape annotations on the pods of `api` and `worker` |
| `metrics.serviceMonitor.enabled` | `false` | ServiceMonitor for the Prometheus Operator |
| `metrics.serviceMonitor.interval` | `30s` | Scrape interval |
| `metrics.serviceMonitor.scrapeTimeout` | `10s` | Scrape timeout |
| `metrics.serviceMonitor.labels` | `{}` | Labels of the ServiceMonitor |
| `metrics.serviceMonitor.namespace` | `""` | Namespace of the ServiceMonitor; empty means the namespace of the release. When set, the ServiceMonitor selects the Services of the release namespace |
| `metrics.prometheusRule.enabled` | `false` | PrometheusRule with the alert rules |
| `metrics.prometheusRule.labels` | `{}` | Labels of the PrometheusRule |
| `metrics.prometheusRule.namespace` | `""` | Namespace of the PrometheusRule; empty means the namespace of the release |
| `metrics.dashboard.enabled` | `false` | ConfigMap with the Grafana dashboard |
| `metrics.dashboard.labels` | `grafana_dashboard: "1"` | Labels of the dashboard ConfigMap (Grafana sidecar discovery) |
| `metrics.dashboard.annotations` | `{}` | Annotations of the dashboard ConfigMap |
| `metrics.dashboard.namespace` | `""` | Namespace of the dashboard ConfigMap; empty means the namespace of the release |
