import { expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { createKubernetesConnector } from "../src";
import { createKubernetesStub } from "../testing";

const ref = { object: "ns:team-a", level: "view", maxLevel: "edit" };
const account = { externalId: "oidc:example-user" };
const rbacGroup = "rbac.authorization.k8s.io";

it("keeps the previous level if the replacement name belongs to another binding", async () => {
  const hash = createHash("sha256").update(account.externalId).digest("hex").slice(0, 16);
  const collision = {
    metadata: { name: `dopusk-edit-${hash}`, namespace: "team-a", labels: {} },
    roleRef: { apiGroup: rbacGroup, kind: "ClusterRole", name: "edit" },
    subjects: [{ apiGroup: rbacGroup, kind: "User", name: "oidc:other-user" }],
  };
  const stub = createKubernetesStub({ bindings: [collision] });
  const connector = createKubernetesConnector(stub, { fetch: stub.fetch });

  await expect(connector.grant(account, ref)).resolves.toEqual({ result: "changed" });
  await expect(connector.grant(account, ref, { level: "edit" })).rejects.toMatchObject({
    kind: "permanent",
    reason: "system_denied",
  });
  expect(stub.requests).toContain(
    `GET /apis/${rbacGroup}/v1/namespaces/team-a/rolebindings/${collision.metadata.name}`,
  );
  expect(stub.requests.some((request) => request.startsWith("DELETE "))).toBe(false);
  expect(await connector.listMembers(ref.object)).toEqual(
    expect.arrayContaining([
      {
        account: { ...account, login: account.externalId },
        attrs: { level: "view", unmanaged: false },
      },
    ]),
  );
});

it("accepts a binding created concurrently only after reading it back", async () => {
  const stub = createKubernetesStub({ bindings: [] });
  const connector = createKubernetesConnector(stub, {
    fetch: async (url, init) => {
      if (init.method === "POST") await stub.fetch(url, init);
      return stub.fetch(url, init);
    },
  });

  await expect(connector.grant(account, ref)).resolves.toEqual({ result: "already" });
  expect(stub.requests.at(-1)).toMatch(/^GET .*\/rolebindings\/dopusk-view-/);
  expect(await connector.listMembers(ref.object)).toHaveLength(1);
});

it("rejects unsafe membership mutations before HTTP", async () => {
  const stub = createKubernetesStub();
  const connector = createKubernetesConnector(
    { ...stub, connection: { ...stub.connection, protectedSubjects: ["oidc:protected"] } },
    { fetch: stub.fetch },
  );

  for (const object of ["ns:team-b", "ns:ingress", "ns:kube-system", "ns:../team-a"]) {
    await expect(connector.grant(account, { ...ref, object })).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });
    await expect(connector.revoke(account, { ...ref, object })).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });
  }
  const outsideLadder = { ...ref, level: "outside-ladder" };
  await expect(connector.grant(account, outsideLadder)).rejects.toMatchObject({
    kind: "permanent",
    reason: "system_denied",
  });
  await expect(connector.revoke(account, outsideLadder)).rejects.toMatchObject({
    kind: "permanent",
    reason: "system_denied",
  });
  await expect(connector.grant(account, ref, { level: "outside-ladder" })).rejects.toMatchObject({
    kind: "permanent",
    reason: "system_denied",
  });
  for (const externalId of ["system:example", "oidc:protected"]) {
    const reason = { kind: "permanent", reason: "protected_account" };
    await expect(connector.grant({ externalId }, ref)).rejects.toMatchObject(reason);
    await expect(connector.revoke({ externalId }, ref)).rejects.toMatchObject(reason);
  }
  for (const externalId of ["nobody", "oidc:"]) {
    await expect(connector.grant({ externalId }, ref)).rejects.toMatchObject({
      kind: "permanent",
      reason: "account_missing",
    });
    await expect(connector.revoke({ externalId }, ref)).resolves.toEqual({ result: "already" });
  }
  expect(stub.requests).toEqual([]);
});

it("derives case-sensitive sub and email accounts without HTTP", async () => {
  const stub = createKubernetesStub();
  const person = {
    login: "example",
    fullName: "Example User",
    email: "Example@example.com",
    externUid: "UserID",
  };
  for (const [claim, value, reason] of [
    ["sub", person.externUid, "account_missing"],
    ["email", person.email, "email_missing"],
  ] as const) {
    const connector = createKubernetesConnector(
      { ...stub, connection: { ...stub.connection, subject: { claim, prefix: "oidc:" } } },
      { fetch: stub.fetch },
    );
    const externalId = `oidc:${value}`;
    const result = await connector.ensureAccount?.(person);
    expect(result).toEqual({ result: "already", account: { externalId, login: externalId } });
    await expect(
      connector.ensureAccount?.({ login: person.login, fullName: person.fullName }),
    ).rejects.toMatchObject({ kind: "permanent", reason });
  }
  expect(stub.requests).toEqual([]);
});

it("creates the replacement level before deleting the previous binding", async () => {
  const stub = createKubernetesStub({ bindings: [] });
  const connector = createKubernetesConnector(stub, { fetch: stub.fetch });

  await expect(connector.grant(account, ref)).resolves.toEqual({ result: "changed" });
  stub.requests.length = 0;
  await expect(connector.grant(account, ref, { level: "edit" })).resolves.toEqual({
    result: "changed",
  });
  expect(stub.requests.filter((request) => /^(POST|DELETE) /.test(request))).toEqual([
    expect.stringMatching(/^POST .*\/rolebindings$/),
    expect.stringMatching(/^DELETE .*\/rolebindings\/dopusk-view-/),
  ]);
  expect(await connector.listMembers(ref.object)).toEqual([
    {
      account: { ...account, login: account.externalId },
      attrs: { level: "edit", unmanaged: false },
    },
  ]);
  await expect(connector.grant(account, ref, { level: "edit" })).resolves.toEqual({
    result: "already",
  });
});

it("removes only the managed binding and reports remaining direct ladder access", async () => {
  const stub = createKubernetesStub({ pageSize: 1 });
  const connector = createKubernetesConnector(stub, { fetch: stub.fetch });
  await expect(connector.grant(account, ref, { level: "edit" })).resolves.toEqual({
    result: "changed",
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await expect(connector.revoke(account, ref)).rejects.toMatchObject({
      kind: "permanent",
      reason: "unmanaged_access",
      message: expect.stringContaining("example-view"),
    });
  }
  expect(await connector.listMembers(ref.object)).toEqual([
    {
      account: { ...account, login: account.externalId },
      attrs: { level: "view", unmanaged: true },
    },
  ]);
  expect(stub.requests.filter((request) => request.startsWith("DELETE "))).toEqual([
    expect.stringMatching(/^DELETE .*\/rolebindings\/dopusk-edit-/),
  ]);
});
