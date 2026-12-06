import { describe, expect, it } from "bun:test";
import { getConnectorSchema, isProtectedAccount, normalizeProtectedAccounts } from "@dopusk/core";
import {
  collectMembershipProtectedAccounts,
  isDriftAccountProtected,
} from "../src/handlers/reconcile";

describe("worker excluded accounts in reconcile and resolve-drift", () => {
  const defaults = {
    tokenAccountExternalIds: new Set(["token-1"]),
    botAccountExternalIds: new Set(["bot-1"]),
  };

  it("passes connection.import.excludeAccounts into reconcile membershipProtectedAccounts", () => {
    const connection = {
      baseUrl: "https://git.example.com",
      import: {
        excludeAccounts: ["  Excl.ByLogin ", "u-excl-id"],
      },
    };
    const schema = getConnectorSchema("gitlab", connection);
    const protectedSet = normalizeProtectedAccounts(
      collectMembershipProtectedAccounts({ defaults, schema, connection }),
    );

    expect(
      isProtectedAccount({ external_id: "u-10", login: "excl.bylogin" }, undefined, protectedSet),
    ).toBe(true);
    expect(
      isProtectedAccount(
        { external_id: "U-EXCL-ID", login: "other.user" },
        undefined,
        protectedSet,
      ),
    ).toBe(true);
    expect(
      isProtectedAccount({ external_id: "bot-1", login: "bot" }, undefined, protectedSet),
    ).toBe(true);
    expect(isProtectedAccount({ external_id: "u-1", login: "root" }, undefined, protectedSet)).toBe(
      true,
    );
    expect(
      isProtectedAccount({ external_id: "u-20", login: "regular.user" }, undefined, protectedSet),
    ).toBe(false);
  });

  it("protects excluded accounts in resolve-drift by login and external id while allowing non-excluded accounts", () => {
    const connection = {
      protectedAccounts: ["break-glass"],
      import: {
        excludeAccounts: ["  Excl.Login ", "ex-id-2"],
      },
    };
    const gitlabSchema = getConnectorSchema("gitlab", {
      baseUrl: "https://git.example.com",
      ...connection,
    });

    expect(
      isDriftAccountProtected({
        account: { external_id: "ex-1", login: "excl.login" },
        defaults,
        connection,
      }),
    ).toBe(true);
    expect(
      isDriftAccountProtected({
        account: { external_id: "EX-ID-2", login: "other.login" },
        defaults,
        schema: gitlabSchema,
        connection,
      }),
    ).toBe(true);
    expect(
      isDriftAccountProtected({
        account: { external_id: "bot-1", login: "gl-bot" },
        defaults,
        schema: gitlabSchema,
        connection,
      }),
    ).toBe(true);
    expect(
      isDriftAccountProtected({
        account: { external_id: "u-root", login: "root" },
        defaults,
        schema: gitlabSchema,
      }),
    ).toBe(true);
    expect(
      isDriftAccountProtected({
        account: { external_id: "r-bg", login: "break-glass" },
        defaults,
        connection,
      }),
    ).toBe(false);
    expect(
      isDriftAccountProtected({
        account: { external_id: "u-reg", login: "regular.user" },
        defaults,
        schema: gitlabSchema,
        connection,
      }),
    ).toBe(false);
  });

  it("matches excludeAccounts by login and external id only, never by snapshot email", () => {
    const connection = { import: { excludeAccounts: ["svc.mailbox@example.com"] } };

    expect(
      isDriftAccountProtected({
        account: { external_id: "u-77", login: "other.person" },
        snapshotEmail: "svc.mailbox@example.com",
        defaults,
        connection,
      }),
    ).toBe(false);
    expect(
      isDriftAccountProtected({
        account: { external_id: "u-77", login: "other.person" },
        snapshotEmail: "svc.mailbox@example.com",
        defaults,
        schema: { membershipProtectedAccounts: ["svc.mailbox@example.com"] },
      }),
    ).toBe(true);
  });
});
