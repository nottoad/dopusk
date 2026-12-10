import { type AppConfig, loadConfig } from "@dopusk/config";
import type { Actor } from "@dopusk/core";
import type { Locale } from "@dopusk/i18n";
import type { TestDatabase } from "@dopusk/testing";

export type UserActor = Extract<Actor, { kind: "user" }>;

export interface PersonInput {
  readonly login: string;
  readonly name: string;
  readonly email: string | null;
  readonly status?: "pending" | "active" | "disabled";
  readonly kind?: "employee" | "service";
  readonly role?: "admin" | "user";
  readonly locale?: Locale;
}

export function makeConfig(options: { port: number; email: boolean; routed: boolean }): AppConfig {
  return loadConfig(
    { DOPUSK_DATABASE_URL: "postgres://unused.example.com/db" },
    {
      profile: "worker",
      yaml: `
app:
  baseUrl: https://dopusk.example.com
auth:
  providers:
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
  identitySystem: keycloak
notify:
  channels:
    - name: ops
      adapter: none
    - name: audit
      adapter: none
  routes:${options.routed ? '\n    "*": ops' : " {}"}
  email:
    enabled: ${options.email}
    from: "dopusk <noreply@example.com>"
    smtp:
      host: 127.0.0.1
      port: ${options.port}
      security: none
`,
    },
  );
}

export function personFactory(tdb: TestDatabase): (input: PersonInput) => Promise<UserActor> {
  let seq = 0;
  return async (input) => {
    const status = input.status ?? "active";
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: input.login,
        full_name: input.name,
        email: input.email,
        kind: input.kind ?? "employee",
        status,
        disabled_at: status === "disabled" ? new Date("2026-11-01T00:00:00.000Z") : null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const role = input.role ?? "user";
    const locale = input.locale ?? "en";
    seq += 1;
    await tdb.ownerDb
      .insertInto("auth_user")
      .values({
        id: `participants-${seq}`,
        name: input.name,
        email: `login${seq}@example.com`,
        role,
        person_id: person.id,
        locale,
      })
      .execute();
    return {
      kind: "user",
      userId: `participants-${seq}`,
      personId: Number(person.id),
      login: input.login,
      role,
      locale,
    };
  };
}
