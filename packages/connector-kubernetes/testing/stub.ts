import { z } from "zod";
import {
  type ResourceAttributes,
  type ResourceRule,
  type RoleBinding,
  rbacGroup,
} from "../src/http";

const token = "stub-kubernetes-token";
const levels = ["view", "edit", "admin"];
const roleBindingPath =
  /^\/apis\/rbac\.authorization\.k8s\.io\/v1\/namespaces\/([^/]+)\/rolebindings(?:\/([^/]+))?$/;
const clusterBindingPath =
  /^\/apis\/rbac\.authorization\.k8s\.io\/v1\/clusterrolebindings(?:\/([^/]+))?$/;
const rolesPath = /^\/apis\/rbac\.authorization\.k8s\.io\/v1\/clusterroles\/([^/]+)$/;
const namespacesPath = /^\/api\/v1\/namespaces\/([^/]+)$/;
const createBinding = z.object({
  kind: z.enum(["RoleBinding", "ClusterRoleBinding"]),
  metadata: z.object({
    name: z.string().min(1),
    namespace: z.string().optional(),
    labels: z.record(z.string(), z.string()).optional(),
  }),
  roleRef: z.object({ name: z.string(), apiGroup: z.string(), kind: z.string() }),
  subjects: z.array(z.object({ kind: z.string(), name: z.string() }).loose()).optional(),
});
const deleteBinding = z.object({
  preconditions: z.object({ uid: z.string(), resourceVersion: z.string() }),
});
const review = z.object({
  spec: z.object({
    resourceAttributes: z.object({
      verb: z.string(),
      resource: z.string(),
      group: z.string().optional(),
      namespace: z.string().optional(),
      name: z.string().optional(),
    }),
  }),
});
const defaultRules: readonly ResourceRule[] = [
  {
    apiGroups: [rbacGroup],
    resources: ["rolebindings"],
    verbs: ["get", "list", "create", "delete"],
    resourceNames: [],
  },
  { apiGroups: [rbacGroup], resources: ["clusterroles"], verbs: ["bind"], resourceNames: levels },
];
const defaultBindings: readonly RoleBinding[] = [
  {
    metadata: { name: "example-view", namespace: "team-a", labels: {} },
    roleRef: { apiGroup: rbacGroup, kind: "ClusterRole", name: "view" },
    subjects: [
      { kind: "User", name: "oidc:example-user" },
      { kind: "Group", name: "oidc:example-team" },
    ],
  },
];

interface StubOptions {
  readonly bindings?: readonly RoleBinding[];
  readonly clusterAccess?: boolean;
  readonly missingFence?: "namespace" | "cluster";
  readonly clusterRoles?: readonly string[];
  readonly pageSize?: number;
  readonly failOnPage?: number;
  readonly rules?: readonly ResourceRule[];
  readonly rulesIncomplete?: boolean;
  readonly rulesEvaluationError?: string;
  readonly allowed?: (attributes: ResourceAttributes) => boolean;
}

function status(code: number, reason: string, message?: string): Response {
  return Response.json(
    { apiVersion: "v1", kind: "Status", status: "Failure", reason, code, message },
    { status: code },
  );
}

