import { expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { createKubernetesConnector } from "../src";
import { createKubernetesStub } from "../testing";

const ref = { object: "cluster", level: "view" };
const account = { externalId: "oidc:example-user", login: "oidc:example-user" };
const apiGroup = "rbac.authorization.k8s.io";
const collection = `/apis/${apiGroup}/v1/clusterrolebindings`;
const hash = createHash("sha256").update(account.externalId).digest("hex").slice(0, 16);
const user = { apiGroup, kind: "User", name: account.externalId };

function ownedBinding(level: string, namespace?: string) {
  const name = `dopusk-${level}-${hash}`;
  return {
    metadata: {
      name,
      namespace,
      labels: {
        "app.kubernetes.io/managed-by": "dopusk",
        "dopusk.dev/subject": hash,
        "dopusk.dev/level": level,
      },
      uid: name,
      resourceVersion: "1",
    },
    roleRef: { apiGroup, kind: "ClusterRole", name: level },
    subjects: [user],
  };
}

it("refuses a disabled cluster scope before HTTP and leaves it out of the snapshot", async () => {
  for (const scope of [{ namespaces: ["team-a"] }, { namespaces: ["team-a"], cluster: false }]) {
    const stub = createKubernetesStub();
    const connector = createKubernetesConnector(
      { ...stub, connection: { ...stub.connection, scope } },
      { fetch: stub.fetch },
    );
    const denied = { kind: "permanent", reason: "system_denied" };
    await expect(connector.listMembers(ref.object)).rejects.toMatchObject(denied);
    await expect(connector.grant(account, ref)).rejects.toMatchObject(denied);
    await expect(connector.revoke(account, ref)).rejects.toMatchObject(denied);
    expect(stub.requests).toEqual([]);
    expect(await connector.listObjects()).not.toContainEqual(
      expect.objectContaining({ externalId: "cluster" }),
    );
    await connector.check();
    expect(stub.requests.some((request) => request.includes(collection))).toBe(false);
  }
});

it("uses the cluster ladder and leaves foreign and system bindings in place", async () => {
  const { labels } = ownedBinding("view").metadata;
  const outsideLadder = ownedBinding("admin");
  const stub = createKubernetesStub({
    clusterAccess: true,
    bindings: [
      {
        metadata: { name: "foreign-binding", labels, uid: "foreign-binding", resourceVersion: "1" },
        roleRef: { apiGroup, kind: "ClusterRole", name: "view" },
        subjects: [user],
      },
      outsideLadder,
      {
        metadata: { name: "system:discovery", labels: {} },
        roleRef: { apiGroup, kind: "ClusterRole", name: "view" },
        subjects: [{ apiGroup, kind: "Group", name: "system:authenticated" }],
      },
    ],
    pageSize: 1,
  });
  const connector = createKubernetesConnector(
    {
      ...stub,
      connection: {
        ...stub.connection,
        scope: { namespaces: ["team-a"], cluster: true },
        levels: ["admin"],
        clusterLevels: ["view", "edit"],
      },
    },
    { fetch: stub.fetch },
  );
  expect(connector.describe().levels?.(ref.object)).toEqual(["view", "edit"]);
  expect(connector.describe().levels?.("ns:team-a")).toEqual(["admin"]);
  expect(connector.describe().externalRef.meta()?.linkedMemberImportScope).toContain(ref.object);
  await expect(connector.grant(account, { ...ref, level: "admin" })).rejects.toMatchObject({
    kind: "permanent",
    reason: "system_denied",
  });
  expect(stub.requests).toEqual([]);

  await expect(connector.grant(account, ref)).resolves.toEqual({ result: "changed" });
  expect(stub.requests.filter((request) => /^(POST|DELETE) /.test(request))).toEqual([
    `POST ${collection}`,
    `DELETE ${collection}/${outsideLadder.metadata.name}`,
  ]);
  stub.requests.length = 0;
  await expect(connector.grant(account, ref, { level: "edit" })).resolves.toEqual({
    result: "changed",
  });
  expect(stub.requests.filter((request) => /^(POST|DELETE) /.test(request))).toEqual([
    `POST ${collection}`,
    expect.stringMatching(/^DELETE .*\/clusterrolebindings\/dopusk-view-/),
  ]);
  expect(await connector.listMembers(ref.object)).toEqual([
    { account, attrs: { level: "edit", unmanaged: true } },
  ]);
  expect(await connector.listObjects()).toContainEqual({
    kind: "group",
    externalId: "cluster",
    name: "cluster",
    attrs: {
      groupBindings: [{ group: "system:authenticated", level: "view" }],
      unmanagedBindingCount: 2,
    },
  });

  stub.requests.length = 0;
  await expect(connector.revoke(account, ref)).rejects.toMatchObject({
    kind: "permanent",
    reason: "unmanaged_access",
    message: expect.stringContaining("foreign-binding"),
  });
  expect(stub.requests.filter((request) => request.startsWith("DELETE "))).toEqual([
    expect.stringMatching(/^DELETE .*\/clusterrolebindings\/dopusk-edit-/),
  ]);
  expect(await connector.listMembers(ref.object)).toEqual([
    { account, attrs: { level: "view", unmanaged: true } },
  ]);
});

const scopes = [
  {
    object: "ns:team-a",
    namespace: "team-a",
    path: `/apis/${apiGroup}/v1/namespaces/team-a/rolebindings`,
  },
  { object: "cluster", namespace: undefined, path: collection },
];

function retiredBindingFixture(namespace: string | undefined) {
  const binding = ownedBinding("admin", namespace);
  const stub = createKubernetesStub({ clusterAccess: true, bindings: [binding] });
  const context = {
    ...stub,
    connection: {
      ...stub.connection,
      scope: { namespaces: ["team-a"], cluster: true },
      levels: ["view", "edit"],
      clusterLevels: ["view", "edit"],
    },
  };
  return { stub, context, binding };
}

for (const { object, namespace, path } of scopes) {
  const target = { object, level: "view", maxLevel: "edit" };

  it(`revokes a retired level in ${object}`, async () => {
    const { stub, context, binding } = retiredBindingFixture(namespace);
    const connector = createKubernetesConnector(context, { fetch: stub.fetch });

    await expect(connector.revoke(account, target)).resolves.toEqual({ result: "changed" });
    expect(stub.requests.filter((request) => request.startsWith("DELETE "))).toEqual([
      `DELETE ${path}/${binding.metadata.name}`,
    ]);
    await expect(connector.revoke(account, target)).resolves.toEqual({ result: "already" });
  });

  it(`reports a denied deletion of a retired level in ${object}`, async () => {
    const { stub, context, binding } = retiredBindingFixture(namespace);
    const retiredPath = `${path}/${binding.metadata.name}`;
    const connector = createKubernetesConnector(context, {
      fetch: (url, init) =>
        init.method === "DELETE" && url.pathname === retiredPath
          ? Promise.resolve(new Response(null, { status: 422 }))
          : stub.fetch(url, init),
    });
    const denied = { kind: "permanent", reason: "system_denied" };

    await expect(connector.revoke(account, target)).rejects.toMatchObject(denied);
    await expect(connector.grant(account, target)).rejects.toMatchObject(denied);
    expect(await connector.listMembers(object)).toEqual([
      { account, attrs: { level: "admin", unmanaged: false } },
    ]);
  });

  it(`retries revoke if a retired binding is still present in ${object}`, async () => {
    const { stub, context, binding } = retiredBindingFixture(namespace);
    const retiredPath = `${path}/${binding.metadata.name}`;
    const connector = createKubernetesConnector(context, {
      fetch: (url, init) =>
        init.method === "DELETE" && url.pathname === retiredPath
          ? Promise.resolve(new Response(null, { status: 404 }))
          : stub.fetch(url, init),
    });

    await expect(connector.revoke(account, target)).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
    });
  });
}

