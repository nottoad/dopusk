import { expect, mock, test } from "bun:test";
import { runConnectorContract } from "@dopusk/connector-kit/testing";
import { createKubernetesConnector } from "../src";
import { KubernetesHttp } from "../src/http";
import { type KubernetesExternalRef, kubernetesConnectionSchema } from "../src/schema";
import { createKubernetesStub } from "../testing";

test("normalizes trailing slashes while retaining the Kubernetes API prefix", async () => {
  const stub = createKubernetesStub();
  const connection = kubernetesConnectionSchema.parse({
    ...stub.connection,
    server: "https://gateway.example.com/proxy//cluster///",
  });
  const fetch = mock((_url: URL) => Promise.resolve(Response.json({ gitVersion: "v1.35.0" })));
  const http = new KubernetesHttp(connection, "fixture", { fetch });
  expect(await http.version()).toBe("v1.35.0");
  expect(fetch.mock.calls.map(([url]) => url.pathname)).toEqual(["/proxy//cluster/version"]);
});

test("handles long slash runs in server URL without backtracking", async () => {
  const stub = createKubernetesStub();
  const pathPrefix = `/${"/".repeat(80_000)}a`;
  const fetch = mock((_url: URL) => Promise.resolve(Response.json({ gitVersion: "v1.35.0" })));
  const started = performance.now();
  const connection = kubernetesConnectionSchema.parse({
    ...stub.connection,
    server: `https://gateway.example.com${pathPrefix}`,
  });
  const http = new KubernetesHttp(connection, "fixture", { fetch });
  const version = await http.version();
  const elapsed = performance.now() - started;
  expect(version).toBe("v1.35.0");
  expect(fetch.mock.calls.map(([url]) => url.pathname)).toEqual([`${pathPrefix}/version`]);
  expect(elapsed).toBeLessThan(200);
}, 60_000);

runConnectorContract<KubernetesExternalRef>(({ failOnPage } = {}) => {
  const stub = createKubernetesStub({
    bindings: ["view", "edit"].map((level) => ({
      metadata: { name: `existing-${level}`, namespace: "team-a", labels: {} },
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: level },
      subjects: [{ kind: "User", name: `oidc:example-${level}` }],
    })),
    pageSize: 1,
    failOnPage,
  });
  return {
    connector: createKubernetesConnector(
      { ...stub, connection: { ...stub.connection, scope: { namespaces: ["team-a", "missing"] } } },
      { fetch: stub.fetch },
    ),
    account: { externalId: "oidc:example-user" },
    ref: { object: "ns:team-a", level: "view" },
    missingAccount: { externalId: "nobody" },
    missingRef: { object: "ns:missing", level: "view" },
  };
});
