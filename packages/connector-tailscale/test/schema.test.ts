import { expect, test } from "bun:test";
import {
  createHeadscaleConnectorSchema,
  createTailscaleConnectorSchema,
  HEADSCALE_CONNECTOR_SCHEMA,
  TAILSCALE_CONNECTOR_SCHEMA,
} from "../src/schema";

test("configured schema reuses one group scope for validation and linked-member imports", () => {
  for (const schema of [
    createTailscaleConnectorSchema({ oauthClientId: "example-client", scope: { groups: ["app"] } }),
    createHeadscaleConnectorSchema({
      baseUrl: "https://headscale.example.com",
      scope: { groups: ["app"] },
    }),
  ]) {
    expect(schema.externalRef.meta()?.linkedMemberImportScope).toEqual(["group:app"]);
    expect(schema.externalRef.safeParse({ object: "group:app" }).success).toBe(true);
    expect(schema.externalRef.safeParse({ object: "group:other" }).success).toBe(false);
    expect(schema.externalRef.safeParse({ object: "tag:app" }).success).toBe(false);
    expect(schema.externalRef.safeParse({ object: "group:app", level: "owner" }).success).toBe(
      false,
    );
    expect(schema.levels?.("group:app")).toEqual(["member"]);
  }
});

test("provider schemas keep credential values out of the connection and reject unsafe URLs", () => {
  const tailscale = TAILSCALE_CONNECTOR_SCHEMA.connectionSchema;
  const headscale = HEADSCALE_CONNECTOR_SCHEMA.connectionSchema;
  expect(
    tailscale?.safeParse({ oauthClientId: "example-client", oauthClientSecret: "example" }).success,
  ).toBe(false);
  expect(
    tailscale?.safeParse({ oauthClientId: "example-client", tailnet: "../settings" }).success,
  ).toBe(false);
  expect(
    headscale?.safeParse({ baseUrl: "https://headscale.example.com", apiKey: "example" }).success,
  ).toBe(false);
  expect(
    headscale?.safeParse({ baseUrl: "https://headscale.example.com?key=example" }).success,
  ).toBe(false);
  expect(headscale?.safeParse({ baseUrl: "http://headscale.example.com" }).success).toBe(false);
  expect(headscale?.safeParse({ baseUrl: "http://localhost:8080" }).success).toBe(true);
});

test("empty scope has no writable or importable groups", () => {
  const schema = createTailscaleConnectorSchema({ oauthClientId: "example-client" });
  expect(schema.supportsGroupImport).toBe(false);
  expect(schema.inScope?.(undefined, "group:app")).toBe(false);
  expect(schema.externalRef.meta()?.linkedMemberImportScope).toEqual([]);
});