export function createKubernetesStub(options: StubOptions = {}) {
  const namespaces = new Set(["team-a", "team-b", "ingress", "kube-system"]);
  const clusterRoles = new Set(options.clusterRoles ?? levels);
  const bindings = new Map(
    (options.bindings ?? defaultBindings).map((binding) => [
      `${binding.metadata.namespace}/${binding.metadata.name}`,
      binding,
    ]),
  );
  const requests: string[] = [];
  let resourceVersion = 1;

  function list(namespace: string | undefined, url: URL): Response {
    const selector = url.searchParams.get("labelSelector")?.split(",") ?? [];
    const items = (
      namespace === undefined || namespaces.has(namespace) ? [...bindings.values()] : []
    ).filter(
      (binding) =>
        binding.metadata.namespace === namespace &&
        selector.every((match) => {
          const [key, value] = match.split("=");
          return key !== undefined && value !== undefined && binding.metadata.labels[key] === value;
        }),
    );
    const limit = Number(url.searchParams.get("limit")) || items.length || 1;
    const pageSize = Math.min(limit, options.pageSize ?? limit);
    const continuation = url.searchParams.get("continue");
    const [version, start] = continuation?.split(":") ?? [];
    const offset = Number(start ?? 0);
    if (
      continuation !== null &&
      (Number(version) !== resourceVersion || !Number.isSafeInteger(offset) || offset <= 0)
    ) {
      return status(410, "Expired");
    }
    const page = offset / pageSize + 1;
    if (page === options.failOnPage) return status(410, "Expired");
    const next = offset + pageSize;
    return Response.json({
      apiVersion: `${rbacGroup}/v1`,
      kind: namespace === undefined ? "ClusterRoleBindingList" : "RoleBindingList",
      metadata: {
        resourceVersion: String(resourceVersion),
        continue: next < items.length ? `${resourceVersion}:${next}` : "",
      },
      items: items.slice(offset, next),
    });
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { pathname, search } = url;
    const { method } = request;
    requests.push(`${method} ${pathname}${search}`);
    if (request.headers.get("authorization") !== `Bearer ${token}`) {
      return status(401, "Unauthorized");
    }
    if (method === "GET" && pathname === "/version") {
      return Response.json({ major: "1", minor: "35", gitVersion: "v1.35.0" });
    }
    const [, namespaceName] = namespacesPath.exec(pathname) ?? [];
    if (method === "GET" && namespaceName) {
      return namespaces.has(namespaceName)
        ? Response.json({ metadata: { name: namespaceName } })
        : status(404, "NotFound");
    }
    const [, role] = rolesPath.exec(pathname) ?? [];
    if (method === "GET" && role) {
      return clusterRoles.has(role)
        ? Response.json({ metadata: { name: role } })
        : status(404, "NotFound");
    }
    if (method === "POST" && pathname === "/apis/authorization.k8s.io/v1/selfsubjectrulesreviews") {
      return Response.json({
        status: {
          resourceRules: options.rules ?? defaultRules,
          incomplete: options.rulesIncomplete ?? false,
          evaluationError: options.rulesEvaluationError,
        },
      });
    }
    if (
      method === "POST" &&
      pathname === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews"
    ) {
      const input = review.safeParse(await request.json().catch(() => undefined));
      if (!input.success) return status(400, "BadRequest");
      const { name, namespace, resource, verb } = input.data.spec.resourceAttributes;
      const clusterAllowed =
        options.clusterAccess === true &&
        namespace === undefined &&
        ((resource === "clusterrolebindings" &&
          ["get", "list", "create", "delete"].includes(verb)) ||
          (resource === "clusterroles" && verb === "bind" && name === "view"));
      return Response.json({
        status: {
          allowed: options.allowed?.(input.data.spec.resourceAttributes) ?? clusterAllowed,
        },
      });
    }
    const namespaced = roleBindingPath.exec(pathname);
    const cluster = clusterBindingPath.exec(pathname);
    if (!namespaced && !cluster) return status(404, "NotFound");
    if (cluster && !options.clusterAccess) return status(403, "Forbidden");
    const namespace = namespaced?.[1];
    const name = namespaced?.[2] ?? cluster?.[1];
    if (method === "GET" && !name) return list(namespace, url);
    if (namespace !== undefined && !namespaces.has(namespace)) return status(404, "NotFound");
    const key = `${namespace}/${name}`;
    if (method === "GET" && name) {
      const binding = bindings.get(key);
      return binding ? Response.json(binding) : status(404, "NotFound");
    }
    if (method === "POST" && !name) {
      const input = createBinding.safeParse(await request.json().catch(() => undefined));
      if (!input.success) return status(400, "BadRequest");
      const kind = cluster ? "ClusterRoleBinding" : "RoleBinding";
      if (input.data.kind !== kind || input.data.metadata.namespace !== namespace) {
        return status(400, "BadRequest");
      }
      const dryRun = url.searchParams.get("dryRun") === "All";
      if (
        options.missingFence !== (cluster ? "cluster" : "namespace") &&
        !input.data.metadata.name.startsWith("dopusk-")
      ) {
        const policy = cluster
          ? "dopusk-connector-clusterrolebindings"
          : "dopusk-connector-rolebindings";
        return status(
          422,
          "Invalid",
          `ValidatingAdmissionPolicy '${policy}' with binding '${policy}' denied request: Invalid name`,
        );
      }
      const bindingKey = `${namespace}/${input.data.metadata.name}`;
      if (bindings.has(bindingKey)) return status(409, "AlreadyExists");
      if (!dryRun) resourceVersion += 1;
      const binding = {
        metadata: {
          name: input.data.metadata.name,
          namespace,
          labels: input.data.metadata.labels ?? {},
          uid: `binding-${resourceVersion}`,
          resourceVersion: String(resourceVersion),
        },
        roleRef: input.data.roleRef,
        subjects: input.data.subjects ?? [],
      };
      if (!dryRun) bindings.set(bindingKey, binding);
      return Response.json(binding, { status: 201 });
    }
    if (method === "DELETE" && name) {
      const binding = bindings.get(key);
      if (!binding) return status(404, "NotFound");
      const input = deleteBinding.safeParse(await request.json().catch(() => undefined));
      if (!input.success) return status(400, "BadRequest");
      const { uid, resourceVersion: version } = input.data.preconditions;
      if (binding.metadata.uid !== uid || binding.metadata.resourceVersion !== version) {
        return status(409, "Conflict");
      }
      bindings.delete(key);
      resourceVersion += 1;
      return Response.json({ status: "Success" });
    }
    return status(404, "NotFound");
  }

  return {
    connection: {
      server: "http://kubernetes-stub:8094",
      subject: { prefix: "oidc:" },
      scope: { namespaces: ["team-a"] },
      denyNamespaces: ["ingress"],
    },
    secrets: { tokenEnv: token },
    requests,
    handle,
    fetch: (url: URL, init: RequestInit) => handle(new Request(url, init)),
  };
}
