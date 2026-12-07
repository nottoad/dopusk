import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig } from "@dopusk/config";
import { validateExternalRef } from "@dopusk/core";
import { buildConnectorSchemaMap } from "../src/catalog/schemas";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const FIXTURE_FORBIDDEN_REALM_ROLES = ["realm-admin-custom"];

interface FixtureRole {
  name: string;
  composites?: { realm?: string[]; client?: Record<string, string[]> };
}

const fixture = JSON.parse(
  readFileSync(resolve(REPO_ROOT, "deploy/compose/keycloak/realm-fixture.json"), "utf8"),
) as { roles: { realm: FixtureRole[]; client: Record<string, FixtureRole[]> } };

interface RoleKey {
  client?: string;
  name: string;
}

const keyOf = (role: RoleKey) => (role.client ? `${role.client}:${role.name}` : role.name);

const allRoles: Array<RoleKey & { children: string[] }> = [
  ...fixture.roles.realm.map((role) => ({
    name: role.name,
    children: [
      ...(role.composites?.realm ?? []),
      ...Object.entries(role.composites?.client ?? {}).flatMap(([client, names]) =>
        names.map((name) => `${client}:${name}`),
      ),
    ],
  })),
  ...Object.entries(fixture.roles.client).flatMap(([client, roles]) =>
    roles.map((role) => ({
      client,
      name: role.name,
      children: [
        ...(role.composites?.realm ?? []),
        ...Object.entries(role.composites?.client ?? {}).flatMap(([c, names]) =>
          names.map((name) => `${c}:${name}`),
        ),
      ],
    })),
  ),
];

// The realm fixture's FGAP refuses the forbidden realm roles and every composite that contains one.
const fgapForbidden = new Set(FIXTURE_FORBIDDEN_REALM_ROLES);
for (let changed = true; changed; ) {
  changed = false;
  for (const role of allRoles) {
    if (
      !fgapForbidden.has(keyOf(role)) &&
      role.children.some((child) => fgapForbidden.has(child))
    ) {
      fgapForbidden.add(keyOf(role));
      changed = true;
    }
  }
}

const standYaml = readFileSync(resolve(REPO_ROOT, "deploy/compose/config.stand.yaml"), "utf8");
const standConfig = loadConfig(
  {
    DOPUSK_ENV: "stand",
    DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
    DOPUSK_AUTH_SECRET: "stand-config-session-secret-32-bytes",
    DOPUSK_OIDC_CLIENT_SECRET: "stand-config-oidc-secret-value",
    DOPUSK_KEYCLOAK_CLIENT_SECRET: "stand-config-keycloak-secret-value",
    DOPUSK_KUBERNETES_TOKEN: "stand-config-kubernetes-token-value",
  },
  { profile: "worker", yaml: standYaml },
);
const schemas = buildConnectorSchemaMap(standConfig.systems);

function refWith(role: RoleKey) {
  return role.client
    ? { object: "/stand-check", clientRoles: { [role.client]: [role.name] } }
    : { object: "/stand-check", realmRoles: [role.name] };
}

describe("stand configuration vs the realm fixture", () => {
  it("rejects every role the fixture FGAP forbids", () => {
    const rejected = allRoles
      .filter((role) => fgapForbidden.has(keyOf(role)))
      .map((role) => {
        try {
          validateExternalRef(schemas, "keycloak", refWith(role));
          return undefined;
        } catch {
          return keyOf(role);
        }
      });
    expect(rejected).toEqual(allRoles.filter((r) => fgapForbidden.has(keyOf(r))).map(keyOf));
    expect(fgapForbidden.size).toBeGreaterThan(FIXTURE_FORBIDDEN_REALM_ROLES.length);
  });

  it("keeps the fixture roles outside the FGAP list assignable", () => {
    for (const role of allRoles.filter((r) => !fgapForbidden.has(keyOf(r)))) {
      expect(() => validateExternalRef(schemas, "keycloak", refWith(role))).not.toThrow();
    }
  });
});
