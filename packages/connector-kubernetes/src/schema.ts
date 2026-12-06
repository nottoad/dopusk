import type { ConnectorSchema } from "@dopusk/connector-kit";
import { z } from "zod";

export const KUBERNETES_CONNECTOR_TYPE = "kubernetes";
const defaultLevels = ["view", "edit", "admin"] as const;
const dnsLabel = z
  .string()
  .max(63)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
const roleLadder = z
  .array(dnsLabel.refine((name) => name !== "cluster-admin", "Cluster admin is reserved"))
  .min(1)
  .max(6)
  .refine((levels) => new Set(levels).size === levels.length, "Levels must be unique");
const server = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = new URL(value);
  const stubHosts = ["localhost", "127.0.0.1", "[::1]", "kubernetes-stub"];
  return (
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (url.protocol === "https:" || stubHosts.includes(url.hostname))
  );
}, "Expected an HTTPS Kubernetes API URL or a local stub URL");
const caCert = z
  .string()
  .trim()
  .regex(
    /^(?:-----BEGIN CERTIFICATE-----\r?\n(?:[A-Za-z0-9+/]+={0,2}\r?\n)+-----END CERTIFICATE-----\s*)+$/,
    "Expected PEM certificate blocks",
  );

function namespaceDenied(namespace: string, denyNamespaces: readonly string[]): boolean {
  return namespace.startsWith("kube-") || denyNamespaces.includes(namespace);
}

export const kubernetesConnectionSchema = z
  .strictObject({
    server,
    caCert: caCert.optional(),
    subject: z.strictObject({
      claim: z.enum(["sub", "email"]).default("sub"),
      prefix: z
        .string()
        .refine(
          (prefix) => prefix.trim().length > 0 && !prefix.startsWith("system:"),
          "Expected a non-empty prefix outside system:",
        ),
    }),
    levels: roleLadder.default(() => [...defaultLevels]),
    clusterLevels: roleLadder.default(() => ["view"]),
    scope: z.strictObject({
      namespaces: z.array(dnsLabel).min(1),
      cluster: z.boolean().optional(),
    }),
    denyNamespaces: z.array(dnsLabel).default(() => []),
    protectedSubjects: z.array(z.string().min(1)).default(() => []),
  })
  .superRefine(({ scope, denyNamespaces }, ctx) => {
    for (const [index, namespace] of scope.namespaces.entries()) {
      if (namespaceDenied(namespace, denyNamespaces)) {
        ctx.addIssue({
          code: "custom",
          path: ["scope", "namespaces", index],
          message: "Namespace is denied",
        });
      }
    }
  });

export type KubernetesConnection = z.output<typeof kubernetesConnectionSchema>;

export function scopedNamespace(
  object: string,
  connection: KubernetesConnection,
): string | undefined {
  if (!object.startsWith("ns:")) return undefined;
  const namespace = object.slice(3);
  if (
    !dnsLabel.safeParse(namespace).success ||
    namespaceDenied(namespace, connection.denyNamespaces) ||
    !connection.scope.namespaces.includes(namespace)
  ) {
    return undefined;
  }
  return namespace;
}

const refSchema = z.strictObject({
  object: z.string(),
  level: z.string(),
  maxLevel: z.string().optional(),
});

export type KubernetesExternalRef = z.output<typeof refSchema>;

export function kubernetesObjectLevels(
  object: string,
  connection: KubernetesConnection,
): readonly string[] | null {
  if (object === "cluster")
    return connection.scope.cluster === true ? connection.clusterLevels : null;
  return scopedNamespace(object, connection) ? connection.levels : null;
}

function schemaFor(connection?: KubernetesConnection): ConnectorSchema<KubernetesExternalRef> {
  const levels = (object: string) =>
    connection ? kubernetesObjectLevels(object, connection) : null;

  return {
    type: KUBERNETES_CONNECTOR_TYPE,
    capabilities: ["ensureAccount"],
    externalRef: refSchema
      .superRefine(({ object, level, maxLevel }, ctx) => {
        const ladder = levels(object);
        if (!ladder) {
          ctx.addIssue({
            code: "custom",
            path: ["object"],
            message: "Kubernetes object is outside scope",
          });
          return;
        }
        const minimum = ladder.indexOf(level);
        if (minimum === -1) {
          ctx.addIssue({
            code: "custom",
            path: ["level"],
            message: "Invalid Kubernetes access level",
          });
        }
        if (maxLevel !== undefined && ladder.indexOf(maxLevel) < Math.max(0, minimum)) {
          ctx.addIssue({
            code: "custom",
            path: ["maxLevel"],
            message: "Invalid Kubernetes maximum level",
          });
        }
      })
      .meta({
        linkedMemberImportScope: [
          ...(connection?.scope.namespaces.map((namespace) => `ns:${namespace}`) ?? []),
          ...(connection?.scope.cluster === true ? ["cluster"] : []),
        ],
      }),
    levels,
    importLoginAllowed: (_connection, login) =>
      connection !== undefined &&
      login !== null &&
      !login.startsWith("system:") &&
      login.startsWith(connection.subject.prefix) &&
      login.length > connection.subject.prefix.length &&
      !connection.protectedSubjects.includes(login),
    accountDirectory: "derived",
    membershipProtectedAccounts: connection?.protectedSubjects,
    supportsGroupImport: true,
    groupImportRequiresAccessLevel: true,
    materializeImportedGrants: true,
    supportsCredentialExpiryLookup: true,
    credentialName: "Kubernetes service account token",
    connectionSchema: kubernetesConnectionSchema,
    secretKeys: ["tokenEnv"],
  };
}

export const KUBERNETES_CONNECTOR_SCHEMA = schemaFor();

export function createKubernetesConnectorSchema(connection: Readonly<Record<string, unknown>>) {
  const parsed = kubernetesConnectionSchema.safeParse(connection);
  return parsed.success ? schemaFor(parsed.data) : KUBERNETES_CONNECTOR_SCHEMA;
}
