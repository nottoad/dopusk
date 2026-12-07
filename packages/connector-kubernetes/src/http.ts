import {
  ConnectorError,
  type ConnectorErrorReason,
  ConnectorSecretRejectedError,
} from "@dopusk/connector-kit";
import { z } from "zod";
import type { KubernetesConnection } from "./schema";

export const rbacGroup = "rbac.authorization.k8s.io";
const rbacPath = `apis/${rbacGroup}/v1`;
const authorizationGroup = "authorization.k8s.io/v1";
const namedObject = z.object({ metadata: z.object({ name: z.string() }) });
const roleBindingSchema = z.object({
  metadata: z.object({
    name: z.string().min(1),
    namespace: z.string().optional(),
    labels: z.record(z.string(), z.string()).default(() => ({})),
    uid: z.string().min(1).optional(),
    resourceVersion: z.string().min(1).optional(),
    deletionTimestamp: z.string().nullish(),
  }),
  roleRef: z.object({ apiGroup: z.string(), kind: z.string(), name: z.string() }),
  subjects: z
    .array(z.object({ apiGroup: z.string().optional(), kind: z.string(), name: z.string().min(1) }))
    .default(() => []),
});
const deleteStatusSchema = z.object({ status: z.literal("Success") });
const rejectionSchema = z.object({
  kind: z.literal("Status"),
  status: z.literal("Failure"),
  message: z.string(),
});
const roleBindingListSchema = z.object({
  metadata: z.object({ continue: z.string().optional() }),
  items: z.array(roleBindingSchema),
});
const rulesReviewSchema = z.object({
  status: z.object({
    incomplete: z.boolean(),
    evaluationError: z.string().optional(),
    resourceRules: z
      .array(
        z.object({
          verbs: z.array(z.string()),
          apiGroups: z.array(z.string()).default(() => []),
          resources: z.array(z.string()).default(() => []),
          resourceNames: z.array(z.string()).default(() => []),
        }),
      )
      .nullish(),
  }),
});
const accessReviewSchema = z.object({
  status: z.object({ allowed: z.boolean(), evaluationError: z.string().optional() }),
});
const versionSchema = z.object({ gitVersion: z.string().min(1) });

export type RoleBinding = z.output<typeof roleBindingSchema>;
export type ResourceRule = NonNullable<
  z.output<typeof rulesReviewSchema>["status"]["resourceRules"]
>[number];

export interface ResourceAttributes {
  readonly group?: string;
  readonly resource: string;
  readonly verb: string;
  readonly namespace?: string;
  readonly name?: string;
}

export interface KubernetesConnectorOptions {
  readonly fetch?: (url: URL, init: RequestInit & { tls?: { ca: string } }) => Promise<Response>;
  readonly requestTimeoutMs?: number;
  readonly checkNamespaceFence?: boolean;
}

interface RequestOptions {
  readonly method?: "POST" | "DELETE";
  readonly body?: Record<string, unknown>;
  readonly notFound?: ConnectorErrorReason;
  readonly admissionPolicy?: string;
}

class KubernetesResponseError extends ConnectorError {
  readonly status: number;
  readonly policyDenied: boolean;

  constructor(status: number, reason: ConnectorErrorReason, policyDenied = false) {
    super("permanent", reason, `Kubernetes API returned HTTP ${status}`);
    this.status = status;
    this.policyDenied = policyDenied;
  }
}

function invalidResponse(): ConnectorError {
  return new ConnectorError("retryable", "system_unavailable", "Invalid Kubernetes API response");
}

function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value)) {
    const delay = Number(value) * 1000;
    return Number.isSafeInteger(delay) ? delay : undefined;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) ? Math.max(0, time - Date.now()) : undefined;
}

export class KubernetesHttp {
  private readonly base: URL;
  private readonly token: string;
  private readonly ca: string | undefined;
  private readonly fetcher: NonNullable<KubernetesConnectorOptions["fetch"]>;
  private readonly timeoutMs: number;

