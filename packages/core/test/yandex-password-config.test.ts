import { describe, expect, test } from "bun:test";
import { ConfigError, type SystemConfig } from "@dopusk/config";
import {
  createPostgresConnectorSchema,
  postgresConnectionSchema,
} from "@dopusk/connector-postgres/schema";
import { validateConfiguredConnections } from "../src/connector-schemas";

function system(
  code: string,
  method: "iam" | "password",
  roles: string[],
  accountRoles: string[] = [],
  accounts: "jit" | "personal" = "jit",
): SystemConfig {
  return {
    code,
    name: code,
    type: "postgres",
    connection: {
      accounts,
      roles,
      accountRoles,
      auth: { provider: "yandex_mdb", clusterId: "cluster1", method },
    },
    secrets: {},
    reconcileCeiling: "observe",
  };
}

function errors(systems: SystemConfig[]): string[] {
  try {
    validateConfiguredConnections(systems, []);
    return [];
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return error.issues.map((issue) => issue.message);
  }
}

describe("Yandex password system configuration", () => {
  test("accepts the method and its reissue policy only for password", () => {
    const connection = system("a", "password", ["a_role"]).connection;
    const parsed = postgresConnectionSchema.parse(connection);
    expect(parsed.auth).toMatchObject({ method: "password", reissue: "repeatable" });
    expect(createPostgresConnectorSchema(connection).namesAccountsByIamSubject).toBeUndefined();
    expect(
      createPostgresConnectorSchema(system("b", "iam", ["b_role"]).connection)
        .namesAccountsByIamSubject,
    ).toBe(true);
    expect(
      postgresConnectionSchema.safeParse({
        ...connection,
        auth: {
          provider: "yandex_mdb",
          clusterId: "cluster1",
          method: "password",
          reissue: "once",
        },
      }).success,
    ).toBe(true);
    expect(
      postgresConnectionSchema.safeParse({
        ...connection,
        auth: { provider: "yandex_mdb", clusterId: "cluster1", method: "iam", reissue: "once" },
      }).success,
    ).toBe(false);
    expect(
      postgresConnectionSchema.safeParse({
        ...connection,
        auth: {
          provider: "yandex_mdb",
          clusterId: "cluster1",
          method: "password",
          federationId: "fed1",
        },
      }).success,
    ).toBe(false);
  });

  test("rejects personal accounts and a second password system before the temporary refusal", () => {
    expect(errors([system("a", "password", ["a_role"], [], "personal")])).toContain(
      "Password authentication requires JIT accounts",
    );
    expect(
      errors([system("a", "password", ["a_role"]), system("b", "password", ["b_role"])]),
    ).toContain("Only one password system is allowed per Yandex MDB cluster");
  });

  test("keeps requestable roles separate from other systems when a password system shares the cluster", () => {
    for (const otherMethod of ["iam", "password"] as const) {
      const pairs: [SystemConfig, SystemConfig][] = [
        [system("a", "password", ["shared"]), system("b", otherMethod, ["shared"])],
        [system("a", "password", ["shared"]), system("b", otherMethod, ["other"], ["shared"])],
        [system("a", "password", ["other"], ["shared"]), system("b", otherMethod, ["shared"])],
      ];
      for (const [first, second] of pairs) {
        expect(errors([first, second])).toContain("Yandex MDB system roles overlap");
      }
    }
    expect(errors([system("a", "iam", ["shared"]), system("b", "iam", ["shared"])])).toEqual([]);
  });

  test("allows shared account roles through the role check and refuses password only at the final gate", () => {
    expect(
      errors([
        system("a", "password", ["a_role"], ["common"]),
        system("b", "iam", ["b_role"], ["common"]),
      ]),
    ).toEqual(["Password authentication is not available until password delivery is implemented"]);
  });
});
