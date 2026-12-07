import {
  type ConnectionCheck,
  type ConnectionCheckPermission,
  type ConnectionCheckWarning,
  ConnectorError,
  ConnectorSecretRejectedError,
} from "@dopusk/connector-kit";
import { z } from "zod";
import { userBinding } from "./binding";
import { type KubernetesHttp, type ResourceAttributes, type ResourceRule, rbacGroup } from "./http";
import type { KubernetesConnection } from "./schema";

const jwtClaims = z.object({ exp: z.number().positive() });

function credentialExpiry(token: string): Date | undefined {
  const segments = token.split(".");
  const payload = segments[1];
  if (segments.length !== 3 || !payload) return undefined;
  try {
    const claims = jwtClaims.safeParse(
      JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))),
    );
    if (claims.success) {
      const expiration = new Date(claims.data.exp * 1_000);
      if (Number.isFinite(expiration.getTime())) return expiration;
    }
  } catch {
    return undefined;
  }
}

function matches(entries: readonly string[], value: string): boolean {
  return entries.includes(value) || entries.includes("*");
}

function hasRule(
  rules: readonly ResourceRule[],
  verb: string,
  resource: string,
  name?: string,
): boolean {
  return rules.some(
    (rule) =>
      matches(rule.verbs, verb) &&
      matches(rule.apiGroups, rbacGroup) &&
      matches(rule.resources, resource) &&
      (rule.resourceNames.length === 0 ||
        (name !== undefined && rule.resourceNames.includes(name))),
  );
}

function deniedProbes(connection: KubernetesConnection): readonly ResourceAttributes[] {
  const { cluster, namespaces } = connection.scope;
  const clusterDenied =
    cluster === true ? ["update", "patch", "deletecollection"] : ["create", "delete"];
  return [
    { group: rbacGroup, verb: "create", resource: "rolebindings", namespace: "kube-system" },
    { group: rbacGroup, verb: "delete", resource: "rolebindings", namespace: "kube-system" },
    { group: rbacGroup, verb: "bind", resource: "clusterroles", name: "cluster-admin" },
    { group: rbacGroup, verb: "escalate", resource: "clusterroles" },
    { group: "", verb: "impersonate", resource: "users" },
    ...clusterDenied.map((verb) => ({ group: rbacGroup, verb, resource: "clusterrolebindings" })),
    ...(cluster === true
      ? connection.levels
          .filter((name) => !connection.clusterLevels.includes(name))
          .map((name) => ({ group: rbacGroup, verb: "bind", resource: "clusterroles", name }))
      : []),
    ...[...new Set(namespaces)].flatMap((namespace) => [
      {
        group: rbacGroup,
        verb: "bind",
        resource: "clusterroles",
        name: "cluster-admin",
        namespace,
      },
      ...["update", "patch", "deletecollection"].map((verb) => ({
        group: rbacGroup,
        verb,
        resource: "rolebindings",
        namespace,
      })),
    ]),
  ];
}

async function probeNamedRead(
  probe: () => Promise<boolean>,
): Promise<"found" | "missing" | "denied"> {
  try {
    return (await probe()) ? "found" : "missing";
  } catch (error) {
    if (
      error instanceof ConnectorError &&
      !(error instanceof ConnectorSecretRejectedError) &&
      error.reason === "system_denied"
    ) {
      return "denied";
    }
    throw error;
  }
}