  constructor(
    connection: KubernetesConnection,
    token: string,
    options: KubernetesConnectorOptions,
  ) {
    const { server } = connection;
    let end = server.length;
    while (server[end - 1] === "/") end -= 1;
    this.base = new URL(`${server.slice(0, end)}/`);
    this.token = token;
    this.ca = connection.caCert;
    this.fetcher = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.requestTimeoutMs ?? 10_000;
  }

  private async request<T>(
    url: URL,
    schema: z.ZodType<T>,
    options: RequestOptions = {},
  ): Promise<T> {
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: options.method ?? (options.body ? "POST" : "GET"),
        headers: {
          accept: "application/json",
          authorization: `Bearer ${this.token}`,
          ...(options.body ? { "content-type": "application/json" } : {}),
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
        ...(this.ca ? { tls: { ca: this.ca } } : {}),
      });
    } catch {
      throw new ConnectorError("retryable", "system_unavailable", "Kubernetes API request failed");
    }

    if (!response.ok) {
      const { status, headers } = response;
      let policyDenied = false;
      if (options.admissionPolicy && (status === 403 || status === 422)) {
        const result = rejectionSchema.safeParse(await response.json().catch(() => undefined));
        policyDenied =
          result.success &&
          result.data.message.includes(
            `ValidatingAdmissionPolicy '${options.admissionPolicy}' with binding '${options.admissionPolicy}' denied request:`,
          );
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
      if (status === 401) {
        throw new ConnectorSecretRejectedError("Kubernetes rejected the service account token");
      }
      const message = `Kubernetes API returned HTTP ${status}`;
      if (status === 410 || status === 429 || status >= 500) {
        throw new ConnectorError("retryable", "system_unavailable", message, {
          retryAfterMs: retryAfterMs(headers.get("retry-after")),
        });
      }
      throw new KubernetesResponseError(
        status,
        (status === 404 && options.notFound) || "system_denied",
        policyDenied,
      );
    }

    if (response.status === 202 && options.method === "DELETE") {
      await response.body?.cancel().catch(() => undefined);
      throw new ConnectorError("retryable", "system_unavailable", "Kubernetes deletion is pending");
    }
    const body: unknown = await response.json().catch(() => {
      throw invalidResponse();
    });
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw invalidResponse();
    return parsed.data;
  }

  async version(): Promise<string> {
    const { gitVersion } = await this.request(new URL("version", this.base), versionSchema);
    return gitVersion;
  }

  private async namedObjectExists(
    path: string,
    name: string,
    notFound: "group_missing" | "role_missing",
  ): Promise<boolean> {
    try {
      const url = new URL(`${path}/${encodeURIComponent(name)}`, this.base);
      const { metadata } = await this.request(url, namedObject, { notFound });
      if (metadata.name !== name) throw invalidResponse();
      return true;
    } catch (error) {
      if (error instanceof ConnectorError && error.reason === notFound) return false;
      throw error;
    }
  }

  namespaceExists(name: string): Promise<boolean> {
    return this.namedObjectExists("api/v1/namespaces", name, "group_missing");
  }

  clusterRoleExists(name: string): Promise<boolean> {
    return this.namedObjectExists(`${rbacPath}/clusterroles`, name, "role_missing");
  }

  private bindingUrl(namespace: string | undefined, name?: string): URL {
    const collection =
      namespace === undefined
        ? `${rbacPath}/clusterrolebindings`
        : `${rbacPath}/namespaces/${encodeURIComponent(namespace)}/rolebindings`;
    return new URL(
      name === undefined ? collection : `${collection}/${encodeURIComponent(name)}`,
      this.base,
    );
  }

  async bindings(
    namespace: string | undefined,
    {
      labelSelector,
      allowMissingNamespace = false,
    }: { labelSelector?: string; allowMissingNamespace?: boolean } = {},
  ): Promise<readonly RoleBinding[]> {
    const url = this.bindingUrl(namespace);
    url.searchParams.set("limit", "500");
    if (labelSelector !== undefined) url.searchParams.set("labelSelector", labelSelector);
    const bindings: RoleBinding[] = [];
    const seenTokens = new Set<string>();
    for (;;) {
      const { items, metadata } = await this.request(url, roleBindingListSchema, {
        notFound: namespace === undefined ? undefined : "group_missing",
      }).catch((error: unknown) => {
        if (
          namespace !== undefined &&
          allowMissingNamespace &&
          !url.searchParams.has("continue") &&
          error instanceof KubernetesResponseError &&
          error.status === 404
        ) {
          return { items: [], metadata: { continue: undefined } };
        }
        throw error;
      });
      if (items.some((binding) => binding.metadata.namespace !== namespace)) {
        throw invalidResponse();
      }
      bindings.push(...items);
      const token = metadata.continue;
      if (!token) return bindings;
      if (seenTokens.has(token)) throw invalidResponse();
      seenTokens.add(token);
      url.searchParams.set("continue", token);
    }
  }

  private bindingBody(binding: RoleBinding) {
    return {
      apiVersion: `${rbacGroup}/v1`,
      kind: binding.metadata.namespace === undefined ? "ClusterRoleBinding" : "RoleBinding",
      ...binding,
    };
  }

  async fenceActive(desired: RoleBinding): Promise<boolean> {
    const { namespace } = desired.metadata;
    const url = this.bindingUrl(namespace);
    url.searchParams.set("dryRun", "All");
    const resource = namespace === undefined ? "clusterrolebindings" : "rolebindings";
    await this.request(url, roleBindingSchema, { body: this.bindingBody(desired) });
    const foreign = {
      ...desired,
      metadata: { ...desired.metadata, name: `foreign-${crypto.randomUUID()}` },
    };
    try {
      await this.request(url, roleBindingSchema, {
        body: this.bindingBody(foreign),
        admissionPolicy: `dopusk-connector-${resource}`,
      });
      return false;
    } catch (error) {
      if (error instanceof KubernetesResponseError && error.policyDenied) return true;
      throw error;
    }
  }

  async createBinding(desired: RoleBinding): Promise<{ binding: RoleBinding; created: boolean }> {
    const { namespace, name } = desired.metadata;
    let created = true;
    const binding = await this.request(this.bindingUrl(namespace), roleBindingSchema, {
      body: this.bindingBody(desired),
      notFound: namespace === undefined ? undefined : "group_missing",
    }).catch((error: unknown) => {
      if (!(error instanceof KubernetesResponseError) || error.status !== 409) throw error;
      created = false;
      return this.request(this.bindingUrl(namespace, name), roleBindingSchema);
    });
    if (binding.metadata.name !== name || binding.metadata.namespace !== namespace) {
      throw invalidResponse();
    }
    return { binding, created };
  }

  async deleteBinding(binding: RoleBinding): Promise<boolean> {
    const { namespace, name, uid, resourceVersion } = binding.metadata;
    if (!uid || !resourceVersion) throw invalidResponse();
    try {
      await this.request(this.bindingUrl(namespace, name), deleteStatusSchema, {
        method: "DELETE",
        body: { apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid, resourceVersion } },
      });
      return true;
    } catch (error) {
      if (error instanceof KubernetesResponseError) {
        if (error.status === 404) return false;
        if (error.status === 409) {
          throw new ConnectorError(
            "retryable",
            "system_unavailable",
            "Kubernetes binding changed during deletion",
          );
        }
      }
      throw error;
    }
  }

  async rules(namespace: string): Promise<readonly ResourceRule[] | undefined> {
    const { status } = await this.request(
      new URL(`apis/${authorizationGroup}/selfsubjectrulesreviews`, this.base),
      rulesReviewSchema,
      {
        body: {
          apiVersion: authorizationGroup,
          kind: "SelfSubjectRulesReview",
          spec: { namespace },
        },
      },
    );
    if (status.incomplete || status.evaluationError) return undefined;
    return status.resourceRules ?? [];
  }

  async allowed(resourceAttributes: ResourceAttributes): Promise<boolean> {
    const { status } = await this.request(
      new URL(`apis/${authorizationGroup}/selfsubjectaccessreviews`, this.base),
      accessReviewSchema,
      {
        body: {
          apiVersion: authorizationGroup,
          kind: "SelfSubjectAccessReview",
          spec: { resourceAttributes },
        },
      },
    );
    if (status.evaluationError) throw invalidResponse();
    return status.allowed;
  }
}
