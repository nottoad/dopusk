import { expect, it } from "bun:test";
import { createGitHubConnectorSchema } from "../src/schema";

it("offers catalog import for the configured organization and teams", () => {
  const connection = {
    org: "example",
    clientId: "Iv1.example",
    scope: { teams: ["engineering", "operations"] },
    import: { excludeTeams: ["operations"] },
  };
  const schema = createGitHubConnectorSchema(connection);

  expect(schema.supportsGroupImport).toBe(true);
  expect(schema.groupImportRequiresAccessLevel).toBe(true);
  expect(schema.inScope?.(connection, "org:example")).toBe(true);
  expect(schema.inScope?.(connection, "team:example/engineering")).toBe(true);
  expect(schema.inScope?.(connection, "team:example/outside")).toBe(false);
  expect(schema.inScope?.(connection, "team:another/engineering")).toBe(false);
  expect(schema.inScope?.(connection, "repo:example/engineering")).toBe(false);
  expect(schema.groupImportExcluded?.("team:example/operations")).toBe(true);
});
