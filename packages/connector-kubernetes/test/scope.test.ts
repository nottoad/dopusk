import { expect, it } from "bun:test";
import { createKubernetesConnector } from "../src";
import { createKubernetesStub } from "../testing";

it("rejects member reads outside the Kubernetes namespace scope before HTTP", async () => {
  const stub = createKubernetesStub();
  const connector = createKubernetesConnector(stub, { fetch: stub.fetch });
  const deniedObjects = [
    "ns:team-b",
    "ns:ingress",
    "ns:kube-system",
    "ns:kube-custom",
    "ns:../team-a",
    "cluster",
  ];
  const deniedReads = await Promise.allSettled(
    deniedObjects.map((object) => connector.listMembers(object)),
  );
  expect(stub.requests).toEqual([]);
  for (const result of deniedReads) {
    expect(result).toMatchObject({
      status: "rejected",
      reason: { kind: "permanent", reason: "system_denied" },
    });
  }

  for (const namespace of ["ingress", "kube-system", "kube-custom"]) {
    expect(() =>
      createKubernetesConnector(
        {
          ...stub,
          connection: { ...stub.connection, scope: { namespaces: ["team-a", namespace] } },
        },
        { fetch: stub.fetch },
      ),
    ).toThrow("Invalid Kubernetes connection");
  }
  expect(stub.requests).toEqual([]);

  const objects = await connector.listObjects();
  expect(
    objects.filter(({ kind }) => kind === "group").map(({ externalId }) => externalId),
  ).toEqual(["ns:team-a"]);
  expect(await connector.listMembers("ns:team-a")).toHaveLength(1);
  expect(new Set(stub.requests.filter((request) => request.includes("/namespaces")))).toEqual(
    new Set([
      "GET /api/v1/namespaces/team-a",
      "GET /apis/rbac.authorization.k8s.io/v1/namespaces/team-a/rolebindings?limit=500",
    ]),
  );
});
