import { describe, expect, it } from "bun:test";
import {
  getConnectorSchema,
  isDriftAccountProtected,
  isProtectedAccount,
  normalizeProtectedAccounts,
} from "@dopusk/core";
import { collectMembershipProtectedAccounts } from "../src/handlers/reconcile";

describe("worker excluded accounts in reconcile and resolve-drift", () => {
  const defaults = {
    tokenAccountExternalIds: new Set(["token-1"]),
    botAccountExternalIds: new Set(["bot-1"]),
  };

  it("keeps connector-protected accounts in reconcile membershipProtectedAccounts", () => {
    const schema = getConnectorSchema("gitlab", { baseUrl: "https://git.example.com" });
    const protectedSet = normalizeProtectedAccounts(
      collectMembershipProtectedAccounts({ defaults, schema }),
    );

    expect(
      isProtectedAccount({ external_id: "token-1", login: "tok" }, undefined, protectedSet),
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
        tokenAccountExternalIds: defaults.tokenAccountExternalIds,
        botAccountExternalIds: defaults.botAccountExternalIds,
        connection,
      }),
    ).toBe(true);
    expect(
      isDriftAccountProtected({
        account: { external_id: "EX-ID-2", login: "other.login" },
        tokenAccountExternalIds: defaults.tokenAccountExternalIds,
        botAccountExternalIds: defaults.botAccountExternalIds,
        protectedAccounts: gitlabSchema?.membershipProtectedAccounts,
        connection,
      }),
    ).toBe(true);
    expect(
      isDriftAccountProtected({
        account: { external_id: "bot-1", login: "gl-bot" },
        snapshotAttrs: { bot: true },
        protectedAccounts: gitlabSchema?.membershipProtectedAccounts,
        connection,
      }),
    ).toBe(true);
    expect(
      isDriftAccountProtected({
        account: { external_id: "token-1", login: "gl-token" },
        snapshotAttrs: { tokenAccount: true },
        protectedAccounts: gitlabSchema?.membershipProtectedAccounts,
        connection,
      }),
    ).toBe(true);
    expect(
      isDriftAccountProtected({
        account: { external_id: "u-root", login: "root" },
        protectedAccounts: gitlabSchema?.membershipProtectedAccounts,
      }),
    ).toBe(true);
    expect(
      isDriftAccountProtected({
        account: { external_id: "r-bg", login: "break-glass" },
        connection,
      }),
    ).toBe(false);
    expect(
      isDriftAccountProtected({
        account: { external_id: "u-reg", login: "regular.user" },
        protectedAccounts: gitlabSchema?.membershipProtectedAccounts,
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
        connection,
      }),
    ).toBe(false);
    expect(
      isDriftAccountProtected({
        account: { external_id: "u-77", login: "other.person" },
        snapshotEmail: "svc.mailbox@example.com",
        protectedAccounts: ["svc.mailbox@example.com"],
      }),
    ).toBe(true);
  });
});