it("checks for excessive and missing cluster binding permissions", async () => {
  const disabled = createKubernetesStub({
    allowed: ({ resource, verb }) =>
      resource === "clusterrolebindings" && (verb === "create" || verb === "delete"),
  });
  const disabledCheck = await createKubernetesConnector(disabled, {
    fetch: disabled.fetch,
  }).check();
  expect(disabledCheck.warnings).toContain("permissions_excessive");

  const clusterBindingProbes: string[] = [];
  const enabled = createKubernetesStub({
    clusterAccess: true,
    allowed: ({ namespace, resource, verb, name }) => {
      if (namespace !== undefined) return false;
      if (resource === "clusterroles") return verb === "bind" && name === "view";
      if (resource !== "clusterrolebindings") return false;
      clusterBindingProbes.push(verb);
      return ["list", "create", "patch"].includes(verb);
    },
  });
  const enabledCheck = await createKubernetesConnector(
    {
      ...enabled,
      connection: {
        ...enabled.connection,
        scope: { namespaces: ["team-a"], cluster: true },
        clusterLevels: ["view", "edit"],
      },
    },
    { fetch: enabled.fetch },
  ).check();
  expect(enabledCheck).toMatchObject({
    error: { code: "system_denied" },
    missingPermissions: ["groups_view_members", "groups_manage_memberships", "roles_bind"],
    warnings: ["permissions_excessive"],
  });
  expect(clusterBindingProbes.sort()).toEqual([
    "create",
    "delete",
    "deletecollection",
    "get",
    "list",
    "patch",
    "update",
  ]);
});

it("requires the cluster admission policy and defaults to the view ladder", async () => {
  for (const fence of [true, false]) {
    const stub = createKubernetesStub({
      clusterAccess: true,
      missingFence: fence ? undefined : "cluster",
    });
    const connector = createKubernetesConnector(
      {
        ...stub,
        connection: { ...stub.connection, scope: { namespaces: ["team-a"], cluster: true } },
      },
      { fetch: stub.fetch },
    );
    expect(connector.describe().levels?.(ref.object)).toEqual(["view"]);
    const check = await connector.check();
    expect(check.error?.code).toBe(fence ? undefined : "system_denied");
    expect(
      stub.requests.filter((request) => request === `POST ${collection}?dryRun=All`),
    ).toHaveLength(2);
  }
});
