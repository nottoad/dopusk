import { describe, expect, it } from "bun:test";
import type { Connector, ConnectorAccount, ExternalRef } from "../src/connector";
import { ConnectorError, type ConnectorErrorReason } from "../src/error";

export interface ConnectorFixtureOptions {
  // 1-based page of `listObjects` and `listMembers` that fails with a server error;
  // the factory makes sure at least that many pages exist
  readonly failOnPage?: number;
}

export interface ConnectorFixture<TRef extends ExternalRef = ExternalRef> {
  // Every factory call returns its own `ref` and `account`, not shared with other calls.
  readonly connector: Connector<TRef>;
  readonly ref: TRef;
  // Not a member of `ref` yet.
  readonly account: ConnectorAccount;
  readonly missingRef: TRef;
  readonly missingAccount: ConnectorAccount;
}

export type ConnectorFixtureFactory<TRef extends ExternalRef = ExternalRef> = (
  options?: ConnectorFixtureOptions,
) => ConnectorFixture<TRef> | Promise<ConnectorFixture<TRef>>;

interface ConnectorContractOptions {
  readonly unlistedObjectReason?: ConnectorErrorReason;
  readonly paginated?: boolean;
}

export function runConnectorContract<TRef extends ExternalRef>(
  factory: ConnectorFixtureFactory<TRef>,
  { unlistedObjectReason, paginated = true }: ConnectorContractOptions = {},
): void {
  describe("connector contract", () => {
    it("describe() names the type and capabilities, and its external_ref schema requires `object`", async () => {
      const { connector, ref } = await factory();
      const schema = connector.describe();
      expect(schema.type.length).toBeGreaterThan(0);
      expect(Array.isArray(schema.capabilities)).toBe(true);
      expect(schema.externalRef.parse(ref).object).toBe(ref.object);
      expect(() => schema.externalRef.parse({ ...ref, object: undefined })).toThrow();
      expect(() => schema.externalRef.parse({})).toThrow();
    });

    it("check() reports a reachable system with no missing permissions", async () => {
      const { connector } = await factory();
      const check = await connector.check();
      expect(check.reachable).toBe(true);
      expect(check.missingPermissions).toEqual([]);
    });

    it("listObjects() returns external objects including `ref.object`", async () => {
      const { connector, ref } = await factory();
      const objects = await connector.listObjects();
      expect(objects.map((item) => item.externalId)).toContain(ref.object);
    });

    it("grant then re-grant gives `already`", async () => {
      const { connector, ref, account } = await factory();
      const options = { expiresAt: new Date("2027-01-01T00:00:00.000Z") };
      await expect(connector.grant(account, ref, options)).resolves.toMatchObject({
        result: "changed",
      });
      await expect(connector.grant(account, ref, options)).resolves.toMatchObject({
        result: "already",
      });
    });

    it("revoke of a missing membership gives `already`", async () => {
      const { connector, ref, account } = await factory();
      await expect(connector.revoke(account, ref)).resolves.toMatchObject({ result: "already" });
      await connector.grant(account, ref);
      await expect(connector.revoke(account, ref)).resolves.toMatchObject({ result: "changed" });
      await expect(connector.revoke(account, ref)).resolves.toMatchObject({ result: "already" });
    });

    const revokeMissingObject = unlistedObjectReason
      ? `revoke on an unlisted object is \`permanent\` with \`${unlistedObjectReason}\``
      : "revoke on a missing object is `already`";
    it(revokeMissingObject, async () => {
      const { connector, missingRef, account } = await factory();
      if (unlistedObjectReason) {
        await expect(connector.revoke(account, missingRef)).rejects.toMatchObject({
          kind: "permanent",
          reason: unlistedObjectReason,
        });
      } else {
        await expect(connector.revoke(account, missingRef)).resolves.toMatchObject({
          result: "already",
        });
      }
    });

    it("revoke for a missing account is `already`", async () => {
      const { connector, ref, missingAccount } = await factory();
      await expect(connector.revoke(missingAccount, ref)).resolves.toMatchObject({
        result: "already",
      });
    });

    it("listMembers reflects grant and revoke", async () => {
      const { connector, ref, account } = await factory();
      const memberIds = async () =>
        (await connector.listMembers(ref.object)).map((member) => member.account.externalId);
      expect(await memberIds()).not.toContain(account.externalId);
      await connector.grant(account, ref);
      expect(await memberIds()).toContain(account.externalId);
      await connector.revoke(account, ref);
      expect(await memberIds()).not.toContain(account.externalId);
    });

    it("grant for a missing account is `permanent` with `account_missing`", async () => {
      const { connector, ref, missingAccount } = await factory();
      const call = connector.grant(missingAccount, ref);
      await expect(call).rejects.toBeInstanceOf(ConnectorError);
      await expect(call).rejects.toMatchObject({ kind: "permanent", reason: "account_missing" });
    });

    const missingObjectReason = unlistedObjectReason ?? "group_missing";
    it(`grant on a missing object is \`permanent\` with \`${missingObjectReason}\``, async () => {
      const { connector, missingRef, account } = await factory();
      const call = connector.grant(account, missingRef);
      await expect(call).rejects.toBeInstanceOf(ConnectorError);
      await expect(call).rejects.toMatchObject({ kind: "permanent", reason: missingObjectReason });
    });

    if (paginated) {
      it("a failing later page makes listObjects and listMembers fail instead of returning a truncated list", async () => {
        const { connector, ref } = await factory({ failOnPage: 2 });
        const objects = connector.listObjects();
        await expect(objects).rejects.toBeInstanceOf(ConnectorError);
        await expect(objects).rejects.toMatchObject({ kind: "retryable" });
        const members = connector.listMembers(ref.object);
        await expect(members).rejects.toBeInstanceOf(ConnectorError);
        await expect(members).rejects.toMatchObject({ kind: "retryable" });
      });
    }
  });
}