export async function checkKubernetes(
  http: KubernetesHttp,
  connection: KubernetesConnection,
  token: string,
  checkNamespaceFence: boolean,
): Promise<ConnectionCheck> {
  const warnings = new Set<ConnectionCheckWarning>();
  const missingPermissions = new Set<ConnectionCheckPermission>();
  const namespaces = [...new Set(connection.scope.namespaces)];
  const required: readonly (ResourceAttributes & { permission: ConnectionCheckPermission })[] = [
    { verb: "get", resource: "rolebindings", permission: "groups_view_members" },
    { verb: "list", resource: "rolebindings", permission: "groups_view_members" },
    { verb: "create", resource: "rolebindings", permission: "groups_manage_memberships" },
    { verb: "delete", resource: "rolebindings", permission: "groups_manage_memberships" },
    ...connection.levels.map((name) => ({
      verb: "bind",
      resource: "clusterroles",
      name,
      permission: "roles_bind" as const,
    })),
  ];
  const clusterEnabled = connection.scope.cluster === true;
  const roleNames = clusterEnabled
    ? new Set([...connection.levels, ...connection.clusterLevels])
    : connection.levels;
  const credentialExpiresAt = credentialExpiry(token);
  let version: string | undefined;
  let fenceMissing = false;
  try {
    version = await http.version();
    const parsed = /^v(\d+)\.(\d+)\./.exec(version);
    if (!parsed) {
      warnings.add("unexpected_response");
    } else if (Number(parsed[1]) < 1 || (Number(parsed[1]) === 1 && Number(parsed[2]) < 30)) {
      warnings.add("version_unsupported");
    }

    for (const namespace of namespaces) {
      const outcome = await probeNamedRead(() => http.namespaceExists(namespace));
      if (outcome === "denied") missingPermissions.add("groups_view");
      if (outcome === "missing") warnings.add("unexpected_response");
      const rules = await http.rules(namespace);
      for (const { permission, ...attributes } of required) {
        const allowed = rules
          ? hasRule(rules, attributes.verb, attributes.resource, attributes.name)
          : await http.allowed({ ...attributes, group: rbacGroup, namespace });
        if (!allowed) missingPermissions.add(permission);
      }
    }

    if (clusterEnabled) {
      for (const { permission, ...attributes } of [
        ...required
          .filter(({ resource }) => resource === "rolebindings")
          .map((probe) => ({
            ...probe,
            resource: "clusterrolebindings",
          })),
        ...connection.clusterLevels.map((name) => ({
          verb: "bind",
          resource: "clusterroles",
          name,
          permission: "roles_bind" as const,
        })),
      ]) {
        if (!(await http.allowed({ ...attributes, group: rbacGroup }))) {
          missingPermissions.add(permission);
        }
      }
    }

    for (const level of roleNames) {
      const outcome = await probeNamedRead(() => http.clusterRoleExists(level));
      if (outcome === "denied") missingPermissions.add("roles_view");
      if (outcome === "missing") warnings.add("level_roles_missing");
    }

    for (const probe of deniedProbes(connection)) {
      if (await http.allowed(probe)) warnings.add("permissions_excessive");
    }
    const subject = `${connection.subject.prefix}verify-${crypto.randomUUID()}`;
    const scopes = [
      ...(clusterEnabled ? [{ namespace: undefined, levels: connection.clusterLevels }] : []),
      ...(checkNamespaceFence
        ? namespaces.map((namespace) => ({ namespace, levels: connection.levels }))
        : []),
    ];
    for (const { namespace, levels } of scopes) {
      const level = levels[0];
      if (level && !(await http.fenceActive(userBinding(namespace, level, subject)))) {
        fenceMissing = true;
        warnings.add("permissions_excessive");
      }
    }
  } catch (error) {
    if (!(error instanceof ConnectorError)) throw error;
    const credentialsRejected = error instanceof ConnectorSecretRejectedError;
    const unavailable = error.reason === "system_unavailable";
    if (credentialsRejected) missingPermissions.add("authentication");
    warnings.add(
      credentialsRejected
        ? "credentials_rejected"
        : unavailable
          ? "no_response"
          : "response_forbidden",
    );
    return {
      reachable: version !== undefined || !unavailable,
      version,
      warnings: [...warnings],
      missingPermissions: [...missingPermissions],
      error: { code: unavailable ? "system_unavailable" : "system_denied" },
      ...(credentialsRejected ? { credentialsRejected: true } : {}),
      credentialExpiresAt,
    };
  }

  const details = {
    reachable: true as const,
    version,
    warnings: [...warnings],
    credentialExpiresAt,
  };
  return missingPermissions.size > 0 || fenceMissing
    ? { ...details, missingPermissions: [...missingPermissions], error: { code: "system_denied" } }
    : { ...details, missingPermissions: [] };
}
