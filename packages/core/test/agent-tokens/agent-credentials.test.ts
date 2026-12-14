import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  type AgentCredentialStore,
  AUDIT_ACTION,
  issueAgentCredential,
  listAdminAgentCredentials,
  listMyAgentCredentials,
  revokeAgentCredentialAsAdmin,
  revokeMyAgentCredential,
  type UserActor,
} from "../../src/index";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

describe("agent credential administration", () => {
  const clock = new ManualClock("2026-07-01T10:00:00.000Z");
  const read = { scopes: ["mcp:read" as const] };
  let tdb: TestDatabase;
  let person: UserActor;
  let admin: UserActor;
  let inserted = 0;
  let revokeOwners: unknown[] = [];
  // Keeps the digest and the revoked marker in `setting`, so the audit transaction can be observed
  // without the agent_token table.
  const store: AgentCredentialStore = {
    insert: async (trx, credential) => {
      inserted += 1;
      await trx
        .insertInto("setting")
        .values({ key: credential.id, value: JSON.stringify(credential.digest) })
        .execute();
    },
    revoke: async (trx, id, _now, owner) => {
      revokeOwners.push(owner);
      const state = await trx
        .updateTable("setting")
        .set({ value: JSON.stringify("revoked") })
        .where("key", "=", id)
        .returning("key")
        .executeTakeFirst();
      return state
        ? {
            id,
            personId: person.personId,
            scopes: ["mcp:read"],
            expiresAt: new Date("2026-07-31T10:00:00.000Z"),
          }
        : null;
    },
  };
  const options = { clock, store };

  async function setAgentsEnabled(value: unknown) {
    const serialized = JSON.stringify(value);
    await tdb.appDb
      .insertInto("setting")
      .values({ key: "agentsEnabled", value: serialized })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: serialized }))
      .execute();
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

  async function storedValue(key: string) {
    return tdb.appDb
      .selectFrom("setting")
      .select("value")
      .where("key", "=", key)
      .executeTakeFirst();
  }

  beforeAll(async () => {
    tdb = await createTestDatabase();
    person = await seedUser("credential-holder", "user");
    admin = await seedUser("credential-admin", "admin");
  });

  afterAll(async () => {
    await tdb?.stop();
  });

  beforeEach(async () => {
    inserted = 0;
    revokeOwners = [];
    await setAgentsEnabled(true);
  });

  it("generates the token on the server and keeps only its digest", async () => {
    const first = await issueAgentCredential(tdb.appDb, person, { ...read, ttlDays: 30 }, options);
    const second = await issueAgentCredential(tdb.appDb, person, { ...read, ttlDays: 30 }, options);

    expect(first.token).toMatch(/^dpsk_ag_[A-Za-z0-9_-]{43}$/);
    expect(second.token).not.toBe(first.token);
    expect(first.credential).toEqual({
      id: first.credential.id,
      scopes: ["mcp:read"],
      createdAt: "2026-07-01T10:00:00.000Z",
      expiresAt: "2026-07-31T10:00:00.000Z",
    });
    const stored = await storedValue(first.credential.id);
    expect(stored?.value).toBe(sha256(first.token));
    expect(JSON.stringify(first.credential)).not.toContain(first.token);
  });

  it("records the issue as an audit event without the token or its digest", async () => {
    const { credential, token } = await issueAgentCredential(
      tdb.appDb,
      person,
      { scopes: ["mcp:read", "mcp:request"], ttlDays: 7 },
      options,
    );
    const events = await tdb.appDb
      .selectFrom("audit_event")
      .select(["actor_kind", "actor_login", "object_type", "object_id", "details"])
      .where("action", "=", AUDIT_ACTION.AGENT_CREDENTIAL_ISSUED)
      .execute();
    const event = events.find(({ details }) => JSON.stringify(details).includes(credential.id));

    expect(event).toEqual({
      actor_kind: "user",
      actor_login: person.login,
      object_type: "agent_credential",
      object_id: null,
      details: {
        credentialId: credential.id,
        personId: person.personId,
        scopes: ["mcp:read", "mcp:request"],
        expiresAt: "2026-07-08T10:00:00.000Z",
      },
    });
    expect(JSON.stringify(events).includes(token)).toBe(false);
    expect(JSON.stringify(events).includes(sha256(token))).toBe(false);
  });

  it.each([
    ["not stored", undefined],
    ["off", false],
    ["unreadable", "yes"],
  ] as const)("refuses to issue while the setting is %s", async (_label, value) => {
    if (value === undefined) {
      await tdb.appDb.deleteFrom("setting").where("key", "=", "agentsEnabled").execute();
    } else {
      await setAgentsEnabled(value);
    }

    await expect(
      issueAgentCredential(tdb.appDb, person, { ...read, ttlDays: 30 }, options),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "agents_disabled" } });
    expect(inserted).toBe(0);
  });

  it("refuses a scope beyond the role instead of trimming it", async () => {
    const scopes = ["mcp:read", "mcp:drift"] as const;
    await expect(
      issueAgentCredential(tdb.appDb, person, { scopes: [...scopes], ttlDays: 30 }, options),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "scope_beyond_role" } });
    expect(inserted).toBe(0);

    const issued = await issueAgentCredential(
      tdb.appDb,
      admin,
      { scopes: [...scopes], ttlDays: 30 },
      options,
    );
    expect(issued.credential.scopes).toEqual(["mcp:read", "mcp:drift"]);
  });

  it("issues the offboarding scope only to an administrator", async () => {
    await expect(
      issueAgentCredential(
        tdb.appDb,
        person,
        { scopes: ["mcp:read", "mcp:offboard"], ttlDays: 30 },
        options,
      ),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "scope_beyond_role" } });
    expect(inserted).toBe(0);

    const all = ["mcp:read", "mcp:request", "mcp:approve", "mcp:drift", "mcp:offboard"] as const;
    const issued = await issueAgentCredential(
      tdb.appDb,
      admin,
      { scopes: [...all], ttlDays: 30 },
      options,
    );
    expect(issued.credential.scopes).toEqual([...all]);
  });

  it.each([
    ["no scope", { scopes: [], ttlDays: 30 }],
    ["unknown scope", { scopes: ["mcp:write"], ttlDays: 30 }],
    ["lifetime of zero days", { scopes: ["mcp:read"], ttlDays: 0 }],
    ["lifetime above 90 days", { scopes: ["mcp:read"], ttlDays: 91 }],
    ["fractional lifetime", { scopes: ["mcp:read"], ttlDays: 1.5 }],
  ])("rejects %s", async (_label, input) => {
    await expect(
      // @ts-expect-error The input is deliberately outside the contract.
      issueAgentCredential(tdb.appDb, person, input, options),
    ).rejects.toMatchObject({ code: "validation" });
    expect(inserted).toBe(0);
  });

  it("requires a user session to issue and revoke an own credential", async () => {
    const agent = {
      kind: "agent",
      agentId: "fixture",
      login: admin.login,
      personId: admin.personId,
      role: "admin",
    } as const;
    for (const actor of [agent, { kind: "system", login: "cli" }] as const) {
      await expect(
        issueAgentCredential(tdb.appDb, actor, { ...read, ttlDays: 30 }, options),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "session_required" } });
      await expect(
        revokeMyAgentCredential(tdb.appDb, actor, crypto.randomUUID(), options),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "session_required" } });
    }
  });

  it("requires an administrator to list and revoke any credential", async () => {
    const denied = { code: "forbidden", details: { reason: "admin_required" } };
    await expect(
      revokeAgentCredentialAsAdmin(tdb.appDb, person, crypto.randomUUID(), options),
    ).rejects.toMatchObject(denied);
    await expect(listAdminAgentCredentials(tdb.appDb, person, {})).rejects.toMatchObject(denied);
    expect(revokeOwners).toEqual([]);
  });

  it.each(["disabled", "service", "banned", "unknown-role"] as const)(
    "denies issuing for identity state %s",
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
        issueAgentCredential(tdb.appDb, issuer, { ...read, ttlDays: 30 }, options),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect(inserted).toBe(0);
    },
  );

  it("audits an own revocation and an administrative one as separate events", async () => {
    const own = await issueAgentCredential(tdb.appDb, person, { ...read, ttlDays: 30 }, options);
    const other = await issueAgentCredential(tdb.appDb, person, { ...read, ttlDays: 30 }, options);

    await expect(
      revokeMyAgentCredential(tdb.appDb, person, own.credential.id, options),
    ).resolves.toEqual({ revoked: true });
    await revokeAgentCredentialAsAdmin(tdb.appDb, admin, other.credential.id, options);

    expect(revokeOwners).toEqual([{ personId: person.personId }, {}]);
    expect((await storedValue(own.credential.id))?.value).toBe("revoked");
    const events = (
      await tdb.appDb
        .selectFrom("audit_event")
        .select(["actor_login", "details"])
        .where("action", "=", AUDIT_ACTION.AGENT_CREDENTIAL_REVOKED)
        .orderBy("id")
        .execute()
    ).filter(({ details }) => /credentialId/.test(JSON.stringify(details)));
    expect(events.map(({ actor_login }) => actor_login)).toEqual([person.login, admin.login]);
    expect(JSON.stringify(events)).not.toContain(own.token);
    expect(events[0]?.details).toMatchObject({
      credentialId: own.credential.id,
      personId: person.personId,
      scopes: ["mcp:read"],
    });
  });

  it("reports a credential the store does not match as missing, with no audit event", async () => {
    const before = await tdb.appDb
      .selectFrom("audit_event")
      .select(({ fn }) => fn.countAll<string>().as("count"))
      .where("action", "=", AUDIT_ACTION.AGENT_CREDENTIAL_REVOKED)
      .executeTakeFirstOrThrow();

    await expect(
      revokeMyAgentCredential(tdb.appDb, person, crypto.randomUUID(), options),
    ).rejects.toMatchObject({ code: "not_found" });

    const after = await tdb.appDb
      .selectFrom("audit_event")
      .select(({ fn }) => fn.countAll<string>().as("count"))
      .where("action", "=", AUDIT_ACTION.AGENT_CREDENTIAL_REVOKED)
      .executeTakeFirstOrThrow();
    expect(after.count).toBe(before.count);
  });

  it("rolls the credential back when its issue audit event cannot be built", async () => {
    let writtenId: string | undefined;
    await expect(
      issueAgentCredential(
        tdb.appDb,
        { ...person, login: " " },
        { ...read, ttlDays: 30 },
        {
          clock,
          store: {
            ...store,
            insert: async (trx, credential) => {
              await store.insert(trx, credential);
              writtenId = credential.id;
            },
          },
        },
      ),
    ).rejects.toMatchObject({ code: "validation" });
    if (!writtenId) {
      throw new Error("Missing test credential write");
    }
    expect(await storedValue(writtenId)).toBeUndefined();
  });

  it("rolls the revocation back when its audit event cannot be built", async () => {
    const { credential } = await issueAgentCredential(
      tdb.appDb,
      person,
      { ...read, ttlDays: 30 },
      options,
    );
    await expect(
      revokeAgentCredentialAsAdmin(tdb.appDb, admin, credential.id, {
        clock,
        store: {
          ...store,
          revoke: async (...args) => {
            const revoked = await store.revoke(...args);
            return revoked && { ...revoked, expiresAt: new Date(Number.NaN) };
          },
        },
      }),
    ).rejects.toBeInstanceOf(RangeError);
    expect((await storedValue(credential.id))?.value).not.toBe("revoked");
  });

  describe("listing", () => {
    const rows: Array<{ id: string; createdAt: string }> = [];
    let lister: UserActor;

    beforeAll(async () => {
      lister = await seedUser("credential-lister", "user");
      const peer = await seedUser("credential-peer", "user");
      for (const [owner, day] of [
        [lister, 1],
        [peer, 2],
        [lister, 3],
      ] as const) {
        const createdAt = new Date(Date.UTC(2026, 5, day, 8, 0, 0));
        const id = crypto.randomUUID();
        await tdb.appDb
          .insertInto("agent_token")
          .values({
            id,
            person_id: String(owner.personId),
            auth_user_id: owner.userId,
            token_hash: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"),
            scopes: ["mcp:read"],
            created_at: createdAt,
            expires_at: new Date(createdAt.getTime() + 86_400_000),
            revoked_at: day === 3 ? createdAt : null,
          })
          .execute();
        rows.push({ id, createdAt: createdAt.toISOString() });
      }
    });

    it("lists only the caller's credentials, newest first, with revocation and no secret", async () => {
      const { items } = await listMyAgentCredentials(tdb.appDb, lister);
      expect(items.map(({ id }) => id)).toEqual([rows[2]?.id ?? "", rows[0]?.id ?? ""]);
      expect(items[0]?.revokedAt).toBe(rows[2]?.createdAt);
      expect(items[1]).not.toHaveProperty("revokedAt");
      expect(Object.keys(items[0] ?? {}).sort()).toEqual([
        "createdAt",
        "expiresAt",
        "id",
        "revokedAt",
        "scopes",
      ]);
    });

    it("pages every credential for an administrator with the owner attached", async () => {
      const firstPage = await listAdminAgentCredentials(tdb.appDb, admin, { limit: 2 });
      expect(firstPage.items.map(({ id }) => id)).toEqual([rows[2]?.id ?? "", rows[1]?.id ?? ""]);
      expect(firstPage.items[1]?.person).toMatchObject({ login: "credential-peer" });
      expect(firstPage.nextCursor).not.toBeNull();

      const secondPage = await listAdminAgentCredentials(tdb.appDb, admin, {
        limit: 2,
        cursor: firstPage.nextCursor ?? undefined,
      });
      expect(secondPage.items[0]?.id).toBe(rows[0]?.id);
      expect(secondPage.items.map(({ id }) => id)).not.toContain(rows[2]?.id);
    });

    it("rejects a cursor that is not one of its own", async () => {
      await expect(
        listAdminAgentCredentials(tdb.appDb, admin, { cursor: "not-a-cursor" }),
      ).rejects.toMatchObject({ code: "validation" });
    });
  });
});
