import { describe, expect, it } from "bun:test";
import {
  excludedImportAccounts,
  parseImportAccountList,
} from "../../src/catalog-import/account-lists";
import { collectEnforceProtectedAccounts } from "../../src/drift/service";
import { isProtectedAccount, normalizeProtectedAccounts } from "../../src/reconcile";

describe("import account list parsing and drift enforce exclusion", () => {
  it("parses and normalizes connection.import account lists uniformly", () => {
    const connection = {
      import: {
        excludeAccounts: ["  SVC-Bot ", "u-42", "", "   ", 123],
        serviceAccounts: [" CI-User "],
        legacyAccounts: [" Legacy.One "],
        externalAccounts: [" Partner.User "],
      },
    };

    expect([...parseImportAccountList(connection, "excludeAccounts")]).toEqual(["svc-bot", "u-42"]);
    expect([...excludedImportAccounts(connection)]).toEqual(["svc-bot", "u-42"]);
    expect([...parseImportAccountList(connection, "serviceAccounts")]).toEqual(["ci-user"]);
    expect([...parseImportAccountList(connection, "legacyAccounts")]).toEqual(["legacy.one"]);
    expect([...parseImportAccountList(connection, "externalAccounts")]).toEqual(["partner.user"]);
    expect([...excludedImportAccounts(undefined)]).toEqual([]);
    expect([...excludedImportAccounts({ import: "invalid" })]).toEqual([]);
  });

  it("includes excludeAccounts in enforce protection and matches by login or external id", () => {
    const connection = {
      import: {
        excludeAccounts: ["  Excl.Login ", "U-EXCL-ID"],
      },
    };
    const protectedAccounts = collectEnforceProtectedAccounts(
      { membershipProtectedAccounts: ["root"] },
      connection,
    );
    const protectedSet = normalizeProtectedAccounts(protectedAccounts);

    expect(
      isProtectedAccount({ external_id: "u-1", login: "excl.login" }, undefined, protectedSet),
    ).toBe(true);
    expect(
      isProtectedAccount(
        { external_id: "u-excl-id", login: "other.user" },
        undefined,
        protectedSet,
      ),
    ).toBe(true);
    expect(
      isProtectedAccount({ external_id: "u-excl-id", login: null }, undefined, protectedSet),
    ).toBe(true);
    expect(
      isProtectedAccount({ external_id: "u-99", login: "root" }, undefined, protectedSet),
    ).toBe(true);
    expect(
      isProtectedAccount({ external_id: "u-2", login: "regular.user" }, undefined, protectedSet),
    ).toBe(false);
  });
});
