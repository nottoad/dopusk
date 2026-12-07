import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  type AgentCredentialStore,
  AUDIT_ACTION,
  registerAgentCredential,
  revokeAgentCredential,
  type UserActor,
} from "../../src/index";

describe("agent credential administration", () => {
  const clock = new ManualClock("2026-07-01T10:00:00.000Z");
  const scopes = ["mcp:read"] as const;
  let tdb: TestDatabase;
  let person: UserActor;
  let admin: UserActor;
  const store: AgentCredentialStore = {
    insert: async (trx, credential) => {
      await trx
        .insertInto("setting")
        .values({ key: credential.id, value: JSON.stringify(credential.digest) })
        .execute();
    },
    revoke: async (trx, id) => {
      const state = await trx
        .updateTable("setting")
        .set({ value: JSON.stringify("revoked") })
        .where("key", "=", id)
        .returning("key")
        .executeTakeFirst();
      return state
        ? { id, personId: person.personId, scopes, expiresAt: new Date("2026-07-31T10:00:00.000Z") }
        : null;
    },
  };
  const options = { clock, store };

  function credentialInput(personId = person.personId) {
    return {
      personId,
      token: `dpsk_ag_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`,
      scopes,
      ttlDays: 30,
    };
  }

  async function seedUser(login: string, role: UserActor["role"]): Promise<UserActor> {
    const { id } = await tdb.appDb
      .insertInto("person")
      .values({ login, full_name: login, status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const { id: userId } = await tdb.appDb
      .insertInto("auth_user")
      .values({
        id: crypto.randomUUID(),
        person_id: id,
        email: `${login}@example.com`,
        name: login,
        locale: "en",
        role,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { kind: "user", personId: Number(id), userId, login, role };
  }

  beforeAll(async () => {
    tdb = await createTestDatabase();
    person = await seedUser("credential-holder", "user");
    admin = await seedUser("credential-admin", "admin");
  });

  afterAll(async () => {
    await tdb?.stop();
  });

  it("denies an admin trying to register a credential for another person", async () => {
    await expect(
      registerAgentCredential(tdb.appDb, admin, credentialInput(), options),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "owner_required" } });
  });

  it("requires a user session to register and an administrator to revoke", async () => {
    const agent = {
      kind: "agent",
      agentId: "fixture",
      login: admin.login,
      personId: admin.personId,
      role: "admin",
    } as const;
    for (const actor of [agent, { kind: "system", login: "cli" }] as const) {
      await expect(
        registerAgentCredential(tdb.appDb, actor, credentialInput(admin.personId), options),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "session_required" } });
    }
    const denied = { code: "forbidden", details: { reason: "admin_required" } };
    await expect(
      revokeAgentCredential(tdb.appDb, person, crypto.randomUUID(), options),
    ).rejects.toMatchObject(denied);
    await expect(
      revokeAgentCredential(tdb.appDb, agent, crypto.randomUUID(), options),
    ).rejects.toMatchObject(denied);
  });

  it.each(["disabled", "service", "banned", "unknown-role"] as const)(
    "denies registration for identity state %s",
    async (state) => {
      const issuer = await seedUser(`issuer-${state}`, "user");
      if (state === "disabled" || state === "service") {
        await tdb.appDb
          .updateTable("person")
          .set(
            state === "disabled"
              ? { status: "disabled", disabled_at: clock.now() }
              : { kind: "service" },
          )
          .where("id", "=", String(issuer.personId))
          .execute();
      } else {
        await tdb.appDb
          .updateTable("auth_user")
          .set(state === "banned" ? { banned: true } : { role: "unknown" })
          .where("id", "=", issuer.userId)
          .execute();
      }
      await expect(
        registerAgentCredential(tdb.appDb, issuer, credentialInput(issuer.personId), options),
      ).rejects.toMatchObject({ code: "forbidden" });
    },
  );

  it("records self-registration and administrative revocation as separate audited actions", async () => {
    const input = credentialInput();
    const { id, expiresAt } = await registerAgentCredential(tdb.appDb, person, input, options);
    const stored = await tdb.appDb
      .selectFrom("setting")
      .select("value")
      .where("key", "=", id)
      .executeTakeFirstOrThrow();
    expect(typeof stored.value === "string" && /^[0-9a-f]{64}$/.test(stored.value)).toBe(true);

    await revokeAgentCredential(tdb.appDb, admin, id, options);
    const entries = await tdb.appDb
      .selectFrom("audit_event")
      .select(["actor_kind", "actor_login", "details"])
      .where("action", "=", AUDIT_ACTION.CLI_COMMAND_EXECUTED)
      .orderBy("id")
      .execute();
    const events = entries.filter(({ details }) => JSON.stringify(details).includes(id));
    const details = {
      credentialId: id,
      personId: person.personId,
      scopes: [...scopes],
      expiresAt: expiresAt.toISOString(),
    };
    expect(JSON.stringify(events).includes(input.token)).toBe(false);
    expect(events).toEqual([
      {
        actor_kind: "user",
        actor_login: person.login,
        details: { command: "mcp register-token", ...details },
      },
      {
        actor_kind: "user",
        actor_login: admin.login,
        details: { command: "mcp revoke-token", ...details },
      },
    ]);
  });

  it("rolls back registration when its audit event cannot be built", async () => {
    let writtenId: string | undefined;
    await expect(
      registerAgentCredential(tdb.appDb, { ...person, login: " " }, credentialInput(), {
        clock,
        store: {
          ...store,
          insert: async (trx, credential) => {
            await store.insert(trx, credential);
            writtenId = credential.id;
          },
        },
      }),
    ).rejects.toMatchObject({ code: "validation" });
    if (!writtenId) {
      throw new Error("Missing test credential write");
    }
    const stored = await tdb.appDb
      .selectFrom("setting")
      .select("key")
      .where("key", "=", writtenId)
      .executeTakeFirst();
    expect(stored).toBeUndefined();
  });

  it("rolls back revocation when its audit event cannot be built", async () => {
    const { id } = await registerAgentCredential(tdb.appDb, person, credentialInput(), options);
    await expect(
      revokeAgentCredential(tdb.appDb, admin, id, {
        clock,
        store: {
          ...store,
          revoke: async (...args) => {
            const credential = await store.revoke(...args);
            return credential && { ...credential, expiresAt: new Date(Number.NaN) };
          },
        },
      }),
    ).rejects.toBeInstanceOf(RangeError);
    const stored = await tdb.appDb
      .selectFrom("setting")
      .select("value")
      .where("key", "=", id)
      .executeTakeFirstOrThrow();
    expect(stored.value).not.toBe("revoked");
  });
});
