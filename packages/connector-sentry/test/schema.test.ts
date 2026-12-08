import { expect, it } from "bun:test";
import {
  createSentryConnectorSchema,
  SENTRY_CONNECTOR_SCHEMA,
  sentryConnectionSchema,
  sentryExternalRefSchema,
} from "../src/schema";

const connection = { baseUrl: "https://sentry.example.com", organizationSlug: "example-org" };

it("canonicalizes the organization role of a reference and keeps a team membership flat", () => {
  expect(sentryExternalRefSchema.parse({ object: "orgRole" })).toEqual({
    object: "orgRole",
    level: "member",
  });
  expect(sentryExternalRefSchema.parse({ object: " Team:Backend-Core " })).toEqual({
    object: "team:backend-core",
  });
  expect(
    sentryExternalRefSchema.parse({ object: "orgRole", level: "admin", maxLevel: "owner" }),
  ).toEqual({ object: "orgRole", level: "admin", maxLevel: "owner" });

  for (const ref of [
    {},
    { object: "repo:example" },
    { object: "orgRole", level: "root" },
    { object: "orgRole", level: "owner", maxLevel: "admin" },
    { object: "team:backend-core", level: "member" },
    { object: "team:backend-core", maxLevel: "owner" },
    { object: "orgRole", level: "member", extra: true },
  ]) {
    expect(sentryExternalRefSchema.safeParse(ref).success).toBe(false);
  }
});

it("accepts an HTTPS or loopback base URL without credentials", () => {
  expect(sentryConnectionSchema.parse(connection)).toEqual(connection);
  expect(
    sentryConnectionSchema.safeParse({ ...connection, baseUrl: "http://localhost:9000" }).success,
  ).toBe(true);

  for (const baseUrl of [
    "http://sentry.example.com",
    "http://token@localhost:9000",
    "https://sentry.example.com/?x=1",
    "ftp://sentry.example.com",
  ]) {
    expect(sentryConnectionSchema.safeParse({ ...connection, baseUrl }).success).toBe(false);
  }
  expect(sentryConnectionSchema.safeParse({ ...connection, token: "x" }).success).toBe(false);
  expect(
    sentryConnectionSchema.safeParse({ ...connection, organizationSlug: "Example Org" }).success,
  ).toBe(false);
});

it("describes what the connection allows", () => {
  expect(SENTRY_CONNECTOR_SCHEMA).toMatchObject({
    type: "sentry",
    capabilities: ["disableAccount"],
    accountDirectory: "external",
    secretKeys: ["tokenEnv"],
  });
  expect(SENTRY_CONNECTOR_SCHEMA.levels?.("orgRole")).toEqual([
    "member",
    "admin",
    "manager",
    "owner",
  ]);
  expect(SENTRY_CONNECTOR_SCHEMA.levels?.("team:backend-core")).toBeNull();

  const schema = createSentryConnectorSchema({
    ...connection,
    createAccounts: true,
    import: { excludeGroups: ["team:frontend"] },
  });
  expect(schema.capabilities).toEqual(["ensureAccount", "disableAccount"]);
  expect(schema.supportsGroupImport).toBe(true);
  expect(schema.inScope?.(connection, "team:backend-core")).toBe(true);
  expect(schema.inScope?.(connection, "repo:example")).toBe(false);
  expect(schema.groupImportExcluded?.("team:frontend")).toBe(true);
  expect(createSentryConnectorSchema({ baseUrl: "nope" })).toBe(SENTRY_CONNECTOR_SCHEMA);
});

it("normalizes protected accounts like the addresses of members", () => {
  const decomposed = "  Dáve@Example.com ".normalize("NFD");

  expect(
    sentryConnectionSchema.parse({ ...connection, protectedAccounts: [decomposed] })
      .protectedAccounts,
  ).toEqual(["dáve@example.com"]);
  expect(
    sentryConnectionSchema.safeParse({ ...connection, protectedAccounts: ["   "] }).success,
  ).toBe(false);
});
