import { expect, test } from "bun:test";
import { createConnector } from "@dopusk/connector-kit";
import { createDefaultConnectorRegistry } from "../src/connectors";

test("the default worker registry constructs a Tailscale connector with scoped group import", () => {
  const registry = createDefaultConnectorRegistry();
  expect(Object.hasOwn(registry, "tailscale")).toBe(true);
  const connector = createConnector(registry, "tailscale", {
    connection: { oauthClientId: "example-client", scope: { groups: ["staff"] } },
    secrets: { oauthClientSecretEnv: "example" },
  });
  expect(connector.describe().externalRef.meta()?.linkedMemberImportScope).toEqual(["group:staff"]);
  expect(typeof connector.disableAccount).toBe("function");
});
